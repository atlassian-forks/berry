// `install --delta`: write the folder delta to node_modules (iteration 2).
//
// Own minimal writer, copying the node-modules linker's behaviour for
// `hardlinks-local` (NodeModulesLinker.ts persistNodeModulesWith, materializer.ts):
//   - a removed folder goes with everything under it; a `node_modules` (or
//     `@scope`) directory left without packages goes too;
//   - a changed folder keeps its own nested `node_modules` and loses the rest;
//   - a package's files are hardlinked from an unchanged copy of the same
//     package when there is one, else written from its cache archive (further
//     new copies are hardlinked from that first one); Yarn's own fetchers make
//     the archive, whatever the source (npm, patch, git, tarball URL, `file:`,
//     `exec:`); an npm package not in the cache and without a lockfile checksum is written from its downloaded
//     tarball instead (tarTree.ts), without the archive (there is no checksum to check it against);
//   - a workspace, `link:` or `portal:` folder is a relative symlink to its
//     package's folder, replacing whatever was there;
//   - `<container>/node_modules/.bin` holds the bins of the packages directly in
//     `<container>/node_modules`, as relative links, with targets made 0755.
// Yarn's state files are not touched. Everything is planned (sources,
// manifests, `.bin` changes) before the first write; anything unsupported stops
// the run before it writes.

import {Cache, Configuration, Manifest, Project, ThrowReport, structUtils} from '@yarnpkg/core';
import {FakeFS, PortablePath, npath, ppath}                       from '@yarnpkg/fslib';
import fs                                                          from 'fs';
import path                                                        from 'path';

import {FetchQueue, npmModuleOf}                                   from './fetchQueue';
import {ruleHit}                                                   from './rules';
import type {Prepared}                                             from './storedArchive';
import {TarUnsupported, partsOf, readTarTree}                      from './tarTree';
import {getDirCloneStore, ensureDirCloneSlotFrom}                  from '../NodeModulesLinker';
import {getDirCloneSlot, startDirCloner, cloneDirInto, DirCloner}   from '../dirClone';
import {keptTree}                                                  from './treeState';
import {ExtractResult, WriterPool, runAll}                         from './writer';

/**
 * Where a lockfile resolution's package comes from, as Yarn's fetchers see it (null: a source the delta
 * does not know). `link:` and `portal:` packages are soft: Yarn's node-modules linker symlinks them to their
 * folder. Every other source is fetched into an archive (git and `file:` folders are packed, `exec:` runs its
 * generator) and written like an npm package.
 */
export type SourceKind = `npm` | `patch` | `workspace` | `link` | `portal` | `file` | `exec` | `git` | `tarball`;

const referenceOf = (resolution: string) => {
  const at = resolution.indexOf(`@`, resolution.startsWith(`@`) ? 1 : 0);
  return at === -1 ? resolution : resolution.slice(at + 1);
};

// gitUtils.isGitUrl's forms, as they appear in resolutions
const GIT_REFERENCE = /#commit=|#head=|#tag=|#semver=|^git[+:]|^github:|^gitlab:|^bitbucket:|^ssh:|\.git(#|$)/;

export function sourceKindOf(resolution: string): SourceKind | null {
  const reference = referenceOf(resolution);
  if (reference.startsWith(`npm:`))
    return `npm`;
  if (reference.startsWith(`patch:`))
    return `patch`;
  for (const p of [`workspace`, `link`, `portal`, `file`, `exec`] as const)
    if (reference.startsWith(`${p}:`))
      return p;
  if (GIT_REFERENCE.test(reference))
    return `git`;
  if (/^https?:/.test(reference))
    return `tarball`;
  return null;
}

/** A label for a resolution whose source the delta does not know (null when it knows it) */
export function unsupportedSourceOf(resolution: string): string | null {
  if (sourceKindOf(resolution) !== null)
    return null;
  const protocol = /^([a-z][a-z0-9+.-]*):/.exec(referenceOf(resolution))?.[1];
  return protocol !== undefined ? `${protocol}:` : `unknown`;
}

export class ApplyGuard extends Error {
  constructor(message: string, readonly subcase: string | null = null) {
    super(message);
  }
}

export type FetchContext = {configuration: Configuration, cache: Cache, fetcher: any, resolver: any, project: any};

/** What Yarn's fetchers and resolvers need, without a project load: the fetchers only read `configuration` and
 * `cwd` from the project, and the workspace fetcher (the parent of a package bound with `::locator=`: a patch,
 * a `link:`, `portal:` or `file:` package) its workspace's folder */
export async function makeFetchContext(cwd: string, plugins: any): Promise<FetchContext> {
  const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
  const cache = await Cache.find(configuration);
  const fetcher = configuration.makeFetcher();
  const resolver = configuration.makeResolver();
  const projectCwd = npath.toPortablePath(cwd);
  const getWorkspaceByCwd = (wsCwd: PortablePath) => {
    const p = ppath.resolve(projectCwd, wsCwd);
    if (!fs.existsSync(npath.fromPortablePath(ppath.join(p, `package.json` as PortablePath))))
      throw new Error(`Workspace not found (${p})`);
    return {cwd: p};
  };
  // the resolvers ask whether a descriptor or locator is a workspace's (WorkspaceResolver): a local package's is not
  const project = {configuration, cwd: projectCwd, storedChecksums: new Map(), getWorkspaceByCwd, tryWorkspaceByCwd: getWorkspaceByCwd, tryWorkspaceByDescriptor: () => null, tryWorkspaceByLocator: () => null};
  return {configuration, cache, fetcher, resolver, project};
}

export type FolderChange = {folder: string, from: string | null, to: string | null};

type Source =
  | {kind: `copy`, dir: string}
  /** macOS with nmDirClone: the package's slot in Yarn's clone store, cloned into every folder (as Yarn does) */
  | {kind: `slot`, dir: string}
  | {kind: `link`, dir: string}
  /** extracted into the staging folder while the fetches run; moved into its first folder by the write */
  | {kind: `archive`, staged: string, files: Set<string>};

const NODE_MODULES = `node_modules`;

const hostOf = (folder: string) => {
  const idx = folder.lastIndexOf(`node_modules/`);
  return folder.slice(0, idx).replace(/\/$/, ``);
};

const binDirOf = (root: string, container: string) => path.join(root, container, NODE_MODULES, `.bin`);

/** `.bin` names two packages share in one node_modules (binOrder.ts) */
export type BinChoice = {
  /** tree A's providers of a bin name two or more packages share in `<container>/node_modules` */
  providersAtA: (container: string, name: string) => Array<string> | null;
  /** names to decide again in containers whose own packages may not change (a change below a provider) */
  forced: Map<string, Set<string>>;
  /** Yarn's pick at B among provider folders, or why it cannot be known */
  winner: (container: string, name: string, providers: Array<string>) => {folder: string} | {why: string, subcase?: string};
  /** the bins (name -> manifest value) tree A's manifest of a workspace lists (the bake's record), or null when the
   * state has none */
  wsBinsAtA?: (ident: string) => Map<string, string> | null;
};

/** Yarn writes a folder again only when its locator changes (persistNodeModulesWith's add list), and forgets only
 * the links into those (invalidateBinSymlinks). A workspace's folder kept at B (relisted for its bins) is not one */
const isRewrite = (ch: FolderChange) => ch.from !== null && ch.to !== null && !(ch.from === ch.to && ch.from.includes(`@workspace:`));

/** The staging folder of a write: inside the project's node_modules (one filesystem, so writing a package is a
 * rename), under `.cache`, which installs leave alone */
const stagingRootOf = (cwd: string) => path.join(cwd, NODE_MODULES, `.cache`, `nm-delta-staging-${process.pid}`);

/** Where folders that go are moved (a rename, in the same filesystem as the tree) while a writer removes them */
const trashRootOf = (cwd: string) => path.join(cwd, NODE_MODULES, `.cache`, `nm-delta-trash-${process.pid}`);

/** Folders taken out of the tree at once by a rename; their files are removed later (remove), off the tree */
export class Trash {
  private readonly entries: Array<string> = [];
  private made = false;

  constructor(readonly root: string) {}

  /** `p` leaves the tree now (true; also when it is not there). false: rename refused (another filesystem, EXDEV,
   * or an overlayfs lower layer without redirect_dir), and the caller removes it as before */
  put(p: string) {
    if (!this.made) {
      fs.mkdirSync(this.root, {recursive: true});
      this.made = true;
    }
    const dst = path.join(this.root, String(this.entries.length));
    try {
      fs.renameSync(p, dst);
    } catch (error) {
      if (error.code !== `ENOENT`)
        return false;
      // (ENOENT for the trash folder itself leaves `p` to the caller)
      try {
        fs.lstatSync(p);
        return false;
      } catch {
        return true;
      }
    }
    this.entries.push(dst);
    return true;
  }

  /** every entry removed side by side on the writers, then the trash folder itself (on this thread when a writer
   * failed: an error removing it is thrown, as a failed removal in the tree was) */
  async remove(pool: WriterPool) {
    if (!this.made)
      return;
    const results = await Promise.allSettled(this.entries.map(dir => pool.run(`rm`, {dir})));
    try {
      if (results.some(r => r.status === `rejected`))
        throw new Error();
      fs.rmdirSync(this.root);
    } catch {
      // (a script may have emptied node_modules/.cache meanwhile)
      fs.rmSync(this.root, {recursive: true, force: true});
    }
  }
}

/** A location's `.bin` after a run: its whole list, or (partial) the names set and removed */
export type BinsAfter = {location: string, links: Array<[string, string]>, removed?: Array<string>, partial: boolean};
let lastBins: Array<BinsAfter> = [];
/** the last write's `.bin` folders as Yarn's state lists them (yarnState.ts patchLayout writes them) */
export const lastWrittenBins = () => lastBins;

/** On overlayfs (a container image's layers) a rename copies a lower layer's file up first: a cleared folder's files
 * are then unlinked in place, as before */
const OVERLAYFS_SUPER_MAGIC = 0x794c7630;
const onOverlay = (dir: string) => {
  try {
    return typeof fs.statfsSync === `function` && fs.statfsSync(dir).type === OVERLAYFS_SUPER_MAGIC;
  } catch {
    return false;
  }
};

/** writeDelta, then the staging folder and the trash go whatever happened (and `.cache` when this made it). With
 * `background`, a write that succeeded hands that cleanup over instead of waiting for it (the caller awaits it
 * before it finishes: the trash is gone by then), so the removal of the folders that went overlaps what follows.
 * Nothing else is pending by then: writeDelta settles every write it queued before it returns or throws */
export async function applyDelta(opts: Parameters<typeof writeDelta>[0] & {background?: (cleanup: Promise<void>) => void}) {
  const cacheDir = path.join(opts.cwd, NODE_MODULES, `.cache`);
  const hadCacheDir = fs.existsSync(cacheDir);
  const pool = WriterPool.create();
  const trash = new Trash(trashRootOf(opts.cwd));
  // what a run with this pid left (stopped mid-way: a container's pids repeat) would be merged into this one's
  for (const dir of [stagingRootOf(opts.cwd), trash.root])
    fs.rmSync(dir, {recursive: true, force: true});
  const cleanup = async () => {
    const tc = Date.now();
    try {
      // both on the writers, both settled before they go (the staging folder on this thread when its writer fails)
      const staging = stagingRootOf(opts.cwd);
      const removals = await Promise.allSettled([trash.remove(pool), pool.run(`rm`, {dir: staging}).catch(() => fs.rmSync(staging, {recursive: true, force: true}))]);
      for (const r of removals) {
        if (r.status === `rejected`) {
          throw r.reason;
        }
      }
    } finally {
      await pool.destroy();
      if (!hadCacheDir) {
        try {
          fs.rmdirSync(cacheDir);
        } catch {}
      }
      opts.timings.applyCleanupBgMs = Date.now() - tc;
    }
  };
  let result: Awaited<ReturnType<typeof writeDelta>>;
  try {
    result = await writeDelta(opts, pool, trash);
  } catch (error) {
    // writeDelta's error is the one thrown, not a cleanup's
    await cleanup().catch(() => {});
    throw error;
  }
  if (opts.background) {
    const done = cleanup();
    done.catch(() => {});
    opts.background(done);
  } else {
    await cleanup();
  }
  return result;
}

/**
 * A `.bin`'s links (name -> absolute target). An entry that is not a link (a shim another tool wrote) is no link Yarn
 * made: left out, so the plan leaves it as it is (Yarn leaves what its state does not list)
 */
function readBinLinks(binDir: string, files: Set<string> | null = null) {
  const links = new Map<string, string>();
  let names: Array<string>;
  try {
    names = fs.readdirSync(binDir);
  } catch (error) {
    if (error.code === `ENOENT`)
      return links;
    throw error;
  }
  for (const name of names) {
    let target: string;
    try {
      target = fs.readlinkSync(path.join(binDir, name));
    } catch (error) {
      // a restored tree (CI) holds Yarn's links only: anything else fails the run, as before
      if (error.code === `EINVAL` && keptTree()) {
        files?.add(name);
        continue;
      }
      throw error;
    }
    links.set(name, path.resolve(binDir, target));
  }
  return links;
}

/**
 * A changed package that lists a bin whose `.bin` entry another tool's file holds: Yarn's state may list that name
 * (the link it made at A), so a normal install would delete or replace the file; this stops rather than guess
 */
function guardShimNames(binDir: string, files: Set<string>, changes: Array<FolderChange>, abs: (f: string) => string, manifestAtB: (to: string) => Manifest | undefined) {
  if (files.size === 0 || !keptTree())
    return;
  for (const ch of changes) {
    const lists: Array<Manifest> = [];
    try {
      lists.push(Manifest.fromText(fs.readFileSync(path.join(abs(ch.folder), `package.json`), `utf8`)));
    } catch {}
    const atB = ch.to !== null ? manifestAtB(ch.to) : undefined;
    if (atB)
      lists.push(atB);
    for (const m of lists) {
      for (const name of m.bin.keys()) {
        if (files.has(name)) {
          throw new ApplyGuard(`${binDir}/${name} is not a link (another tool wrote it) and ${ch.folder} lists that bin`, `bin-shim-listed`);
        }
      }
    }
  }
}

/** A bin at B whose name another tool's file holds: Yarn would replace the file, so this stops rather than guess */
function guardBinFiles(binDir: string, after: Map<string, string>) {
  if (!keptTree())
    return;
  for (const name of after.keys()) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(binDir, name));
    } catch {
      continue;
    }
    if (!st.isSymbolicLink()) {
      throw new ApplyGuard(`${binDir}/${name} is not a link (another tool wrote it) and a package at B provides that bin`, `bin-shim-at-b`);
    }
  }
}

async function writeDelta({cwd, folders, copyOf, firstOf = null, checksumOf, integrityOf = () => null, resolutionOf, plugins, timings, bins = null, fetchContext = null, goneContainers = new Set(), skipBins = false, ownNodeModules = new Set(), fetchQueue = null, onFetched = () => {}, conditionalOf = () => false, copiesOf = null}: {
  cwd: string;
  folders: Array<FolderChange>;
  /** an unchanged folder already holding this ident, or null */
  copyOf: (ident: string) => string | null;
  /** of an ident's folders (two or more, none a copy to hardlink from), the one Yarn writes its archive into, or
   * null when the caller cannot tell (see below) */
  firstOf?: ((ident: string, folders: Array<FolderChange>) => string | null) | null;
  /** the lockfile checksum at B for this ident */
  checksumOf: (ident: string) => string | null;
  /** the lockfile integrity at B for this ident (the archive's `sha512-<base64>`; null: none) */
  integrityOf?: (ident: string) => string | null;
  /** B's lockfile resolution for this ident (a patch's ident keeps only its selector) */
  resolutionOf: (ident: string) => string | null;
  plugins: any;
  timings: Record<string, number>;
  /** null with a state file older than the `.bin` records: two packages sharing a bin name fall back */
  bins?: BinChoice | null;
  /** the planner's, when it made one */
  fetchContext?: FetchContext | null;
  /** folders that stop being a container at B (a portal that goes): Yarn leaves their .bin as it is */
  goneContainers?: Set<string>;
  /** leave `.bin` alone (the exact path links them with the node-modules linker's own functions) */
  skipBins?: boolean;
  /** filled with the `node_modules` folders that archives written here hold themselves (absolute paths): Yarn
   * makes them after it removes the folders B's tree lacks, so they stay, empty if nothing else goes there */
  ownNodeModules?: Set<string>;
  /** the planner's head start's fetches (planner/headStart.ts, in fetchContext), when it started any: narrowed to the
   * archives written here, whose fetches it then runs */
  fetchQueue?: FetchQueue | null;
  /** how many of the archives to fetch are in (for a progress bar) */
  onFetched?: (done: number, total: number) => void;
  /** whether a package has os/cpu/libc conditions (Yarn keys its clone slot on its archive then) */
  conditionalOf?: (ident: string) => boolean;
  /** every folder at B holding the package a folder holds (macOS clones: Yarn makes a bin's target 0755 in each) */
  copiesOf?: ((folder: string) => Array<string>) | null;
}, pool: WriterPool, trash: Trash) {
  const t0 = Date.now();
  const abs = (rel: string) => path.join(cwd, rel);
  const touched = new Set(folders.map(f => f.folder));

  // 1. Sources and manifests for every ident written
  const byIdent = new Map<string, Array<string>>();
  for (const f of folders) {
    if (f.to === null)
      continue;
    let l = byIdent.get(f.to);
    if (!l) {
      l = [];
      byIdent.set(f.to, l);
    }
    l.push(f.folder);
  }
  // Yarn writes an archive into one folder and hardlinks its other new copies from that one, without the archive's
  // own node_modules and `.bin` (persistNodeModulesWith: the first entry of its add list per package, then
  // cloneModule), so an archive holding either shows which folder came first. The caller knows the add list's
  // order, or not; when not, an archive holding either stops the write (below), before anything is written
  const changeOf = new Map(folders.map(f => [f.folder, f] as const));
  const firstUnknown = new Set<string>();
  for (const [ident, l] of byIdent) {
    if (l.length < 2)
      continue;
    const first = firstOf?.(ident, l.map(f => changeOf.get(f)!)) ?? null;
    if (first !== null && l.includes(first))
      byIdent.set(ident, [first, ...l.filter(f => f !== first)]);
    else
      firstUnknown.add(ident);
  }

  let fetchCtx: FetchContext | null = fetchContext ?? null;
  const getFetchCtx = async () => {
    if (fetchCtx === null) {
      const tc = Date.now();
      fetchCtx = await makeFetchContext(cwd, plugins);
      timings.applyConfigMs = Date.now() - tc;
    }
    return fetchCtx;
  };
  // the exec: fetcher runs its generator in a script environment built from the whole project
  let fullProject: any = null;
  const getFullProject = async () => {
    if (fullProject === null) {
      const tp = Date.now();
      const ctx = await getFetchCtx();
      fullProject = (await Project.find(ctx.configuration, ctx.project.cwd)).project;
      timings.applyProjectMs = Date.now() - tp;
    }
    return fullProject;
  };

  // macOS with nmDirClone (NodeModulesLinker persistNodeModulesWith): a package with a checksum is copied once into
  // its slot in the clone store, and every folder of it is a clone of that slot; one without a checksum is written
  // the hardlinks-local way. Only a kept tree clones (a restored one, CI, stopped before: changedFiles.ts), and only a
  // run that writes a package reads the setting
  let dirCloneStore: PortablePath | null = null;
  let dirCloneHardlinks = false;
  if (process.platform === `darwin` && keptTree() && folders.some(f => f.to !== null)) {
    const ctx = await getFetchCtx();
    if (ctx.configuration.get(`nmDirClone`) && ctx.configuration.get(`nmMode`) !== `hardlinks-global`) {
      dirCloneStore = getDirCloneStore(ctx.configuration);
      dirCloneHardlinks = ctx.configuration.get(`nmMode`) === `hardlinks-local`;
    }
  }
  const relOf = (absPath: string) => path.relative(cwd, absPath);
  const slotKeyOf = (checksum: string | null) => checksum === null ? null : checksum.slice(checksum.indexOf(`/`) + 1);

  // file writes go to the thread pool, up to 64 at a time, while the next files are read out of an archive
  const inflight = new Set<Promise<void>>();
  let writeError: unknown = null;
  const queueWrite = async (write: () => Promise<void>) => {
    const p: Promise<void> = write().then(() => {
      inflight.delete(p);
    }, error => {
      inflight.delete(p);
      writeError ??= error;
    });
    inflight.add(p);
    if (inflight.size >= 64)
      await Promise.race(inflight);
  };
  const settle = async () => {
    while (inflight.size > 0)
      await Promise.all(inflight);
  };
  // An archive's files, written under `dir` as they will be in `finalDir` (symlinks are made relative to it); `files`
  // gets every entry, as the source's file list. The archive's own top-level node_modules is not descended
  const extract = async (zfs: FakeFS<PortablePath>, prefix: PortablePath, dir: string, finalDir: string, files: Set<string>) => {
    fs.mkdirSync(dir, {recursive: true});
    const visit = async (rel: PortablePath) => {
      const srcDir = ppath.join(prefix, rel);
      for (const e of zfs.readdirSync(srcDir, {withFileTypes: true})) {
        const relEntry = ppath.join(rel, e.name);
        files.add(relEntry);
        const srcEntry = ppath.join(srcDir, e.name);
        const dstEntry = path.join(dir, npath.fromPortablePath(relEntry));
        if (e.isFile()) {
          const data = zfs.readFileSync(srcEntry);
          const mode = zfs.lstatSync(srcEntry).mode & 0o777;
          // the same default mode as writeFileSync, then the archive's when it is not 0644
          await queueWrite(async () => {
            await fs.promises.writeFile(dstEntry, data);
            if (mode !== 0o644) {
              await fs.promises.chmod(dstEntry, mode);
            }
          });
        } else if (e.isDirectory()) {
          fs.mkdirSync(dstEntry, {recursive: true});
          if (relEntry !== NODE_MODULES)
            await visit(relEntry);
        } else if (e.isSymbolicLink()) {
          const finalDirname = path.dirname(path.join(finalDir, npath.fromPortablePath(relEntry)));
          fs.symlinkSync(path.relative(finalDirname, path.resolve(finalDirname, npath.fromPortablePath(zfs.readlinkSync(srcEntry)))), dstEntry);
        }
      }
    };
    await visit(`.` as PortablePath);
  };
  // the staging folder (see applyDelta)
  const stagingRoot = stagingRootOf(cwd);
  let staged = 0;
  let extractTurn = Promise.resolve();
  const sources = new Map<string, Source>();
  const manifests = new Map<string, Manifest>();
  let fetched = 0;
  const tf = Date.now();
  // Links and copies first, in order; the archives are fetched afterwards, 32 at a time as Yarn's fetch step does
  // (FETCHER_CONCURRENCY). The first failure in ident order stops the run, before anything is written
  // time from each fetch's end to its files being queued for writing (manifest, reading the archive), out of
  // applySourcesMs
  let listMs = 0;
  // the writers' time reading archives out (summed), the archives they could not read, and the time from the last
  // fetch to the last archive written out (what extraction adds to the fetches)
  let extractMs = 0;
  let extractFallbacks = 0;
  let lastFetchAt = 0;
  let lastExtractAt = 0;
  const extractions: Array<Promise<void>> = [];
  // npm packages not in the cache go from the downloaded tarball to the staging folder: those with a lockfile integrity
  // (checked against the tarball), and (nmDeltaDirectExtract) those without a lockfile checksum
  let directCount = 0;
  let directVerified = 0;
  let directVerifyMs = 0;
  let directStored = 0;
  let directStoreMs = 0;
  let directFallbacks = 0;
  let directErrors = 0;
  let directReadMs = 0;
  let directWriteMs = 0;
  type ArchiveJob = {ident: string, resolution: string, pkg: any, checksums: Map<any, string>, integrity: string | null, exec: boolean, npm: boolean};
  const jobs: Array<ArchiveJob> = [];
  const failures = new Map<string, Error>();
  for (const ident of byIdent.keys()) {
    // a workspace: Yarn links it with a relative symlink to its folder
    const wsAt = ident.indexOf(`@workspace:`);
    if (wsAt > 0) {
      const p = ident.slice(wsAt + `@workspace:`.length);
      const dir = abs(p === `.` ? `` : p);
      sources.set(ident, {kind: `link`, dir});
      manifests.set(ident, Manifest.fromText(fs.readFileSync(path.join(dir, `package.json`), `utf8`)));
      continue;
    }
    // a soft package's ident is its resolution (no `#` to cut)
    const identKind = sourceKindOf(ident);
    const soft = identKind === `link` || identKind === `portal`;
    if (dirCloneStore !== null && !soft) {
      const key = slotKeyOf(checksumOf(ident));
      const slot = key !== null ? npath.fromPortablePath(getDirCloneSlot(dirCloneStore, key)) : null;
      if (slot !== null && fs.existsSync(path.join(slot, `package.json`))) {
        sources.set(ident, {kind: `slot`, dir: slot});
        manifests.set(ident, Manifest.fromText(fs.readFileSync(path.join(slot, `package.json`), `utf8`)));
        continue;
      }
    }
    const copy = soft || dirCloneStore !== null ? null : copyOf(ident);
    if (copy !== null && !touched.has(copy) && fs.existsSync(path.join(abs(copy), `package.json`))) {
      sources.set(ident, {kind: `copy`, dir: abs(copy)});
      manifests.set(ident, Manifest.fromText(fs.readFileSync(path.join(abs(copy), `package.json`), `utf8`)));
      continue;
    }
    const resolution = resolutionOf(ident);
    if (resolution === null) {
      failures.set(ident, new ApplyGuard(`no lockfile entry for ${ident}`, `no-lockfile-entry`));
      break;
    }
    const locator = structUtils.parseLocator(resolution);
    const kind = sourceKindOf(resolution);
    if (kind === null) {
      failures.set(ident, new ApplyGuard(`${resolution} comes from an unsupported source (${unsupportedSourceOf(resolution)})`, `apply-unsupported-source`));
      break;
    }
    // a package for one platform often has no checksum in the lockfile (it was never fetched where the
    // lockfile was written); Yarn then fetches it without one, and so does this
    const checksum = checksumOf(ident);
    const pkg = {
      ...locator,
      version: null,
      languageName: `node`,
      linkType: soft ? `SOFT` : `HARD`,
      conditions: null,
      dependencies: new Map(),
      peerDependencies: new Map(),
      dependenciesMeta: new Map(),
      peerDependenciesMeta: new Map(),
      bin: new Map(),
    };
    const checksums = new Map(checksum !== null ? [[locator.locatorHash, checksum]] : []);
    if (soft) {
      // NodeModulesLinker.installPackage: the package's location is its fetched fs's real path; the linker
      // symlinks it there. A `link:` package has no bins (createBinSymlinkMap skips link locators); a portal's
      // come from its manifest
      const ctx = await getFetchCtx();
      let location: PortablePath;
      try {
        const result = await ctx.fetcher.fetch(pkg, {checksums, project: ctx.project, cache: ctx.cache, fetcher: ctx.fetcher, report: new ThrowReport(), cacheOptions: {}});
        location = ppath.resolve(result.packageFs.getRealPath(), result.prefixPath);
        result.releaseFs?.();
      } catch (error) {
        failures.set(ident, new ApplyGuard(`could not fetch ${resolution}: ${error.message}`, `fetch-soft-package`));
        break;
      }
      const dir = npath.fromPortablePath(location);
      sources.set(ident, {kind: `link`, dir});
      const manifestPath = path.join(dir, `package.json`);
      manifests.set(ident, kind === `portal` && fs.existsSync(manifestPath) ? Manifest.fromText(fs.readFileSync(manifestPath, `utf8`)) : new Manifest());
      fetched++;
      continue;
    }
    jobs.push({ident, resolution, pkg, checksums, integrity: kind === `npm` ? integrityOf(ident) : null, exec: kind === `exec`, npm: kind === `npm`});
  }
  // The fetches in order of expected archive size, largest first (below). The expected size of a package is that of
  // the archive in the cache of the version its folders held at A (a version bump keeps most of a package); a package
  // with no such archive counts as the median. Only the order changes
  const biggestFirst = <T extends {ident: string}>(list: Array<T>, cache: Cache): Array<{j: T, size: number}> => {
    const to = Date.now();
    const fromOf = new Map<string, Set<string>>();
    for (const f of folders) {
      if (f.to === null || f.from === null || f.from.includes(`@workspace:`))
        continue;
      let l = fromOf.get(f.to);
      if (!l)
        fromOf.set(f.to, l = new Set());
      l.add(f.from);
    }
    // archive names without their checksum or cache key part: `<slugified locator>-<10 hex or key>.zip`
    const archives = new Map<string, string>();
    for (const dir of [cache.cwd, cache.mirrorCwd]) {
      if (dir === null)
        continue;
      let names: Array<string> = [];
      try {
        names = fs.readdirSync(npath.fromPortablePath(dir));
      } catch {}
      for (const name of names) {
        const cut = name.lastIndexOf(`-`);
        if (name.endsWith(`.zip`) && cut > 0 && !archives.has(name.slice(0, cut)))
          archives.set(name.slice(0, cut), path.join(npath.fromPortablePath(dir), name));
      }
    }
    const sizeOf = (ident: string): number | null => {
      let size: number | null = null;
      for (const from of fromOf.get(ident) ?? []) {
        try {
          const file = archives.get(structUtils.slugifyLocator(structUtils.parseLocator(from)));
          if (file !== undefined)
            size = Math.max(size ?? 0, fs.statSync(file).size);
        } catch {}
      }
      return size;
    };
    const sizes = list.map(j => sizeOf(j.ident));
    const known = sizes.filter((x): x is number => x !== null).sort((x, y) => x - y);
    const median = known.length > 0 ? known[Math.floor(known.length / 2)] : 0;
    const order = list.map((j, k) => ({j, k, size: sizes[k] ?? median}));
    order.sort((x, y) => y.size - x.size || x.k - y.k);
    timings.applyOrderMs = Date.now() - to;
    timings.applySizesKnown = known.length;
    return order;
  };

  // no archive to write: the head start's downloads stop (fetchQueue.ts stop)
  if (jobs.length === 0)
    fetchQueue?.stop();
  if (jobs.length > 0) {
    let jobsFetched = 0;
    const fetchedJob = () => {
      fetched++;
      onFetched(++jobsFetched, jobs.length);
    };
    onFetched(0, jobs.length);
    const ctx = await getFetchCtx();
    // the fetch hashes what it downloads or finds in the cache, as Yarn's fetch step does; the archive is then
    // written out to the staging folder straight away, so the downloads and the writes overlap
    // a package with a lockfile integrity goes straight from the tarball, checked against it; nmDeltaDirectExtract
    // (default: off) sends new npm packages without a lockfile checksum the same way
    const directOn = ctx.configuration.get(`nmDeltaDirectExtract`);
    timings.applyDirectOn = directOn ? 1 : 0;
    const npmModule = npmModuleOf(plugins);
    // the npm fetcher Yarn would use, a lockfile integrity (or no lockfile checksum, with nmDeltaDirectExtract), no
    // archive in the cache or its mirror, and a cache that may be written to; a package with a checksum and no
    // integrity takes the zip route, which checks the checksum, and so does one whose archive is in the cache
    const directOk = (job: ArchiveJob) => {
      // macOS clone slots are keyed on the cached archive (the zip route)
      if (dirCloneStore !== null)
        return false;
      if (!job.npm || npmModule === null || ctx.cache.immutable)
        return false;
      const checksum = job.checksums.get(job.pkg.locatorHash) ?? null;
      if (job.integrity === null && !(directOn && checksum === null))
        return false;
      const fetchers: Array<any> | undefined = (ctx.fetcher as any).fetchers;
      const chosen = fetchers?.find(f => f.supports(job.pkg, {project: ctx.project, fetcher: ctx.fetcher}));
      if (!(chosen instanceof npmModule.NpmSemverFetcher) && !(chosen instanceof npmModule.NpmHttpFetcher))
        return false;
      const cachePath = ctx.cache.getLocatorPath(job.pkg, checksum);
      if (cachePath !== null && (ctx.cache.markedFiles.has(cachePath) || fs.existsSync(npath.fromPortablePath(cachePath))))
        return false;
      const mirrorPath = ctx.cache.getLocatorMirrorPath(job.pkg);
      return mirrorPath === null || !fs.existsSync(npath.fromPortablePath(mirrorPath));
    };
    const resolveDownload = async <T>(job: ArchiveJob, outcome: Promise<T>) => {
      try {
        const prepared = await outcome;
        lastFetchAt = Date.now();
        return prepared;
      } catch (error) {
        throw new ApplyGuard(`could not fetch ${job.resolution}: ${error.message}`, `fetch-direct-download`);
      }
    };
    // The lockfile's checksum is that of the cache archive Yarn makes from a tarball, and its integrity that of the
    // tarball: a tarball that is not the one the lockfile records stops the run, as a checksum mismatch stops Yarn's
    // fetch (and its normal install's check of the integrity). The writers read the stored archive out as the zip
    // route's archives; false: the tarball needs the zip route
    const writeStored = async (job: ArchiveJob, prepared: Prepared | null): Promise<boolean> => {
      // (Yarn wouldn't download it after all: in the cache or its mirror)
      if (prepared === null)
        return false;
      directVerifyMs += prepared.verifyMs;
      directStoreMs += prepared.storeMs;
      if (prepared.integrity !== job.integrity) {
        prepared.archive?.release();
        throw new ApplyGuard(`the archive of ${job.resolution} doesn't match the integrity in the lockfile (expected ${job.integrity}, got ${prepared.integrity})`, `archive-integrity-mismatch`);
      }
      if (prepared.staged) {
        const early = prepared.staged;
        const dir = path.join(stagingRoot, String(staged++));
        fs.mkdirSync(stagingRoot, {recursive: true});
        try {
          fs.renameSync(path.join(npath.fromPortablePath(early.folder), `stage`), dir);
        } catch {
          // The remote result was consumed. Retry locally with the same integrity.
          timings.applyPreStageMisses = (timings.applyPreStageMisses ?? 0) + 1;
          const checksum = job.checksums.get(job.pkg.locatorHash) ?? null;
          const retry = queue.takeStored(job.resolution, job.pkg, checksum, 0, job.integrity!);
          return await writeStored(job, await resolveDownload(job, retry));
        }
        manifests.set(job.ident, Manifest.fromText(early.manifest));
        sources.set(job.ident, {kind: `archive`, staged: dir, files: new Set(early.entries)});
        fetchedJob();
        directVerified++;
        directCount++;
        lastExtractAt = Date.now();
        timings.applyPreStaged = (timings.applyPreStaged ?? 0) + 1;
        timings.applyTarBytes = (timings.applyTarBytes ?? 0) + early.bytes;
        directReadMs += early.parseMs;
        directWriteMs += early.writeMs;
        return true;
      }
      directVerified++;
      // the reading failed: the zip route then gives Yarn's own outcome
      if (prepared.archive === null) {
        directErrors++;
        directFallbacks++;
        return false;
      }
      await readOut(job, prepared.archive);
      directStored++;
      directCount++;
      return true;
    };
    // a tarball without a lockfile checksum (nmDeltaDirectExtract), as core's tar reading gives it, written by the
    // writers; false: the tarball needs the zip route
    const writeTarTree = async (job: ArchiveJob, tgz: Buffer) => {
      const tr = Date.now();
      let tree;
      try {
        tree = await readTarTree(tgz, structUtils.getIdentVendorPath(job.pkg));
      } catch (error) {
        // the zip route then gives Yarn's own outcome (an error there is an ApplyGuard)
        if (!(error instanceof TarUnsupported))
          directErrors++;
        directFallbacks++;
        return false;
      } finally {
        directReadMs += Date.now() - tr;
      }
      const dir = path.join(stagingRoot, String(staged++));
      const bytes = tree.files.reduce((n, f) => n + f.data.length, 0);
      const count = pool.size > 1 ? Math.max(1, Math.min(pool.size, Math.floor(bytes / (32 * 1024 * 1024)))) : 1;
      const parts = partsOf(tree, dir, count);
      const done = await Promise.all(parts.map(args => pool.run(`write`, args, [args.data.buffer as ArrayBuffer])));
      directWriteMs += Math.max(...done.map(x => x.ms));
      manifests.set(job.ident, Manifest.fromText(tree.manifest));
      sources.set(job.ident, {kind: `archive`, staged: dir, files: new Set(tree.entries)});
      fetchedJob();
      directCount++;
      lastExtractAt = Date.now();
      return true;
    };
    type DirectDownload = Promise<Prepared | Buffer | null>;
    const fetchDirect = async (job: ArchiveJob, download: DirectDownload) => {
      const result = await resolveDownload(job, download);
      const out = Buffer.isBuffer(result) ? writeTarTree(job, result) : writeStored(job, result);
      const settled = out.then(async written => {
        if (!written) {
          await zipRoute(job, fetchZip(job, 0));
        }
      }).catch(error => {
        failures.set(job.ident, error);
      });
      extractions.push(settled);
    };
    // Yarn's fetches of the zip route, largest archive first (fetchQueue.ts): the head start's queue, narrowed to the
    // archives written here, else one of their own; as many under way as Yarn's worker pool has workers
    const slots = Math.max(1, Number(ctx.configuration.get(`taskPoolConcurrency`)) || 1);
    const queue = fetchQueue ?? new FetchQueue(ctx, npmModuleOf(plugins), slots);
    // Yarn's fetch of a job, from the queue (`expected`: its archive's expected size, until it is downloaded)
    const fetchZip = (job: ArchiveJob, expected: number) => queue.get(job.resolution, job.pkg, job.checksums.get(job.pkg.locatorHash) ?? null, expected, {npm: job.npm, project: job.exec ? getFullProject : undefined});
    // `outcome`: Yarn's fetch of the job's package (fetchZip)
    const zipRoute = async (job: ArchiveJob, outcome: Promise<any>) => {
      // nothing is written to the tree yet: a fetch that fails (network, checksum) falls back to a normal install
      let first: {fs: FakeFS<PortablePath>, prefix: PortablePath, release?: () => void};
      try {
        const result = await outcome;
        // the fetchers give the prefix relative to the archive root; ZipFS's readdir with file types stats the
        // joined path without resolving it, so it must be absolute
        first = {fs: result.packageFs, prefix: ppath.resolve(PortablePath.root, result.prefixPath), release: result.releaseFs, checksum: result.checksum} as any;
      } catch (error) {
        failures.set(job.ident, new ApplyGuard(`could not fetch ${job.resolution}: ${error.message}`, `fetch-zip-route`));
        return;
      }
      lastFetchAt = Date.now();
      if (dirCloneStore !== null) {
        // getPackageChecksum: the fetch's checksum, or for a conditional package one of its archive
        const result = first as any;
        let key: string | null = null;
        try {
          const fetchedChecksum = (first as any).checksum as string | undefined;
          if (fetchedChecksum) {
            key = slotKeyOf(fetchedChecksum);
          } else if (conditionalOf(job.ident)) {
            const archivePath = first.fs.getRealPath();
            const st = fs.statSync(npath.fromPortablePath(archivePath));
            if (st.isFile())
              key = require(`@yarnpkg/core`).hashUtils.makeHash(`conditional`, archivePath, `${st.size}`, `${st.mtimeMs}`);
          }
          if (key !== null) {
            const slot = getDirCloneSlot(dirCloneStore, key);
            await ensureDirCloneSlotFrom(slot, first.fs, first.prefix);
            const dir = npath.fromPortablePath(slot);
            manifests.set(job.ident, Manifest.fromText(fs.readFileSync(path.join(dir, `package.json`), `utf8`)));
            sources.set(job.ident, {kind: `slot`, dir});
            fetchedJob();
            void result;
            return;
          }
        } catch (error) {
          failures.set(job.ident, new ApplyGuard(`could not write ${job.resolution} into its clone slot: ${error.message}`, `clone-slot-write`));
          return;
        } finally {
          if (key !== null)
            first.release?.();
        }
      }
      const out = readOut(job, first).catch(error => {
        failures.set(job.ident, error);
      });
      // on the writers the archive is read out while this runner goes on to its next fetch; the ZipFS way keeps
      // the runner (an archive waiting its turn stays open)
      if (pool.size > 0)
        extractions.push(out);
      else
        await out;
    };
    const readOut = async (job: ArchiveJob, first: {fs: FakeFS<PortablePath>, prefix: PortablePath, release?: () => void}) => {
      // the archive read out by a writer, side by side with the others (the cache's AliasFS knows the archive's
      // path without opening it); anything the writer cannot read goes the ZipFS way below
      let zipPath: string | null = null;
      try {
        const real = (first.fs as any).getRealPath?.();
        if (typeof real === `string` && real.endsWith(`.zip`))
          zipPath = npath.fromPortablePath(real as PortablePath);
      } catch {}
      if (zipPath !== null) {
        const dir = path.join(stagingRoot, String(staged++));
        let r: ExtractResult | null = null;
        // a big archive is read out by several writers side by side, each writing a share of its files
        // (NM_DELTA_EXTRACT_PART_BYTES of archive per writer, 0: one writer)
        const perPart = process.env.NM_DELTA_EXTRACT_PART_BYTES !== undefined ? Number(process.env.NM_DELTA_EXTRACT_PART_BYTES) : 8 * 1024 * 1024;
        let count = 1;
        if (perPart > 0 && pool.size > 1) {
          try {
            count = Math.max(1, Math.min(pool.size, Math.floor(fs.statSync(zipPath).size / perPart)));
          } catch {}
        }
        const finalDir = abs(byIdent.get(job.ident)![0]);
        const parts = await Promise.allSettled(Array.from({length: count}, (_, index) => {
          return pool.run(`extract`, {zipPath, prefix: first.prefix, dir, finalDir, ...(count > 1 ? {part: {index, count}} : {})});
        }));
        if (parts.every(x => x.status === `fulfilled`)) {
          const done = parts.map(x => (x as PromiseFulfilledResult<ExtractResult>).value);
          // every part lists all of the files; the manifest comes from the part that wrote it
          r = {files: done[0].files, manifest: done.find(x => x.manifest !== null)?.manifest ?? null, ms: Math.max(...done.map(x => x.ms))};
        } else {
          extractFallbacks++;
          fs.rmSync(dir, {recursive: true, force: true});
        }
        if (r !== null) {
          fetchedJob();
          extractMs += r.ms;
          lastExtractAt = Date.now();
          try {
            manifests.set(job.ident, Manifest.fromText(r.manifest ?? first.fs.readFileSync(ppath.join(first.prefix, `package.json` as PortablePath), `utf8`)));
          } finally {
            first.release?.();
          }
          sources.set(job.ident, {kind: `archive`, staged: dir, files: new Set(r.files)});
          return;
        }
      }
      // one archive is read out at a time, the others' downloads going on meanwhile; an archive stays open only
      // while its files are read out (hundreds held open go stale, and several open at once crowd libzip's memory)
      const turn = extractTurn;
      let done!: () => void;
      extractTurn = new Promise<void>(resolve => done = resolve);
      await turn;
      const tl = Date.now();
      try {
        fetchedJob();
        manifests.set(job.ident, Manifest.fromText(first.fs.readFileSync(ppath.join(first.prefix, `package.json` as PortablePath), `utf8`)));
        const files = new Set<string>();
        const dir = path.join(stagingRoot, String(staged++));
        await extract(first.fs, first.prefix, dir, abs(byIdent.get(job.ident)![0]), files);
        sources.set(job.ident, {kind: `archive`, staged: dir, files});
      } finally {
        first.release?.();
        listMs += Date.now() - tl;
        lastExtractAt = Date.now();
        done();
      }
    };
    // Claim direct downloads before narrowing speculative work.
    const zips: Array<Promise<void>> = [];
    const directs: Array<Promise<void>> = [];
    const order = biggestFirst(jobs, ctx.cache);
    const direct = new Map<ArchiveJob, DirectDownload>();
    timings.applyHeadStartUsed = jobs.filter(job => queue.startedEarly(job.resolution, job.checksums.get(job.pkg.locatorHash) ?? null)).length;
    for (const {j: job, size} of order) {
      if (!directOk(job))
        continue;
      const download = job.integrity === null
        ? queue.takeTarball(job.resolution, job.pkg, size)
        : queue.takeStored(job.resolution, job.pkg, job.checksums.get(job.pkg.locatorHash) ?? null, size, job.integrity);
      if (download !== null)
        direct.set(job, download);
    }
    queue.narrow(new Set(jobs.filter(job => !direct.has(job)).map(job => job.resolution)), slots);
    for (const {j: job, size} of order) {
      const download = direct.get(job);
      if (download) {
        directs.push(fetchDirect(job, download).catch(error => {
          failures.set(job.ident, error);
        }));
      } else {
        zips.push(zipRoute(job, fetchZip(job, size)).catch(error => {
          failures.set(job.ident, error);
        }));
      }
    }
    await Promise.all([...zips, ...directs]);
    // a direct write that needs the zip route queues that one's read-out late
    for (let n = 0; n < extractions.length; n++)
      await extractions[n];
    queue.stop();
  }
  // every write settles before anything is reported (the staging folder is then removed)
  await settle();
  for (const ident of byIdent.keys()) {
    const failure = failures.get(ident);
    if (failure)
      throw failure;
  }
  if (writeError !== null)
    throw writeError;
  for (const ident of firstUnknown) {
    const s = sources.get(ident)!;
    if (s.kind === `archive` && (s.files.has(NODE_MODULES) || s.files.has(`.bin`)))
      throw new ApplyGuard(`${ident} has its own node_modules or .bin folder and goes to ${byIdent.get(ident)!.length} folders: which one Yarn writes its archive into is not known here`, `archive-own-node-modules`);
  }
  timings.applySourcesMs = Date.now() - tf;
  timings.applySourcesListMs = listMs;
  timings.applyExtractMs = extractMs;
  timings.applyExtractTailMs = Math.max(0, lastExtractAt - lastFetchAt);
  timings.applyFetchesMs = lastFetchAt > 0 ? lastFetchAt - tf : 0;
  timings.applyExtractFallbacks = extractFallbacks;
  timings.applyDirect = directCount;
  timings.applyDirectFallbacks = directFallbacks;
  timings.applyDirectErrors = directErrors;
  timings.applyDirectReadMs = directReadMs;
  timings.applyDirectWriteMs = directWriteMs;
  timings.applyDirectVerified = directVerified;
  timings.applyDirectVerifyMs = directVerifyMs;
  timings.applyDirectStored = directStored;
  timings.applyDirectStoreMs = directStoreMs;
  timings.applyWriters = pool.size;

  const sourceHas = (ident: string, rel: string) => {
    const s = sources.get(ident)!;
    if (s.kind === `copy` || s.kind === `link` || s.kind === `slot`)
      return fs.existsSync(path.join(s.dir, rel));
    return (s as any).files.has(ppath.normalize(npath.toPortablePath(rel)));
  };

  // whether the package tree A holds in the changed folder a `.bin` link points into lists that link's name and
  // target (Yarn linked it); the folder's manifest is read before anything is written
  const linkedAtA = (changes: Array<FolderChange>, name: string, target: string) => {
    const ch = changes.find(x => target === abs(x.folder) || target.startsWith(`${abs(x.folder)}/`));
    if (!ch || ch.from === null)
      return false;
    const lists = (value: string | undefined) => typeof value === `string` && value !== `` && path.join(abs(ch.folder), npath.fromPortablePath(value as PortablePath)) === target;
    let fromDisk: boolean;
    try {
      fromDisk = lists(Manifest.fromText(fs.readFileSync(path.join(abs(ch.folder), `package.json`), `utf8`)).bin.get(name));
    } catch {
      // no manifest to tell: Yarn's, as before
      fromDisk = true;
    }
    // a workspace's folder is a link to the workspace, whose manifest is B's by now: tree A's comes from the bake's
    // record (facts-map-dry-run drops its get-resolved-facts bin; the root link to it is Yarn's, which Yarn removes)
    const wsBins = ch.from.includes(`@workspace:`) ? bins?.wsBinsAtA?.(ch.from) ?? null : null;
    if (wsBins === null)
      return fromDisk;
    const atA = lists(wsBins.get(name));
    if (atA !== fromDisk)
      ruleHit(`ws-bins-at-a`, `${ch.folder}: ${name}`);
    return atA;
  };

  // Folders that held a package at A and are a link at B (a workspace, `link:` or `portal:`): the removals (3.) take
  // tree A's folder whole and the writes (4.) make the link, so from then on a path below the folder leads into the
  // linked folder
  const relinked = folders.filter(f => f.from !== null && f.to !== null && sources.get(f.to)?.kind === `link`);
  const relinkOf = (rel: string) => relinked.find(f => rel === f.folder || rel.startsWith(`${f.folder}/`)) ?? null;
  // whether a path (relative), as it is before the writes, leads through a symlink (a folder that is a link at A)
  const viaLinkAtA = (rel: string) => {
    let p = cwd;
    for (const seg of rel.split(`/`).filter(s => s !== ``)) {
      p = path.join(p, seg);
      try {
        if (fs.lstatSync(p).isSymbolicLink())
          return true;
      } catch {
        return false;
      }
    }
    return false;
  };
  // the links in `<c>/node_modules/.bin` before the writes. Below a folder that is a link at A and holds a package at
  // B, that `.bin` is the linked folder's: tree A's bin map has no location there (createBinSymlinkMap does not go
  // below a link), so Yarn has nothing to forget or keep in it
  const binsBefore = (c: string, binDir: string, files: Set<string> | null = null) => {
    if (!fs.existsSync(binDir))
      return new Map<string, string>();
    if (viaLinkAtA(c)) {
      ruleHit(`old-link-bin-not-read`, c);
      return new Map<string, string>();
    }
    return readBinLinks(binDir, files);
  };

  // `.bin` at B with the state file's records: Yarn's pick (binOrder.ts) where two packages share a name
  const planBins = (c: string, changes: Array<FolderChange>, choice: BinChoice) => {
    const binDir = binDirOf(cwd, c);
    const files = new Set<string>();
    const before = binsBefore(c, binDir, files);
    guardShimNames(binDir, files, changes, abs, to => manifests.get(to));
    const after = new Map(before);
    const changedAbs = changes.map(ch => abs(ch.folder));
    const inChanged = (t: string) => changedAbs.some(a => t === a || t.startsWith(`${a}/`));
    // Yarn forgets the links into a folder it writes again (invalidateBinSymlinks) before it persists the bins, so
    // a link there whose name nothing provides at B is left as it is (root oxlint 1.9.0 -> 1.78.0 drops
    // oxc_language_server; the link stays, dangling)
    const rewrittenAbs = changes.filter(isRewrite).map(ch => abs(ch.folder));
    const inRewritten = (t: string) => rewrittenAbs.some(a => t === a || t.startsWith(`${a}/`));
    const keptWsAbs = changes.filter(ch => ch.from !== null && ch.to !== null && !isRewrite(ch)).map(ch => abs(ch.folder));
    const left = new Set<string>();
    // left links whose name B's bin map still has at the location: Yarn keeps the location, so its .bin stays
    const held = new Set<string>();
    // A workspace's own bins (createBinSymlinkMap gives them to the workspace's location, which buildLocationTree
    // keys by the workspace's packageLocation, with a trailing slash): syncPreinstallStateWithDisk reads tree A's
    // records back only for locations without one, so those links are not in Yarn's prior state and it never removes
    // them. Only a name a package in the workspace's node_modules shared at A (tree A's record) was Yarn's to remove.
    // Not the root's: its record's key is empty, which reads back as the project folder, the root location's key
    const ownAbs = c === `` || c.includes(NODE_MODULES) ? null : abs(c);
    const ownTarget = (t: string) => ownAbs !== null && (t === ownAbs || t.startsWith(`${ownAbs}/`)) && !t.startsWith(`${path.join(ownAbs, NODE_MODULES)}/`);
    const ownUntracked = (name: string, t: string) => ownTarget(t) && (choice.providersAtA(c, name) ?? []).length === 0;
    const untracked = new Set<string>();
    const nmRel = c ? `${c}/${NODE_MODULES}/` : `${NODE_MODULES}/`;
    const names = new Set<string>(choice.forced.get(c) ?? []);
    // Yarn re-decides the links its state lists (a container's packages' bins). A link into a changed folder whose
    // package at A (its manifest is still tree A's here) does not list it was made by something else: Yarn leaves it,
    // unless a package at B takes its name
    const strays = new Set<string>();
    for (const [name, target] of before) {
      if (!inChanged(target))
        continue;
      if (linkedAtA(changes, name, target))
        names.add(name);
      else
        strays.add(name);
    }
    const fresh = new Map<string, Map<string, string>>(); // name -> provider folder -> target, at B
    for (const ch of changes) {
      if (ch.to === null)
        continue;
      for (const [name, value] of manifests.get(ch.to)!.bin) {
        if (value === `` || !sourceHas(ch.to, value))
          continue;
        names.add(name);
        let m = fresh.get(name);
        if (!m)
          fresh.set(name, m = new Map());
        m.set(ch.folder, path.join(abs(ch.folder), npath.fromPortablePath(value as PortablePath)));
      }
    }
    // a workspace's own bins win in its node_modules/.bin (createBinSymlinkMap merges them last)
    let self: Map<string, string> | null = null;
    if (!c.includes(NODE_MODULES) && names.size > 0) {
      self = new Map();
      try {
        const m = Manifest.fromText(fs.readFileSync(path.join(abs(c), `package.json`), `utf8`));
        for (const [name, value] of m.bin) {
          const target = path.join(abs(c), npath.fromPortablePath(value as PortablePath));
          if (value !== `` && fs.existsSync(target))
            self.set(name, target);
        }
      } catch {}
    }
    const touchedFolder = (f: string) => changes.some(ch => ch.folder === f);
    const binOfDisk = (f: string, name: string) => {
      try {
        const value = Manifest.fromText(fs.readFileSync(path.join(abs(f), `package.json`), `utf8`)).bin.get(name);
        if (typeof value === `undefined` || value === ``)
          return null;
        const target = path.join(abs(f), npath.fromPortablePath(value as PortablePath));
        return fs.existsSync(target) ? target : null;
      } catch {
        return null;
      }
    };
    for (const name of names) {
      const own = self?.get(name);
      if (typeof own !== `undefined`) {
        after.set(name, own);
        continue;
      }
      const provs = new Map<string, string>(fresh.get(name) ?? []);
      // the link Yarn made at A, into a package that does not change (it may lack the target: Yarn leaves it)
      const cur = before.get(name);
      if (typeof cur !== `undefined` && !inChanged(cur)) {
        const rel = path.relative(cwd, cur);
        if (rel.startsWith(nmRel)) {
          const segs = rel.slice(nmRel.length).split(`/`);
          provs.set(`${nmRel}${segs[0].startsWith(`@`) ? `${segs[0]}/${segs[1]}` : segs[0]}`, cur);
        }
      }
      for (const f of choice.providersAtA(c, name) ?? []) {
        if (provs.has(f) || touchedFolder(f))
          continue;
        const target = binOfDisk(f, name);
        if (target !== null)
          provs.set(f, target);
      }
      // The workspace's own link won over a package in its node_modules at A (createBinSymlinkMap merges the own bins
      // last) and the workspace drops the name. Yarn's prior state for the location holds that package's link; the own
      // one, keyed by the workspace's packageLocation with a trailing slash, is never read back
      // (syncPreinstallStateWithDisk). Yarn forgets the record when it writes the package's folder again
      // (invalidateBinSymlinks), then leaves a name nothing provides at B as it is; it keeps the record when the
      // folder is not written again, and skips the name where B links the same target (persistBinSymlinks). Either
      // way the own link stays. With two or more such packages, tree A's record is Yarn's pick among them at A, which
      // the bake does not keep: stop
      const atA = choice.providersAtA(c, name) ?? [];
      let recordAtA: string | null = null;
      let recordForgotten = false;
      if (typeof cur !== `undefined` && ownTarget(cur) && atA.length > 0) {
        if (atA.length > 1)
          throw new ApplyGuard(`${c}/node_modules/.bin/${name}: the workspace drops its own bin, which shadowed ${atA.length} packages' at A: which one tree A's record holds is not known`, `bin-workspace-drops-own`);
        const ch = changes.find(x => x.folder === atA[0]);
        if (ch === undefined) {
          recordAtA = binOfDisk(atA[0], name);
        } else if (isRewrite(ch)) {
          recordForgotten = true;
        } else if (ch.from !== null && ch.to !== null) {
          // a workspace's folder Yarn does not write again: the record is from tree A's manifest of the workspace
          const value = bins?.wsBinsAtA?.(ch.from)?.get(name);
          recordAtA = typeof value === `string` && value !== `` ? path.join(abs(ch.folder), npath.fromPortablePath(value as PortablePath)) : null;
        }
      }
      const keepOwn = (why: string, linkedAtB = false) => {
        ruleHit(`ws-own-bin-shadow-left`, `${c}/node_modules/.bin/${name}: ${why}`);
        left.add(name);
        if (linkedAtB)
          held.add(name);
      };
      if (provs.size === 0) {
        if (typeof cur !== `undefined` && inRewritten(cur)) {
          left.add(name);
        } else if (recordForgotten) {
          keepOwn(`record forgotten`);
        } else if (typeof cur !== `undefined` && ownUntracked(name, cur)) {
          ruleHit(`ws-own-bin-left`, `${c || `<root>`}/node_modules/.bin/${name}`);
          untracked.add(name);
        } else {
          if (typeof cur !== `undefined` && keptWsAbs.some(a => cur === a || cur.startsWith(`${a}/`)))
            ruleHit(`ws-folder-not-rewritten`, `${c || `<root>`}/node_modules/.bin/${name}`);
          after.delete(name);
        }
      } else if (provs.size === 1) {
        const target = [...provs.values()][0];
        if (target === recordAtA)
          keepOwn(`same record`, true);
        else
          after.set(name, target);
      } else {
        const pick = choice.winner(c, name, [...provs.keys()].sort());
        if (`why` in pick)
          throw new ApplyGuard(`${c || `<root>`}/node_modules/.bin/${name}: ${pick.why}`, pick.subcase ?? null);
        const target = provs.get(pick.folder)!;
        if (target === recordAtA)
          keepOwn(`same record`, true);
        else
          after.set(name, target);
      }
    }
    for (const name of names)
      strays.delete(name);
    // as links Yarn did not make: left as they are, and not counted as the location's own when the rest go
    for (const name of untracked)
      strays.add(name);
    guardBinFiles(binDir, after);
    return {binDir, before, after, strays, left, held};
  };

  // 2. `.bin` plan per container whose node_modules changes
  const tb = Date.now();
  const containers = new Map<string, Array<FolderChange>>();
  for (const f of folders) {
    const c = hostOf(f.folder);
    let l = containers.get(c);
    if (!l) {
      l = [];
      containers.set(c, l);
    }
    l.push(f);
  }

  /** strays: links Yarn did not make, left as they are; left: links Yarn made, forgot and leaves as they are */
  type BinPlan = {binDir: string, before: Map<string, string>, after: Map<string, string>, strays?: Set<string>, left?: Set<string>, held?: Set<string>};
  const binPlans: Array<BinPlan> = [];
  if (bins !== null) {
    for (const c of bins.forced.keys())
      if (!containers.has(c))
        containers.set(c, []);
  }
  for (const [c, changes] of containers) {
    if (goneContainers.has(c) || skipBins)
      continue;
    // A container at or below a folder that is a link at B: its `.bin` goes with tree A's folder (3.), and a plan here
    // would read and write the linked folder's `.bin` (after.size 0 removes it whole). Yarn removes the `.bin` of a
    // location B lacks after its writes (persistBinSymlinks), so through the link too, but only a location that had
    // links at A, and before it writes any; then it writes back only the links that changed. Nothing there to remove:
    // no plan. Something there: not modelled
    const relink = relinkOf(c);
    if (relink !== null) {
      const binDir = binDirOf(cwd, c);
      if (fs.existsSync(binDir) && fs.readdirSync(binDir).length > 0) {
        const linkedDir = (sources.get(relink.to!) as {dir: string}).dir;
        if (fs.existsSync(path.join(linkedDir, path.relative(abs(relink.folder), binDir))))
          throw new ApplyGuard(`${c}/node_modules/.bin: ${relink.folder} becomes a link to ${path.relative(cwd, linkedDir) || `<root>`}, whose .bin Yarn removes through it and writes back only in part`, `bin-dir-becomes-link`);
      }
      ruleHit(`relinked-folder-not-followed`, relink.folder);
      continue;
    }
    if (bins !== null) {
      binPlans.push(planBins(c, changes, bins));
      continue;
    }
    const binDir = binDirOf(cwd, c);
    const files = new Set<string>();
    const before = binsBefore(c, binDir, files);
    guardShimNames(binDir, files, changes, abs, to => manifests.get(to));
    const after = new Map(before);
    const changedAbs = changes.map(ch => abs(ch.folder));
    const rewrittenAbs = changes.filter(isRewrite).map(ch => abs(ch.folder));
    const removedNames = new Set<string>();
    for (const [name, target] of before) {
      if (changedAbs.some(a => target === a || target.startsWith(`${a}/`))) {
        after.delete(name);
        removedNames.add(name);
      }
    }
    for (const ch of changes) {
      if (ch.to === null)
        continue;
      const m = manifests.get(ch.to)!;
      for (const [name, value] of m.bin) {
        if (value === ``)
          continue;
        if (!sourceHas(ch.to, value))
          continue;
        const target = path.join(abs(ch.folder), npath.fromPortablePath(value as PortablePath));
        const prev = after.get(name);
        if (prev !== undefined && prev !== target)
          throw new ApplyGuard(`two packages in ${c || `<root>`}/node_modules provide the bin ${name}`, `bin-two-providers-changed`);
        after.set(name, target);
        removedNames.delete(name);
      }
    }
    // A bin name freed by a removed package may belong to another package in the same folder
    if (removedNames.size > 0) {
      const nm = path.join(cwd, c, NODE_MODULES);
      const candidates: Array<string> = [];
      for (const e of fs.existsSync(nm) ? fs.readdirSync(nm) : []) {
        if (e.startsWith(`.`))
          continue;
        if (e.startsWith(`@`)) {
          for (const s of fs.readdirSync(path.join(nm, e)))
            candidates.push(path.join(nm, e, s));
        } else {
          candidates.push(path.join(nm, e));
        }
      }
      // the manifests are read first, then taken in order; a missing one is skipped, and only one naming the field
      // is parsed (Manifest.fromText was the cost). Reads go one at a time while the files are in the page cache;
      // once they turn out slow (a cold tree), the rest go side by side
      const kept = candidates.filter(dir => !changedAbs.includes(dir));
      const texts: Array<string | null> = new Array(kept.length).fill(null);
      const readStart = Date.now();
      let next = 0;
      // slow: past 256 reads at over 0.25 ms each (a warm read is a few tens of microseconds)
      for (; next < kept.length && (next < 256 || Date.now() - readStart < next / 4); next++) {
        try {
          texts[next] = fs.readFileSync(path.join(kept[next], `package.json`), `utf8`);
        } catch {}
      }
      const pendingReads = [...kept.keys()].slice(next).values();
      await Promise.all(Array.from({length: Math.min(64, kept.length - next)}, async () => {
        for (const k of pendingReads) {
          try {
            texts[k] = await fs.promises.readFile(path.join(kept[k], `package.json`), `utf8`);
          } catch {}
        }
      }));
      for (let k = 0; k < kept.length; k++) {
        const dir = kept[k];
        const text = texts[k];
        if (text === null || !text.includes(`"bin"`))
          continue;
        let m: Manifest;
        try {
          m = Manifest.fromText(text);
        } catch {
          continue;
        }
        for (const [name, value] of m.bin) {
          if (!removedNames.has(name) || value === ``)
            continue;
          const target = path.join(dir, npath.fromPortablePath(value as PortablePath));
          if (!fs.existsSync(target))
            continue;
          if (after.has(name) && after.get(name) !== target)
            throw new ApplyGuard(`two packages in ${c || `<root>`}/node_modules provide the bin ${name}`, `bin-two-providers-kept`);
          after.set(name, target);
        }
      }
    }
    // as in planBins: a link into a folder Yarn writes again whose name nothing provides at B is left as it is
    const left = new Set<string>();
    for (const name of removedNames) {
      const target = before.get(name)!;
      if (!after.has(name) && rewrittenAbs.some(a => target === a || target.startsWith(`${a}/`))) {
        after.set(name, target);
        left.add(name);
      }
    }
    guardBinFiles(binDir, after);
    binPlans.push({binDir, before, after, left});
  }
  timings.applyPlanMs = Date.now() - tb + (tf - t0);

  // A portal inside the project is workspace-like (buildNodeModulesTree gives it a $wsroot$ node): Yarn links
  // its own bins in <portal folder>/node_modules/.bin, as it does a workspace's. When the portal goes, Yarn
  // leaves them (no location of its tree holds that folder any more)
  const portalBins = new Map<string, Map<string, string>>(); // portal folder -> bin name -> target
  for (const [ident, s] of sources) {
    if (s.kind !== `link` || sourceKindOf(ident) !== `portal` || !(s.dir === cwd || s.dir.startsWith(`${cwd}/`)))
      continue;
    const own = new Map<string, string>();
    for (const [name, value] of manifests.get(ident)!.bin) {
      const target = path.join(s.dir, npath.fromPortablePath(value as PortablePath));
      if (value !== `` && fs.existsSync(target))
        own.set(name, target);
    }
    portalBins.set(s.dir, own);
  }
  // 3. Removals and clearing
  const tr = Date.now();
  const clearExceptNodeModules = (dir: string) => {
    let entries: Array<fs.Dirent>;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) {
        fs.unlinkSync(dir);
        return;
      }
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch (e: any) {
      if (e.code === `ENOENT`)
        return;
      throw e;
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name === NODE_MODULES)
        continue;
      fs.rmSync(path.join(dir, e.name), {recursive: true, force: true});
    }
  };
  let removed = 0;
  // a folder that becomes a symlink goes fully, nested node_modules too (persistNodeModulesWith)
  const isRemoval = (f: FolderChange) => f.to === null || sources.get(f.to)?.kind === `link`;
  for (const f of folders)
    if (isRemoval(f))
      removed++;
  // Side by side on the writers. A folder below one that goes with everything under it is left to that one (in
  // order, clearing it first or finding it gone ends the same); below a folder that is a symlink or a file, the
  // order decides what goes, so then everything goes in order on this thread, as before
  const ordered = (() => {
    const set = new Map(folders.map(f => [f.folder, f] as const));
    for (const f of folders) {
      for (let i = f.folder.lastIndexOf(`/node_modules/`); i > 0; i = f.folder.lastIndexOf(`/node_modules/`, i - 1)) {
        const up = set.get(f.folder.slice(0, i));
        if (!up)
          continue;
        let st: fs.Stats | null = null;
        try {
          st = fs.lstatSync(abs(up.folder));
        } catch {}
        if (st !== null && !st.isDirectory())
          return true;
        // its own node_modules is kept by a clear only when it is a folder
        try {
          if (!fs.lstatSync(path.join(abs(up.folder), NODE_MODULES)).isDirectory())
            return true;
        } catch {}
      }
    }
    return false;
  })();
  if (ordered) {
    for (const f of folders) {
      if (isRemoval(f)) {
        // rmSync does not follow a symlink: a workspace link goes, its folder stays
        fs.rmSync(abs(f.folder), {recursive: true, force: true});
      } else {
        clearExceptNodeModules(abs(f.folder));
      }
    }
  } else {
    const gone = new Set(folders.filter(isRemoval).map(f => f.folder));
    const below = (folder: string) => {
      for (let i = folder.lastIndexOf(`/node_modules/`); i > 0; i = folder.lastIndexOf(`/node_modules/`, i - 1))
        if (gone.has(folder.slice(0, i)))
          return true;
      return false;
    };
    // out of the tree by a rename (the trash's files are removed after the writes, applyDelta): a folder that goes
    // with everything in it, a cleared one without its own node_modules (a file or symlink in its place goes whole).
    // What the trash cannot take is removed on the writers side by side, as before
    const overlay = onOverlay(abs(NODE_MODULES));
    const onWriters: Array<{op: `rm` | `clear`, dir: string}> = [];
    for (const f of folders) {
      if (below(f.folder))
        continue;
      const dir = abs(f.folder);
      if (isRemoval(f)) {
        if (!trash.put(dir))
          onWriters.push({op: `rm`, dir});
        continue;
      }
      if (overlay) {
        onWriters.push({op: `clear`, dir});
        continue;
      }
      let entries: Array<fs.Dirent>;
      try {
        if (!fs.lstatSync(dir).isDirectory()) {
          if (!trash.put(dir))
            onWriters.push({op: `rm`, dir});
          continue;
        }
        entries = fs.readdirSync(dir, {withFileTypes: true});
      } catch (error) {
        if (error.code === `ENOENT`)
          continue;
        throw error;
      }
      for (const e of entries) {
        if (e.isDirectory() && e.name === NODE_MODULES)
          continue;
        const entry = path.join(dir, e.name);
        if (!trash.put(entry)) {
          onWriters.push({op: `rm`, dir: entry});
        }
      }
    }
    timings.applyRemoveOverlay = overlay ? 1 : 0;
    timings.applyRemoveOnWriters = onWriters.length;
    await runAll(onWriters.map(({op, dir}) => () => pool.run(op, {dir})));
  }
  timings.applyRemoveMs = Date.now() - tr;

  // 4. Writes
  const tw = Date.now();
  // an archive's staged files move into its first folder (the archive's own empty node_modules gives way to a
  // nested one the folder kept); a rename across filesystems falls back to a copy
  const moveInto = (from: string, dst: string) => {
    fs.mkdirSync(dst, {recursive: true});
    for (const e of fs.readdirSync(from)) {
      const d = path.join(dst, e);
      if (e === NODE_MODULES && fs.existsSync(d))
        continue;
      try {
        fs.renameSync(path.join(from, e), d);
      } catch (error) {
        if (error.code !== `EXDEV`)
          throw error;
        fs.cpSync(path.join(from, e), d, {recursive: true, verbatimSymlinks: true, preserveTimestamps: false});
      }
    }
  };
  let written = 0;
  let linked = 0;
  let cloned = 0;
  const clones: Array<{src: string, dst: string}> = [];
  let cloner: DirCloner | null = null;
  let cloneFailed: unknown = null;
  try {
    for (const [ident, dsts] of byIdent) {
      const s = sources.get(ident)!;
      if (s.kind !== `slot`)
        continue;
      cloner ??= startDirCloner();
      for (const d of dsts) {
        // as Yarn's tryDirClone: a volume that cannot clone (another volume, HFS+) gets copies, for the rest of the run
        if (cloneFailed === null) {
          try {
            await cloneDirInto(cloner.clone, npath.toPortablePath(s.dir), npath.toPortablePath(abs(d)));
          } catch (error) {
            cloneFailed = error;
            fs.rmSync(abs(d), {recursive: true, force: true});
          }
        }
        if (cloneFailed !== null) {
          fs.mkdirSync(path.dirname(abs(d)), {recursive: true});
          fs.cpSync(s.dir, abs(d), {recursive: true, verbatimSymlinks: true});
        }
        if (fs.existsSync(path.join(s.dir, NODE_MODULES)))
          ownNodeModules.add(path.join(abs(d), NODE_MODULES));
        cloned++;
      }
    }
  } finally {
    cloner?.close();
  }
  for (const [ident, dsts] of byIdent) {
    const s = sources.get(ident)!;
    if (s.kind === `slot`)
      continue;
    if (s.kind === `link`) {
      for (const d of dsts) {
        const dst = abs(d);
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.symlinkSync(path.relative(path.dirname(dst), s.dir), dst);
        linked++;
      }
      continue;
    }
    let from: string;
    let rest = dsts;
    if (s.kind === `copy`) {
      from = s.dir;
    } else {
      from = abs(dsts[0]);
      moveInto(s.staged, from);
      if (s.files.has(NODE_MODULES))
        ownNodeModules.add(path.join(from, NODE_MODULES));
      written++;
      rest = dsts.slice(1);
    }
    // the hardlinked copies go side by side once every package is in place (a copy only reads its source, and
    // leaves out its own node_modules, where other folders are written)
    for (const d of rest) {
      clones.push({src: from, dst: abs(d)});
      linked++;
    }
  }
  await runAll(clones.map(c => () => pool.run(`clone`, c)));
  timings.applyWriteMs = Date.now() - tw;

  // 5. `.bin`
  const tbin = Date.now();
  let binLinks = 0;
  // a folder written at B (a new locator in it): Yarn links its bins again, making their targets 0755
  const writtenFolders = new Set(folders.filter(f => f.to !== null).map(f => abs(f.folder)));
  const inWritten = (target: string) => {
    for (let dir = path.dirname(target); dir.length > cwd.length; dir = path.dirname(dir))
      if (writtenFolders.has(dir))
        return true;
    return false;
  };
  const copyChmods = dirCloneStore !== null && dirCloneHardlinks && cloned > 0 && copiesOf !== null;
  // persistBinSymlinks with nmDirClone and hardlinks-local (NodeModulesLinker getPackageCopies): cloned copies share
  // no inodes, so a target's mode goes to each copy too
  const chmodBinTarget = (target: string) => {
    fs.chmodSync(target, 0o755);
    if (!copyChmods)
      return;
    const rel = relOf(target);
    const parts = rel.split(`/`);
    const nm = parts.lastIndexOf(NODE_MODULES);
    if (nm < 0 || nm === parts.length - 1)
      return;
    const root = parts.slice(0, nm + (parts[nm + 1].startsWith(`@`) ? 3 : 2)).join(`/`);
    for (const copy of copiesOf!(root)) {
      if (copy === root)
        continue;
      const copyTarget = path.join(abs(copy), path.relative(root, rel));
      if (fs.existsSync(copyTarget)) {
        fs.chmodSync(copyTarget, 0o755);
      }
    }
  };
  const binsAfter: Array<BinsAfter> = [];
  for (const {binDir, before, after, strays = new Set(), left = new Set(), held = new Set()} of binPlans) {
    // Yarn's state keeps its own records (links it made, even where another tool's file now stands; not the links it
    // did not make, nor the ones it forgot and leaves): only the names this run decided change in it
    binsAfter.push({
      location: relOf(path.dirname(path.dirname(binDir))),
      links: [...after].filter(([name, target]) => !strays.has(name) && !left.has(name) && (before.get(name) !== target || inWritten(target))),
      removed: [...before.keys()].filter(name => !after.has(name) || strays.has(name) || left.has(name)),
      partial: true,
    });
    for (const [name] of before)
      if (!after.has(name))
        fs.rmSync(path.join(binDir, name), {force: true});
    // Yarn drops a whole `.bin` whose location had links of its own and has none at B (strays and forgotten links go
    // with it); with strays only, it never had it in its state and leaves it
    if (after.size === 0 || (held.size === 0 && after.size === strays.size + left.size && before.size > strays.size)) {
      fs.rmSync(binDir, {recursive: true, force: true});
      continue;
    }
    fs.mkdirSync(binDir, {recursive: true});
    for (const [name, target] of after) {
      // the link itself, not its target: Yarn can leave a link to a bin path the package lacks
      const linkExists = (p: string) => {
        try {
          fs.lstatSync(p);
          return true;
        } catch {
          return false;
        }
      };
      if (strays.has(name) || left.has(name) || (before.get(name) === target && linkExists(path.join(binDir, name)) && !inWritten(target)))
        continue;
      const link = path.join(binDir, name);
      fs.rmSync(link, {force: true});
      fs.symlinkSync(path.relative(binDir, target), link);
      binLinks++;
      let real: string | null = null;
      try {
        real = fs.realpathSync(target);
      } catch {}
      if (real !== null && (real === cwd || real.startsWith(`${cwd}/`)))
        chmodBinTarget(target);
    }
  }
  for (const [dir, own] of portalBins) {
    const binDir = path.join(dir, NODE_MODULES, `.bin`);
    // a bin it no longer has stays linked (Yarn leaves a workspace-like location's old own links)
    if (own.size > 0)
      fs.mkdirSync(binDir, {recursive: true});
    binsAfter.push({location: relOf(dir), links: [...own], partial: false});
    for (const [name, target] of own) {
      const link = path.join(binDir, name);
      fs.rmSync(link, {force: true});
      fs.symlinkSync(path.relative(binDir, target), link);
      chmodBinTarget(target);
      binLinks++;
    }
  }
  timings.applyBinMs = Date.now() - tbin;

  // 6. node_modules and @scope directories left without packages
  const te = Date.now();
  for (const f of folders) {
    if (f.to !== null)
      continue;
    // below a folder that is a link at B: tree A's folder went whole (3.), as Yarn's removeOutdatedDirs takes it before
    // its writes; the path now leads into the linked folder, whose node_modules Yarn leaves
    const relink = relinkOf(f.folder);
    if (relink !== null) {
      ruleHit(`relinked-folder-not-followed`, relink.folder);
      continue;
    }
    let dir = path.dirname(abs(f.folder));
    while (dir.length > cwd.length) {
      const base = path.basename(dir);
      if (base !== NODE_MODULES && !base.startsWith(`@`))
        break;
      // the node_modules folder of an archive written here: Yarn removed the old one before the write, which made
      // it again
      if (ownNodeModules.has(dir))
        break;
      let entries: Array<string>;
      try {
        entries = fs.readdirSync(dir);
      } catch {
        break;
      }
      const packages = entries.filter(e => e !== `.bin`);
      if (base === NODE_MODULES && dir === path.join(cwd, NODE_MODULES))
        break;
      if (packages.length > 0)
        break;
      // A workspace's own bins live in its node_modules/.bin, so a node_modules left with
      // bins stays (Yarn keeps it) even without packages
      if (base === NODE_MODULES && entries.includes(`.bin`) && fs.readdirSync(path.join(dir, `.bin`)).length > 0)
        break;
      fs.rmSync(dir, {recursive: true, force: true});
      dir = path.dirname(dir);
    }
  }
  timings.applyCleanupMs = Date.now() - te;
  timings.applyMs = Date.now() - t0;
  lastBins = binsAfter;
  return {written, linked, removed, fetched, binLinks, ...(dirCloneStore !== null ? {cloned} : {})};
}

