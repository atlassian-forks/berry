// `yarn run <name>`, `yarn <name>` and `yarn workspace <workspace> <name>` without loading the project (AFM).
// `yarn bin` and `yarn exec` (so `yarn node`) too, from the files the install wrote: see "Installed binaries" below.
//
// The normal path loads the whole project and restores the install state before it runs anything (about 3.5 s in
// AFM). With the `enableAfmScriptsFastPath` setting (plugin-essentials, off by default) these commands never load
// it, and run what Yarn runs:
//
//   - lookup (Yarn's order): the nearest package.json's script (-T: the root's), else a binary of its dependencies,
//     else a colon script that exactly one workspace of yarn.lock defines;
//   - binaries: the package's own bins and those of its dependencies and devDependencies, as Yarn picks them (each
//     found where Node finds it from the package, a later `name@` winning a name, AFM's `root:` ranges followed);
//   - environment: Yarn's `makeScriptEnv` (INIT_CWD, PROJECT_CWD, npm_*, the `node` / `yarn` / `run` wrappers and
//     the package's binaries on PATH), and plugins' `setupScriptEnvironment` and `wrapScriptExecution` hooks with a
//     minimal project (a hook that reads more of it is an error);
//   - node binaries run with Yarn's node (and --inspect / --require) in the cwd; errors are Yarn's;
//   - `yarn workspace <name> <command>` runs any Yarn command in the folder yarn.lock gives;
//   - scripts run with Yarn's shell (`@yarnpkg/shell`), in the package's real folder.
//
// A call Yarn refuses because the package.json isn't a workspace of yarn.lock, or the project isn't installed, runs
// the script Yarn would have picked.
//
// As with any setting, `YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0` (or 1) overrides it for one call.

import {Filename, NativePath, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import {parseSyml}                                             from '@yarnpkg/parsers';
import {execute}                                               from '@yarnpkg/shell';
import {UsageError}                                            from 'clipanion';
import fs                                                      from 'fs';
import path                                                    from 'path';
import {Readable, Writable}                                    from 'stream';

import type {Configuration}                                    from './Configuration';
import {Manifest}                                              from './Manifest';
import {Project}                                               from './Project';
import type {Resolver, ResolveOptions}                         from './Resolver';
import {ThrowReport}                                           from './ThrowReport';
import * as execUtils                                          from './execUtils';
import * as hashUtils                                          from './hashUtils';
import {CompactOption, deriveResolution, parseCompactMetadata} from './lockfileShape';
import * as miscUtils                                          from './miscUtils';
import * as scriptUtils                                        from './scriptUtils';
import * as semverUtils                                        from './semverUtils';
import * as structUtils                                        from './structUtils';
import type {Descriptor, Locator, LocatorHash, Package}        from './types';
import {LinkType}                                              from './types';

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, `utf8`));
  } catch {
    return null;
  }
};

// --- Workspaces from yarn.lock ---------------------------------------------------------------------------

export type LockedWorkspace = {
  /** the workspace's name as yarn.lock records it (`@scope/name`) */
  name: string;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  cwd: NativePath;
};

export type LockedWorkspaces = {
  projectCwd: NativePath;
  byCwd: Map<NativePath, LockedWorkspace>;
  byName: Map<string, LockedWorkspace>;
};

const lockfileCache = new Map<NativePath, LockedWorkspaces | null>();

/**
 * The workspaces of the last install: every `resolution: "<name>@workspace:<path>"` line of yarn.lock, and every
 * `<name>@workspace:<path>` descriptor of an entry key, which is all a `compactLockfile: [workspaceResolutions]`
 * entry keeps (the resolution readers derive from it, see `lockfileShape.deriveResolution`)
 */
export function readLockedWorkspaces(projectCwd: NativePath): LockedWorkspaces | null {
  const cached = lockfileCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let lock: string | null = null;
  try {
    lock = fs.readFileSync(path.join(projectCwd, Filename.lockfile), `utf8`);
  } catch {}

  let result: LockedWorkspaces | null = null;
  if (lock !== null) {
    const locked: LockedWorkspaces = {projectCwd, byCwd: new Map(), byName: new Map()};
    const add = (name: string, rel: string) => {
      const relativeCwd = (rel === `.` ? PortablePath.dot : rel) as PortablePath;
      const cwd = relativeCwd === PortablePath.dot ? projectCwd : path.join(projectCwd, npath.fromPortablePath(relativeCwd));
      const workspace = {name, relativeCwd, cwd};
      locked.byCwd.set(cwd, workspace);
      locked.byName.set(name, workspace);
    };

    const keyRe = /^"?([^ #\n][^\n]*@workspace:[^\n]*?)"?:$/gm;
    const descriptorRe = /^((?:@[^@/\s]+\/)?[^@\s]+)@workspace:(.+)$/;
    for (let m = keyRe.exec(lock); m !== null; m = keyRe.exec(lock)) {
      for (const descriptor of m[1].split(`, `)) {
        const dm = descriptorRe.exec(descriptor);
        // `workspace:^`, `workspace:*`, `workspace:^1.2.3`, ... are ranges, not folders (as in `lockfileShape`)
        if (dm !== null && dm[2] !== `^` && dm[2] !== `~` && semverUtils.validRange(dm[2]) === null) {
          add(dm[1], dm[2]);
        }
      }
    }

    const resolutionRe = /^ {2}resolution: "?((?:@[^@/"\s]+\/)?[^@"\s]+)@workspace:([^"\n]+?)"?$/gm;
    for (let m = resolutionRe.exec(lock); m !== null; m = resolutionRe.exec(lock))
      add(m[1], m[2]);

    result = locked;
  }

  lockfileCache.set(projectCwd, result);
  return result;
}

// --- Packages ---------------------------------------------------------------------------------------------

export type FastPackage = {
  cwd: NativePath;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  manifestPath: NativePath;
  raw: {[key: string]: any};
  scripts: Map<string, string>;
  /** `<name>@workspace:<relativeCwd>`, named as Workspace names it (anonymous packages included) */
  locator: Locator;
};

/** `Project.find`'s package folder: the nearest folder with a package.json, from the starting folder up to the project */
export function findPackageCwd(startingCwd: NativePath, projectCwd: NativePath): NativePath {
  let current = path.resolve(startingCwd);
  for (;;) {
    if (fs.existsSync(path.join(current, Filename.manifest)))
      return current;
    if (current === projectCwd || path.dirname(current) === current)
      return projectCwd;
    current = path.dirname(current);
  }
}

/** The package.json in `cwd`, with its scripts as Manifest reads them (string values only) */
export function loadPackage(cwd: NativePath, projectCwd: NativePath): FastPackage | null {
  const manifestPath = path.join(cwd, Filename.manifest);
  const raw = readJson(manifestPath);
  if (raw === null || typeof raw !== `object` || Array.isArray(raw))
    return null;

  const relativeCwd = (npath.toPortablePath(path.relative(projectCwd, cwd)) || PortablePath.dot) as PortablePath;

  let ident = null;
  if (typeof raw.name === `string`) {
    try {
      ident = structUtils.parseIdent(raw.name);
    } catch {}
  }

  // as Workspace names a workspace without a name
  if (ident === null) {
    const candidate = cwd === projectCwd ? `root-workspace` : (path.basename(cwd) || `unnamed-workspace`);
    ident = structUtils.makeIdent(null, `${candidate}-${hashUtils.makeHash<string>(relativeCwd).substring(0, 6)}`);
  }

  const scripts = new Map<string, string>();
  if (raw.scripts && typeof raw.scripts === `object`)
    for (const [key, value] of Object.entries(raw.scripts))
      if (typeof value === `string`)
        scripts.set(key, value);

  return {cwd, relativeCwd, manifestPath, raw, scripts, locator: structUtils.makeLocator(ident, `workspace:${relativeCwd}`)};
}

// --- Binaries ---------------------------------------------------------------------------------------------

/** A package.json's `bin` field, as Manifest reads it */
function binEntries(raw: {[key: string]: any}): Array<[string, string]> {
  if (typeof raw.bin === `string`) {
    if (raw.bin.trim() === `` || typeof raw.name !== `string`)
      return [];
    try {
      return [[structUtils.parseIdent(raw.name).name, raw.bin]];
    } catch {
      return [];
    }
  }

  const entries: Array<[string, string]> = [];
  if (typeof raw.bin === `object` && raw.bin !== null) {
    for (const [key, value] of Object.entries(raw.bin)) {
      if (typeof value !== `string` || value.trim() === ``)
        continue;
      try {
        entries.push([structUtils.parseIdent(key).name, value]);
      } catch {}
    }
  }
  return entries;
}

const aliasTarget = (range: unknown) => typeof range === `string` ? range.match(/^npm:((?:@[^/@]+\/)?[^@/]+)@/)?.[1] ?? null : null;

const manifestCache = new Map<string, any>();
const readManifest = (p: string) => {
  if (!manifestCache.has(p))
    manifestCache.set(p, readJson(p));
  return manifestCache.get(p);
};

/**
 * The packages a dependency may install: itself, the target of an `npm:<name>@<range>` alias, the range AFM's
 * root-protocol plugin gives a `root:` range (the product folder's resolutions, dependencies, devDependencies, then
 * the AFM root's), or a root resolution for its name (which applies to every range).
 */
function expectedPackageNames(name: string, range: unknown, pkg: FastPackage, projectCwd: NativePath) {
  const names = new Set([name]);
  const add = (candidate: unknown) => {
    const target = aliasTarget(candidate);
    if (target !== null) {
      names.add(target);
    }
  };

  const pick = (raw: any) => raw?.resolutions?.[name] ?? raw?.dependencies?.[name] ?? raw?.devDependencies?.[name];
  const rootRaw = readManifest(path.join(projectCwd, Filename.manifest));

  add(range);
  add(rootRaw?.resolutions?.[name]);
  if (typeof range === `string` && range.startsWith(`root:`)) {
    const product = rootRaw?.name === `atlassian-frontend-monorepo`
      ? readManifest(path.join(projectCwd, pkg.relativeCwd.split(`/`)[0], Filename.manifest))
      : null;
    add(pick(product) ?? pick(rootRaw));
  }

  return names;
}

const yarnBinariesCache = new Map<NativePath, scriptUtils.PackageAccessibleBinaries>();

/**
 * getPackageAccessibleBinaries without the project: the package's own bins, then those of each dependency and
 * devDependency (sorted by `name@`, as in the install state; a later one wins a name), each found where Node finds it
 * from the package. A folder whose package.json names another package is skipped (leftovers Yarn doesn't know about).
 */
export function yarnBinaries(pkg: FastPackage, projectCwd: NativePath): scriptUtils.PackageAccessibleBinaries {
  const cached = yarnBinariesCache.get(pkg.cwd);
  if (cached)
    return cached;

  const binaries: scriptUtils.PackageAccessibleBinaries = new Map();
  const addBins = (raw: any, location: NativePath) => {
    for (const [name, target] of binEntries(raw)) {
      const binaryPath = path.resolve(location, target);
      binaries.set(name, [pkg.locator, binaryPath, scriptUtils.isNodeScript(npath.toPortablePath(binaryPath))]);
    }
  };

  addBins(pkg.raw, pkg.cwd);

  const ranges = new Map<string, unknown>([...Object.entries(pkg.raw.dependencies ?? {}), ...Object.entries(pkg.raw.devDependencies ?? {})]);
  for (const name of [...ranges.keys()].sort((a, b) => `${a}@` < `${b}@` ? -1 : `${a}@` > `${b}@` ? 1 : 0)) {
    const expected = expectedPackageNames(name, ranges.get(name), pkg, projectCwd);
    for (let dir = pkg.cwd; ; dir = path.dirname(dir)) {
      const folder = path.join(dir, `node_modules`, name);
      const raw = readJson(path.join(folder, Filename.manifest));
      if (raw !== null && typeof raw.name === `string` && expected.has(raw.name)) {
        if (raw.bin) {
          // workspaces are linked into node_modules; Yarn locates them at their own folder
          let location = folder;
          try {
            if (fs.lstatSync(folder).isSymbolicLink()) {
              location = fs.realpathSync(folder);
            }
          } catch {}
          addBins(raw, location);
        }
        break;
      }
      if (dir === projectCwd || path.dirname(dir) === dir) {
        break;
      }
    }
  }

  yarnBinariesCache.set(pkg.cwd, binaries);
  return binaries;
}

export type FastBinary = {binaryPath: NativePath, isNodeScript: boolean};

/** `yarn <bin>`: the package's binary as Yarn picks it */
export function findBinary(name: string, pkg: FastPackage, projectCwd: NativePath): FastBinary | null {
  const binary = yarnBinaries(pkg, projectCwd).get(name);
  return binary ? {binaryPath: binary[1], isNodeScript: binary[2]} : null;
}

// --- Colon scripts ----------------------------------------------------------------------------------------

const colonIndexCache = new Map<NativePath, Map<string, Array<FastPackage>>>();

/** The workspaces of yarn.lock (as their package.json now reads) that define `name` */
export function colonScriptWorkspaces(projectCwd: NativePath, name: string): Array<FastPackage> {
  let index = colonIndexCache.get(projectCwd);
  if (!index) {
    index = new Map();
    for (const locked of readLockedWorkspaces(projectCwd)?.byCwd.values() ?? []) {
      const pkg = loadPackage(locked.cwd, projectCwd);
      for (const scriptName of pkg?.scripts.keys() ?? []) {
        if (scriptName.includes(`:`)) {
          const list = index.get(scriptName) ?? [];
          list.push(pkg!);
          index.set(scriptName, list);
        }
      }
    }
    colonIndexCache.set(projectCwd, index);
  }

  return index.get(name) ?? [];
}

// --- What to run ------------------------------------------------------------------------------------------

export type FastPlan =
  | {kind: `script`, pkg: FastPackage, scriptName: string, script: string}
  | ({kind: `bin`, pkg: FastPackage, binName: string} & FastBinary)
  | {kind: `missing`, pkg: FastPackage};

export type PlanOptions = {
  projectCwd: NativePath;
  startingCwd: NativePath;
  name: string;
  /** -T: the top-level workspace only */
  topLevel?: boolean;
  /** -B: binaries only */
  binariesOnly?: boolean;
};

/** What `yarn run <name>` runs, in RunCommand's order: the package's script, its binary, a colon script defined once */
export function planRun({projectCwd, startingCwd, name, topLevel = false, binariesOnly = false}: PlanOptions): FastPlan {
  const packageCwd = topLevel ? projectCwd : findPackageCwd(startingCwd, projectCwd);
  const pkg = loadPackage(packageCwd, projectCwd);
  if (pkg === null)
    throw new UsageError(`Couldn't read ${path.join(packageCwd, Filename.manifest)}`);

  if (!binariesOnly) {
    const script = pkg.scripts.get(name);
    if (typeof script !== `undefined`) {
      return {kind: `script`, pkg, scriptName: name, script};
    }
  }

  const binary = findBinary(name, pkg, projectCwd);
  if (binary)
    return {kind: `bin`, pkg, binName: name, ...binary};

  if (!topLevel && !binariesOnly && name.includes(`:`)) {
    const candidates = colonScriptWorkspaces(projectCwd, name);
    if (candidates.length === 1) {
      return {kind: `script`, pkg: candidates[0], scriptName: name, script: candidates[0].scripts.get(name)!};
    }
  }

  return {kind: `missing`, pkg};
}

/** The folder `yarn workspace <name>` runs in (yarn.lock, then the locked workspaces' package.json), or every name */
export function findWorkspace({projectCwd, name}: {projectCwd: NativePath, name: string}): {cwd: NativePath} | {cwd: null, names: Array<string>} {
  const locked = readLockedWorkspaces(projectCwd);
  const hit = locked?.byName.get(name);
  if (hit && readJson(path.join(hit.cwd, Filename.manifest))?.name === name)
    return {cwd: hit.cwd};

  // renamed since the last install: the package.json names it
  const names = new Set<string>();
  for (const workspace of locked?.byCwd.values() ?? []) {
    const current = readJson(path.join(workspace.cwd, Filename.manifest))?.name;
    if (current === name)
      return {cwd: workspace.cwd};
    if (typeof current === `string`) {
      names.add(current);
    }
  }

  return {cwd: null, names: [...names].sort()};
}

// --- The minimal project the hooks see --------------------------------------------------------------------

/** Thrown when a plugin hook reads a part of the project the fast path does not hold */
export class FastPathStubAccess extends UsageError {
  constructor(public property: string) {
    super(`A Yarn plugin read ${property}, which enableAfmScriptsFastPath does not provide; set YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0 for this call, or add it to the fast path's project`);
  }
}

const guard = <T extends object>(what: string, target: T): T => new Proxy(target, {
  get(object, property, receiver) {
    if (typeof property === `symbol` || property === `then` || property === `toJSON` || property in object)
      return Reflect.get(object, property, receiver);
    throw new FastPathStubAccess(`${what}.${property}`);
  },
});

function makeProjectStub(configuration: Configuration, projectCwd: NativePath, pkg: FastPackage): Project {
  const workspaceStub = (target: FastPackage) => guard(`workspace`, {
    project: null as any,
    cwd: npath.toPortablePath(target.cwd),
    relativeCwd: target.relativeCwd,
    anchoredLocator: target.locator,
    locator: target.locator,
    manifest: guard(`manifest`, {
      raw: target.raw,
      name: target.locator,
      version: typeof target.raw.version === `string` ? target.raw.version : null,
      scripts: target.scripts,
    }),
  });

  const targets = [pkg];
  const rootPkg = pkg.cwd === projectCwd ? null : loadPackage(projectCwd, projectCwd);
  if (rootPkg !== null)
    targets.push(rootPkg);

  const workspaces = targets.map(target => ({target, stub: workspaceStub(target)}));
  const root = workspaces.find(({target}) => target.cwd === projectCwd)?.stub ?? null;

  const byCwd = (cwd: PortablePath) => workspaces.find(({target}) => npath.toPortablePath(target.cwd) === cwd)?.stub;
  const byLocator = (locator: Locator) => workspaces.find(({target}) => target.locator.locatorHash === locator.locatorHash)?.stub;

  const project: any = {
    cwd: npath.toPortablePath(projectCwd),
    configuration,
    topLevelWorkspace: root ?? guard(`topLevelWorkspace`, {}),
    tryWorkspaceByLocator: (locator: Locator) => {
      const stub = byLocator(locator);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByLocator(${structUtils.stringifyLocator(locator)})`);
      return stub;
    },
    tryWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByCwd(${cwd})`);
      return stub;
    },
    getWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.getWorkspaceByCwd(${cwd})`);
      return stub;
    },
    tryWorkspaceByIdent: () => {
      throw new FastPathStubAccess(`project.tryWorkspaceByIdent`);
    },
  };

  const guarded = guard(`project`, project);
  for (const {stub} of workspaces)
    (stub as any).project = guarded;

  return guarded;
}

// --- Running ----------------------------------------------------------------------------------------------

export type ExecuteFastOptions = {
  configuration: Configuration;
  projectCwd: NativePath;
  /** the command's cwd (binaries run there, as `yarn <bin>` does) */
  cwd: NativePath;
  args: Array<string>;
  /** --inspect, --inspect-brk, --require: for node binaries, as RunCommand passes them */
  nodeArgs?: Array<string>;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
};

export async function executeFastPlan(plan: Exclude<FastPlan, {kind: `missing`}>, {configuration, projectCwd, cwd, args, nodeArgs = [], stdin, stdout, stderr}: ExecuteFastOptions): Promise<number> {
  return await xfs.mktempPromise(async binFolder => {
    const {pkg} = plan;
    const project = makeProjectStub(configuration, projectCwd, pkg);

    if (plan.kind === `bin`) {
      const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder});
      await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

      const result = plan.isNodeScript
        ? await execUtils.pipevp(process.execPath, [...nodeArgs, plan.binaryPath, ...args], {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr})
        : await execUtils.pipevp(plan.binaryPath, args, {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr});

      return result.code;
    }

    const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder, lifecycleScript: plan.scriptName});
    await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

    // as Yarn: the package's real folder
    const scriptCwd = ppath.dirname(await xfs.realpathPromise(npath.toPortablePath(pkg.manifestPath)));
    const {script, scriptName} = plan;

    const realExecutor = async () => {
      return await execute(script, args, {cwd: scriptCwd, env, stdin, stdout, stderr});
    };

    const executor = await configuration.reduceHook(hooks => {
      return hooks.wrapScriptExecution;
    }, realExecutor, project, pkg.locator, scriptName, {
      script, args, cwd: scriptCwd, env, stdin, stdout, stderr,
    });

    return await executor();
  });
}

// --- Installed binaries: `yarn bin`, `yarn exec` -----------------------------------------------------------
//
// The normal path restores the install state and asks getPackageAccessibleBinaries. While yarn.lock is what the last
// install wrote, the install state holds what yarn.lock and node_modules/.yarn-state.yml hold, so this reads those:
//   - the workspace's dependencies and bins: its yarn.lock entry, prepared as Project.preparePackage prepares it
//     (packageExtensions, reduceDependency hooks, bindDescriptor), each resolved through the entry keys;
//   - each dependency's instance: the .yarn-state.yml entry of the virtual peer resolution gave the workspace (see
//     makeInstanceResolver), and the package.json there must be the yarn.lock resolution's;
//   - its location: the node-modules linker's pick among that entry's locations; a workspace's: its folder.
// Only workspaces the last install installed in full qualify (installedInFull). Whenever any of that doesn't hold
// (not installed, another linker, a plugin reading more of the project, ...) these return null before anything is
// printed or run, and the command takes the normal path.

/** NodeModulesLinker's STATE_FILE_VERSION: a newer .yarn-state.yml is one Yarn ignores */
const NM_STATE_FILE_VERSION = 1;

type LockIndex = {
  text: string;
  compact: ReadonlySet<CompactOption>;
  /** descriptor -> offset of its entry */
  byDescriptor: Map<string, number>;
  /** ident -> offsets of its entries (filled on first use) */
  byIdent: Map<string, Set<number>> | null;
  entries: Map<number, Package | null>;
};

const lockIndexCache = new Map<NativePath, LockIndex | null>();

/** yarn.lock's entries by descriptor, read as Project.setupResolutions reads them (lazily) */
function readLockIndex(projectCwd: NativePath): LockIndex | null {
  const cached = lockIndexCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let index: LockIndex | null = null;
  try {
    const text = fs.readFileSync(path.join(projectCwd, Filename.lockfile), `utf8`);
    const metadataAt = text.search(/^__metadata:$/m);
    const metadata = metadataAt === -1 ? null : parseSyml(text.slice(metadataAt, text.indexOf(`\n\n`, metadataAt) + 1)).__metadata;

    // Yarn pre-v4 lockfiles need descriptors normalized first (setupResolutions)
    if (metadata && Number(metadata.version) > 6) {
      index = {text, compact: parseCompactMetadata(metadata.compactLockfile), byDescriptor: new Map(), byIdent: null, entries: new Map()};
      for (let pos = 0; pos < text.length;) {
        let end = text.indexOf(`\n\n`, pos);
        if (end === -1)
          end = text.length;

        const lineEnd = text.indexOf(`\n`, pos);
        const keyLine = text.slice(pos, lineEnd === -1 || lineEnd > end ? end : lineEnd);

        // keys over 1024 characters are written `? "<key>"` with the `:` on the next line (stringifySyml)
        let key: string | null = null;
        if (keyLine.startsWith(`? "`))
          key = JSON.parse(keyLine.slice(2));
        else if (keyLine.endsWith(`:`) && !keyLine.startsWith(`#`) && !keyLine.startsWith(` `) && keyLine !== `__metadata:`)
          key = keyLine.startsWith(`"`) ? JSON.parse(keyLine.slice(0, -1)) : keyLine.slice(0, -1);

        if (key !== null) {
          for (const descriptor of key.split(/ *, */)) {
            index.byDescriptor.set(descriptor, pos);
          }
        }

        pos = end + 2;
      }
    }
  } catch {
    index = null;
  }

  lockIndexCache.set(projectCwd, index);
  return index;
}

/** The package of the entry `descriptor` keys, as Project.setupResolutions builds it */
function lockPackage(index: LockIndex, descriptor: string): Package | null {
  const offset = index.byDescriptor.get(descriptor);
  return typeof offset === `undefined` ? null : lockPackageAt(index, offset);
}

/** The packages of the entries a descriptor of `ident` keys */
function lockPackagesOf(index: LockIndex, ident: string): Array<Package | null> {
  if (index.byIdent === null) {
    index.byIdent = new Map();
    for (const [descriptor, offset] of index.byDescriptor) {
      miscUtils.getSetWithDefault(index.byIdent, structUtils.stringifyIdent(structUtils.parseDescriptor(descriptor))).add(offset);
    }
  }

  return [...index.byIdent.get(ident) ?? []].map(offset => lockPackageAt(index, offset));
}

function lockPackageAt(index: LockIndex, offset: number): Package | null {
  if (!index.entries.has(offset)) {
    let end = index.text.indexOf(`\n\n`, offset);
    if (end === -1)
      end = index.text.length;

    const parsed = parseSyml(index.text.slice(offset, end + 1));
    const [key] = Object.keys(parsed);
    const data = parsed[key];

    const keyDescriptors = key.split(/ *, */).map(entry => structUtils.parseDescriptor(entry));
    const resolution = data.resolution ?? deriveResolution(keyDescriptors, data.version ?? null, index.compact);

    let pkg: Package | null = null;
    if (resolution !== null && typeof data.linkType === `string`) {
      const manifest = new Manifest();
      manifest.load(data, {yamlCompatibilityMode: true});

      pkg = {
        ...structUtils.parseLocator(resolution, true),
        version: manifest.version,
        languageName: manifest.languageName ?? `unknown`,
        linkType: data.linkType.toUpperCase() as LinkType,
        conditions: data.conditions ?? null,
        dependencies: manifest.dependencies,
        peerDependencies: manifest.peerDependencies,
        dependenciesMeta: manifest.dependenciesMeta,
        peerDependenciesMeta: manifest.peerDependenciesMeta,
        bin: manifest.bin,
      };
    }

    index.entries.set(offset, pkg);
  }

  return index.entries.get(offset)!;
}

type NmState = {
  /** locator (and each alias) -> its locations */
  locations: Map<string, Array<PortablePath>>;
  /** devirtualized locator -> the locators (and aliases) of its instances (filled on first use) */
  instances: Map<string, Array<string>> | null;
};

const nmStateCache = new Map<PortablePath, NmState | null>();

/** node_modules/.yarn-state.yml, read as NodeModulesLinker's findInstallState reads it ({unrollAliases: true}) */
function readNmState(projectCwd: PortablePath): NmState | null {
  const cached = nmStateCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let state: NmState | null = null;
  try {
    const parsed = parseSyml(xfs.readFileSync(ppath.join(projectCwd, `node_modules/.yarn-state.yml` as PortablePath), `utf8`));
    if (parsed.__metadata.version <= NM_STATE_FILE_VERSION) {
      delete parsed.__metadata;

      state = {locations: new Map(), instances: null};
      for (const [locatorStr, record] of Object.entries<any>(parsed)) {
        const locations = record.locations.map((location: PortablePath) => ppath.join(projectCwd, location));
        state.locations.set(locatorStr, locations);

        if (record.aliases) {
          const {scope, name} = structUtils.parseLocator(locatorStr);
          for (const reference of record.aliases) {
            state.locations.set(structUtils.stringifyLocator(structUtils.makeLocator(structUtils.makeIdent(scope, name), reference)), locations);
          }
        }
      }
    }
  } catch {
    state = null;
  }

  nmStateCache.set(projectCwd, state);
  return state;
}

const VIRTUAL_REFERENCE = /^virtual:[^#]*#/;

const devirtualize = (locatorStr: string) => {
  const locator = structUtils.parseLocator(locatorStr, true);
  return structUtils.stringifyLocator(structUtils.isVirtualLocator(locator) ? structUtils.devirtualizeLocator(locator) : locator);
};

function instancesOf(state: NmState, resolution: string) {
  if (state.instances === null) {
    state.instances = new Map();
    for (const locatorStr of state.locations.keys()) {
      miscUtils.getArrayWithDefault(state.instances, devirtualize(locatorStr)).push(locatorStr);
    }
  }

  return state.instances.get(resolution) ?? [];
}

/** NodeModulesLinker.findPackageLocation: the shallowest location inside <startingCwd>/node_modules, else the shallowest */
function pickLocation(locations: Array<PortablePath>, startingCwd: PortablePath) {
  const sorted = [...locations].sort((a, b) => a.split(ppath.sep).length - b.split(ppath.sep).length);
  const startingCwdModules = ppath.join(startingCwd, `node_modules` as Filename);
  return sorted.find(location => ppath.contains(startingCwdModules, location)) || sorted[0];
}

/** Thrown when yarn.lock, .yarn-state.yml or the tree don't let the fast path vouch for Yarn's answer */
class NotInstalledAsLocked extends Error {}

const reject = (reason: string): never => {
  throw new NotInstalledAsLocked(reason);
};

/** Whether a package.json is `resolved`'s (a registry's version can leave out the build metadata it has) */
function holds(manifest: any, resolved: Package) {
  const withoutBuild = (version: unknown) => typeof version === `string` ? version.replace(/\+.*/, ``) : null;
  return manifest?.name === structUtils.stringifyIdent(resolved) && withoutBuild(manifest.version) !== null && withoutBuild(manifest.version) === withoutBuild(resolved.version);
}

/** Whether Node finds `resolved` (by its manifest) as `name` from `cwd` */
function nodeResolvesTo(cwd: PortablePath, projectCwd: PortablePath, name: string, resolved: Package) {
  for (let dir = cwd; ; dir = ppath.dirname(dir)) {
    const manifest = readJson(npath.fromPortablePath(ppath.join(dir, `node_modules` as Filename, name as Filename, Filename.manifest)));
    if (manifest !== null)
      return holds(manifest, resolved);

    if (dir === projectCwd || ppath.dirname(dir) === dir) {
      return false;
    }
  }
}

// Which workspaces the last install installed in full. `workspaces focus-recursive <product>` (AFM's focused installs)
// strips the devDependencies or all dependencies of the workspaces outside the products, and only the install state
// records what it did; what the tree shows is that the products it installed are linked. A workspace counts when it
// is the root, or a product (a folder of the root's `workspaces`) installed as itself, or one of the product's
// workspaces as its `workspaces` patterns give them. Anything else (other partial installs, `--production`, which AFM
// doesn't use) isn't modelled.

const LITERAL_PATTERN = /^[a-zA-Z0-9_@./-]+$/;
const PLAIN_SEGMENT = /^[a-zA-Z0-9_@.-]+$/;
const IGNORED_SEGMENTS = new Set([`node_modules`, `.git`, `.yarn`]);

const workspacePatternsCache = new Map<NativePath, Array<string> | null>();

/** A manifest's `workspaces` patterns; null when one could exclude folders (negated) */
function workspacePatternsAt(folder: NativePath): Array<string> | null {
  return miscUtils.getFactoryWithDefault(workspacePatternsCache, folder, () => readWorkspacePatterns(folder));
}

function readWorkspacePatterns(folder: NativePath): Array<string> | null {
  const raw = readJson(path.join(folder, Filename.manifest));
  const list = Array.isArray(raw?.workspaces) ? raw.workspaces : Array.isArray(raw?.workspaces?.packages) ? raw.workspaces.packages : [];
  const patterns = list.filter((pattern: unknown) => typeof pattern === `string`);
  return patterns.some((pattern: string) => pattern.startsWith(`!`)) ? null : patterns;
}

/** Whether Workspace#workspacesCwds of a workspace with these patterns has the folder at `relativePath` */
function matchesWorkspacePattern(patterns: Array<string>, relativePath: string) {
  const segments = relativePath.split(`/`);
  if (segments.some(segment => IGNORED_SEGMENTS.has(segment)))
    return false;

  return patterns.some(pattern => {
    const normalized = path.posix.normalize(pattern).replace(/\/+$/, ``);
    if (!normalized.includes(`*`))
      return LITERAL_PATTERN.test(normalized) && normalized === relativePath;

    // fast-glob with plain, `*` and `**` segments only (no dot folders)
    const globSegments = normalized.split(`/`);
    if (!globSegments.every(glob => glob === `*` || glob === `**` || PLAIN_SEGMENT.test(glob)))
      return false;

    return matchSegments(globSegments, 0, segments, 0);
  });
}

function matchSegments(globs: Array<string>, i: number, segments: Array<string>, j: number): boolean {
  if (i === globs.length)
    return j === segments.length;

  if (globs[i] === `**`)
    return matchSegments(globs, i + 1, segments, j) || (j < segments.length && !segments[j].startsWith(`.`) && matchSegments(globs, i, segments, j + 1));

  if (j === segments.length)
    return false;

  const matches = globs[i] === `*` ? !segments[j].startsWith(`.`) : globs[i] === segments[j];
  return matches && matchSegments(globs, i + 1, segments, j + 1);
}

type FullInstalls = {
  /** the products' folders (relative), each with whether the install installed it as itself */
  products: Map<string, boolean>;
  /** relative path -> whether it is installed in full */
  workspaces: Map<string, boolean>;
};

const fullInstallsCache = new Map<NativePath, FullInstalls | null>();

function readFullInstalls(projectCwd: NativePath, locked: LockedWorkspaces, state: NmState, lock: LockIndex): FullInstalls | null {
  const cached = fullInstallsCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let result: FullInstalls | null = null;
  const rootPatterns = workspacePatternsAt(projectCwd);
  if (rootPatterns !== null && rootPatterns.every(pattern => !pattern.includes(`*`) && LITERAL_PATTERN.test(pattern))) {
    const productPaths = rootPatterns.map(pattern => path.posix.normalize(pattern).replace(/\/+$/, ``)).filter(relativePath => !relativePath.startsWith(`..`));

    // a product the patterns of another product reach from outside its folder may be linked without being installed
    // itself (focusRecursive's `runtime` children)
    const reached = new Set<string>();
    let reachesAny = false;
    for (const product of productPaths) {
      for (const pattern of workspacePatternsAt(path.join(projectCwd, product)) ?? [`*`]) {
        const target = path.posix.join(product, pattern).replace(/\/+$/, ``);
        if (target.includes(`/`) || target.startsWith(`..`))
          continue;
        if (target.includes(`*`) || !LITERAL_PATTERN.test(target))
          reachesAny = true;
        reached.add(target);
      }
    }

    const products = new Map<string, boolean>();
    for (const relativePath of productPaths) {
      const workspace = locked.byCwd.get(path.join(projectCwd, relativePath));
      if (typeof workspace === `undefined`)
        continue;

      // a product another workspace depends on may be linked without being installed itself
      const quoted = JSON.stringify(workspace.name);
      const selected = !reachesAny && !reached.has(relativePath)
        && state.locations.has(`${workspace.name}@workspace:${relativePath}`)
        && !lock.text.includes(`\n    ${quoted}: `) && !lock.text.includes(`\n    ${workspace.name}: `);

      products.set(relativePath, selected);
    }

    result = {products, workspaces: new Map()};

    // focus-recursive links every workspace of the products it installs; `yarn workspaces focus` (`afm install
    // --package`) only those it was given and their dependencies, and strips the root's dependencies
    for (const workspace of locked.byCwd.values()) {
      const product = productOf(result, workspace.relativeCwd);
      if (product === null || !products.get(product) || state.locations.has(`${workspace.name}@workspace:${workspace.relativeCwd}`))
        continue;

      if (isDescendant(result, projectCwd, locked, product, workspace.relativeCwd)) {
        products.set(product, false);
      }
    }
  }

  fullInstallsCache.set(projectCwd, result);
  return result;
}

/** The product folder `relativeCwd` is in */
function productOf(installs: FullInstalls, relativeCwd: string) {
  const products = [...installs.products.keys()].filter(product => relativeCwd === product || relativeCwd.startsWith(`${product}/`));
  return products.length === 1 ? products[0] : null;
}

/** Whether `target` is the product or a descendant of it (Workspace#getRecursiveWorkspaceChildren), through workspaces in the folders between */
function isDescendant(installs: FullInstalls, projectCwd: NativePath, locked: LockedWorkspaces, product: string, target: string): boolean {
  if (target === product)
    return true;

  const cached = installs.workspaces.get(target);
  if (typeof cached !== `undefined`)
    return cached;

  let result = false;
  const segments = target.split(`/`);
  for (let length = segments.length - 1; length >= product.split(`/`).length && !result; --length) {
    const parent = segments.slice(0, length).join(`/`);
    if (parent !== product && (!locked.byCwd.has(path.join(projectCwd, parent)) || !isDescendant(installs, projectCwd, locked, product, parent)))
      continue;

    const patterns = workspacePatternsAt(path.join(projectCwd, parent));
    result = patterns !== null && matchesWorkspacePattern(patterns, segments.slice(length).join(`/`));
  }

  installs.workspaces.set(target, result);
  return result;
}

function installedInFull(projectCwd: NativePath, relativeCwd: string, locked: LockedWorkspaces, state: NmState, lock: LockIndex): boolean {
  const installs = readFullInstalls(projectCwd, locked, state, lock);
  if (installs === null)
    return false;

  // focus-recursive installs the root with every product
  if (relativeCwd === `.`)
    return [...installs.products.values()].some(selected => selected);

  const product = productOf(installs, relativeCwd);
  return product !== null && installs.products.get(product)! && isDescendant(installs, projectCwd, locked, product, relativeCwd);
}

/**
 * Whether every resolution focus-recursive can give a singleton (`workspace:^`, a product's range for it, or none) is
 * the workspace yarn.lock already resolves the dependency to
 */
function alwaysTheWorkspace(projectCwd: NativePath, name: string, resolved: Package, locked: LockedWorkspaces, state: NmState, lock: LockIndex) {
  const workspace = locked.byName.get(name);
  if (!workspace || structUtils.stringifyLocator(resolved) !== `${name}@workspace:${workspace.relativeCwd}`)
    return false;

  const installs = readFullInstalls(projectCwd, locked, state, lock);
  if (installs === null)
    return false;

  for (const product of installs.products.keys()) {
    const productWorkspace = locked.byCwd.get(path.join(projectCwd, product));
    const productPkg = productWorkspace ? lockPackage(lock, `${productWorkspace.name}@workspace:${product}`) : null;
    if (productPkg === null)
      return false;

    const range = productPkg.dependencies.get(resolved.identHash)?.range;
    if (typeof range !== `undefined` && !range.startsWith(`workspace:`)) {
      return false;
    }
  }

  return true;
}

type InstanceResolverOptions = {
  nativeProjectCwd: NativePath;
  lock: LockIndex;
  state: NmState;
  locked: LockedWorkspaces;
  /** Project.preparePackage of a yarn.lock package */
  prepare: (lockedPkg: Package) => Promise<Package>;
};

/**
 * The instance (.yarn-state.yml locator) a workspace installed in full resolves a dependency to, as Project's
 * resolvePeerDependencies picks it, or null when the files don't say. The workspace's virtual of a package with peer
 * dependencies is named after the workspace's locator hash; when another virtual with the same dependencies came
 * first, the workspace's is deduplicated into it. That one is found when it is another workspace's own virtual
 * (installed in full, so with yarn.lock's edges) whose peer dependencies get the same packages
 */
function makeInstanceResolver({nativeProjectCwd, lock, state, locked, prepare}: InstanceResolverOptions) {
  let workspacesByHash: Map<string, LockedWorkspace> | null = null;
  const workspaceByHash = (locatorHash: string) => {
    if (workspacesByHash === null) {
      workspacesByHash = new Map();
      for (const workspace of locked.byCwd.values()) {
        const locator = structUtils.makeLocator(structUtils.parseIdent(workspace.name), `workspace:${workspace.relativeCwd}`);
        workspacesByHash.set(locator.locatorHash, workspace);
      }
    }
    return workspacesByHash.get(locatorHash) ?? null;
  };

  const isVirtual = (locatorStr: string) => VIRTUAL_REFERENCE.test(structUtils.parseLocator(locatorStr, true).reference);

  const cache = new Map<string, string | null>();

  const instanceOf = async (parent: Package, descriptor: Descriptor): Promise<string | null> => {
    const key = `${parent.locatorHash}/${descriptor.descriptorHash}`;
    const cached = cache.get(key);
    if (typeof cached !== `undefined`)
      return cached;

    // a cycle: unknown
    cache.set(key, null);

    let result: string | null;
    try {
      result = await findInstance(parent, descriptor);
    } catch {
      result = null;
    }

    cache.set(key, result);
    return result;
  };

  const findInstance = async (parent: Package, descriptor: Descriptor): Promise<string | null> => {
    const resolved = lockPackage(lock, structUtils.stringifyDescriptor(descriptor));
    if (resolved === null)
      return null;

    const resolution = structUtils.stringifyLocator(resolved);
    const instances = instancesOf(state, resolution);

    // workspaces get virtuals only when they have peer dependencies, which focused installs drop
    if (resolved.reference.startsWith(`workspace:`))
      return instances.some(isVirtual) ? null : resolution;

    const virtuals = instances.filter(isVirtual);
    if (virtuals.length === 0)
      return state.locations.has(resolution) ? resolution : null;
    if (virtuals.length !== instances.length)
      return null;

    const own = structUtils.stringifyLocator(structUtils.makeLocator(resolved, `virtual:${parent.locatorHash}#${resolved.reference}`));
    if (state.locations.has(own))
      return own;

    const target = await prepare(resolved);
    const signature = await signatureOf(parent, target);
    if (signature === null)
      return null;

    let match: string | null = null;
    for (const virtual of virtuals) {
      const other = workspaceByHash(structUtils.parseLocator(virtual, true).reference.slice(`virtual:`.length).split(`#`)[0]);
      if (other === null || !installedInFull(nativeProjectCwd, other.relativeCwd, locked, state, lock))
        continue;

      const otherLocked = lockPackage(lock, `${other.name}@workspace:${other.relativeCwd}`);
      if (otherLocked === null || otherLocked.locatorHash === parent.locatorHash)
        continue;

      const otherPkg = await prepare(otherLocked);
      const otherDescriptors = [...otherPkg.dependencies.values()].filter(candidate => lockPackage(lock, structUtils.stringifyDescriptor(candidate))?.locatorHash === resolved.locatorHash);
      if (otherDescriptors.length !== 1 || structUtils.stringifyLocator(structUtils.makeLocator(resolved, `virtual:${otherPkg.locatorHash}#${resolved.reference}`)) !== virtual)
        continue;

      if (await signatureOf(otherPkg, target) === signature) {
        // two instances with the same dependencies: not what deduplication leaves
        if (match !== null)
          return null;
        match = virtual;
      }
    }

    return match;
  };

  /** What resolvePeerDependencies's deduplication hashes, besides the package's own dependencies */
  const signatureOf = async (parent: Package, target: Package): Promise<string | null> => {
    const parts: Array<string> = [];
    for (const peer of target.peerDependencies.values()) {
      const provision = parent.dependencies.get(peer.identHash);

      let value: string | null;
      if (typeof provision !== `undefined`) {
        value = await instanceOf(parent, provision);
        if (value === structUtils.stringifyLocator(parent)) {
          value = `${value} (top)`;
        }
      } else if (structUtils.areIdentsEqual(parent, peer)) {
        value = `${structUtils.stringifyLocator(parent)} (top)`;
      } else if (target.dependencies.has(peer.identHash)) {
        continue;
      } else {
        value = `missing:`;
      }

      if (value === null)
        return null;

      parts.push(`${structUtils.stringifyIdent(peer)}=${value}`);
    }

    return parts.sort().join(`\n`);
  };

  return instanceOf;
}

export type InstalledWorkspace = {
  configuration: Configuration;
  projectCwd: NativePath;
  pkg: FastPackage;
};

/**
 * The workspace `yarn bin` / `yarn exec` run for (Project.find's: the nearest package.json, up to the project), when
 * it is a workspace of yarn.lock under its current name that the node-modules linker installed
 */
export function findInstalledWorkspace(configuration: Configuration, startingCwd: NativePath): InstalledWorkspace | null {
  if (configuration.projectCwd === null || configuration.get(`nodeLinker`) !== `node-modules`)
    return null;

  const projectCwd = npath.fromPortablePath(configuration.projectCwd);
  const findStart = Date.now();
  const debug = (reason: string) => {
    if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] fallback ${Date.now() - findStart}ms: ${reason}\n`);
    return null;
  };
  const pkg = loadPackage(findPackageCwd(startingCwd, projectCwd), projectCwd);
  if (pkg === null)
    return debug(`no package.json`);

  if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] pkg ${Date.now() - findStart}ms\n`);
  if (!readNmState(configuration.projectCwd)?.locations.has(structUtils.stringifyLocator(pkg.locator)))
    return debug(`not installed`);

  const locked = readLockedWorkspaces(projectCwd)?.byCwd.get(pkg.cwd);
  if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] locked ${Date.now() - findStart}ms\n`);
  if (!locked || locked.name !== structUtils.stringifyIdent(pkg.locator))
    return debug(`not a locked workspace`);

  if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] find ${Date.now() - findStart}ms\n`);
  return {configuration, projectCwd, pkg};
}

/** The project Project.preparePackage and its hooks see: the configuration and the top-level workspace */
function makePrepareProjectStub(configuration: Configuration, projectCwd: PortablePath, rootManifest: Manifest) {
  const rootLocator = structUtils.makeLocator(rootManifest.name ?? structUtils.makeIdent(null, `root-workspace-${hashUtils.makeHash<string>(PortablePath.dot).substring(0, 6)}`), `workspace:.`);

  return guard(`project`, {
    cwd: projectCwd,
    configuration,
    topLevelWorkspace: guard(`topLevelWorkspace`, {
      cwd: projectCwd,
      relativeCwd: PortablePath.dot,
      anchoredLocator: rootLocator,
      locator: rootLocator,
      manifest: rootManifest,
    }),
    // WorkspaceResolver.supportsDescriptor, for ranges without `workspace:` (Workspace.accepts)
    tryWorkspaceByDescriptor: (descriptor: Descriptor) => {
      if (!descriptor.range.startsWith(`workspace:`) && !configuration.get(`enableTransparentWorkspaces`))
        return null;
      throw new FastPathStubAccess(`project.tryWorkspaceByDescriptor`);
    },
  }) as unknown as Project;
}

/**
 * getPackageAccessibleBinaries(workspace) as the install state gives it, or null; `startingCwd` picks among a
 * dependency's copies as the linker does
 */
export async function installedBinaries({configuration, projectCwd, pkg}: InstalledWorkspace, {onFallback}: {onFallback?: (reason: string) => void} = {}): Promise<scriptUtils.PackageAccessibleBinaries | null> {
  const debugStart = Date.now();
  try {
    const result = await readInstalledBinaries(configuration, projectCwd, pkg);
    if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] fast ${Date.now() - debugStart}ms\n`);
    return result;
  } catch (error) {
    if (process.env.AFM_FAST_DEBUG) process.stderr.write(`[afm-fast] fallback ${Date.now() - debugStart}ms: ${error?.message}\n`);
    // the normal path gives Yarn's own answer, or its own error
    onFallback?.(error instanceof NotInstalledAsLocked ? error.message : `${error?.constructor?.name}: ${error?.message}`);
    return null;
  }
}

async function readInstalledBinaries(configuration: Configuration, nativeProjectCwd: NativePath, pkg: FastPackage) {
  const projectCwd = npath.toPortablePath(nativeProjectCwd);
  const lock = readLockIndex(nativeProjectCwd) ?? reject(`yarn.lock`);
  const state = readNmState(projectCwd) ?? reject(`.yarn-state.yml`);
  const locked = readLockedWorkspaces(nativeProjectCwd) ?? reject(`yarn.lock workspaces`);

  const original = lockPackage(lock, structUtils.stringifyLocator(pkg.locator)) ?? reject(`no yarn.lock entry for the workspace`);
  if (original.locatorHash !== pkg.locator.locatorHash)
    reject(`the workspace's entry resolves elsewhere`);

  if (!installedInFull(nativeProjectCwd, pkg.relativeCwd, locked, state, lock))
    reject(`${pkg.relativeCwd} may have been installed without some of its dependencies`);

  // Project.preparePackage, with the resolver chain of an install: descriptors yarn.lock keys stay as they are
  const rootManifest = await Manifest.find(projectCwd);
  const project = makePrepareProjectStub(configuration, projectCwd, rootManifest);
  const realResolver = configuration.makeResolver();
  const resolver = {
    bindDescriptor: (descriptor: Descriptor, fromLocator: Locator, opts: ResolveOptions) => {
      return lock.byDescriptor.has(structUtils.stringifyDescriptor(descriptor))
        ? descriptor
        : realResolver.bindDescriptor(descriptor, fromLocator, opts);
    },
  } as Resolver;
  const resolveOptions = {project, resolver, report: new ThrowReport()} as ResolveOptions;

  const preparedCache = new Map<LocatorHash, Promise<Package>>();
  const prepare = (lockedPkg: Package) => miscUtils.getFactoryWithDefault(preparedCache, lockedPkg.locatorHash, () => {
    return Project.prototype.preparePackage.call(project, lockedPkg, {resolver, resolveOptions});
  });

  const prepared = await prepare(original);
  const instanceOf = makeInstanceResolver({nativeProjectCwd, lock, state, locked, prepare});

  const startingCwd = configuration.startingCwd;
  const binaries: scriptUtils.PackageAccessibleBinaries = new Map();
  const visible = new Set<LocatorHash>([pkg.locator.locatorHash]);

  const addBins = (locator: Locator, bin: Map<string, PortablePath>, location: PortablePath) => {
    for (const [name, target] of bin) {
      const binaryPath = ppath.resolve(location, target);
      binaries.set(name, [locator, npath.fromPortablePath(binaryPath), scriptUtils.isNodeScript(binaryPath)]);
    }
  };

  addBins(pkg.locator, original.bin, npath.toPortablePath(pkg.cwd));

  for (const descriptor of prepared.dependencies.values()) {
    const resolved = lockPackage(lock, structUtils.stringifyDescriptor(descriptor)) ?? reject(`${structUtils.stringifyDescriptor(descriptor)} isn't in yarn.lock`);

    // focused installs give singleton workspaces a resolution yarn.lock doesn't have (workspaces focus-recursive), to
    // the workspace or a copy yarn.lock has
    const name = structUtils.stringifyIdent(descriptor);
    if (locked.byName.has(name)) {
      const candidates = lockPackagesOf(lock, name);
      if (candidates.length > 1 && candidates.some(candidate => candidate === null || candidate.bin.size > 0) && !alwaysTheWorkspace(nativeProjectCwd, name, resolved, locked, state, lock)) {
        reject(`${name} is a workspace with binaries and other copies`);
      }
    }

    if (resolved.bin.size === 0)
      continue;

    // Yarn lists each instance once, where it first sees it
    if (visible.has(resolved.locatorHash))
      reject(`two dependencies resolve to ${structUtils.stringifyLocator(resolved)}`);
    visible.add(resolved.locatorHash);

    const resolution = structUtils.stringifyLocator(resolved);

    // a workspace: its folder (NodeModulesLinker.findPackageLocation, through project.tryWorkspaceByLocator)
    if (resolved.reference.startsWith(`workspace:`)) {
      const workspace = locked.byName.get(structUtils.stringifyIdent(resolved));
      if (!workspace || `${workspace.name}@workspace:${workspace.relativeCwd}` !== resolution || readJson(path.join(workspace.cwd, Filename.manifest))?.name !== workspace.name)
        reject(`${resolution} isn't a workspace`);

      addBins(resolved, resolved.bin, npath.toPortablePath(workspace!.cwd));
      continue;
    }

    const kind = resolved.reference.startsWith(`npm:`) || resolved.reference.startsWith(`patch:`)
      ? `package`
      : resolved.reference.startsWith(`link:`) || resolved.reference.startsWith(`portal:`)
        ? `link`
        : reject(`${resolution}: protocol not handled`);

    const instances = instancesOf(state, resolution);

    // not installed (LOCATOR_NOT_INSTALLED): Yarn skips it, if no copy of it is in the tree either
    if (instances.length === 0) {
      if (kind === `link` || nodeResolvesTo(npath.toPortablePath(pkg.cwd), projectCwd, name, resolved))
        reject(`${resolution} isn't in .yarn-state.yml`);
      continue;
    }

    // the instance Yarn resolved the dependency to: the package itself without peer dependencies, else the only one
    // installed, else the one the workspace's virtual became
    const virtuals = instances.filter(instance => VIRTUAL_REFERENCE.test(structUtils.parseLocator(instance, true).reference));
    let locatorStr: string;
    if (virtuals.length === 0) {
      locatorStr = state.locations.has(resolution) ? resolution : reject(`${resolution} is only installed as a virtual`);
    } else {
      if (virtuals.length !== instances.length)
        reject(`${resolution} is installed as itself and as virtuals`);

      const records = new Set(virtuals.map(instance => state.locations.get(instance)!));
      locatorStr = records.size === 1
        ? virtuals[0]
        : await instanceOf(prepared, descriptor) ?? reject(`${resolution}: ${records.size} instances could be ${pkg.relativeCwd}'s`);
    }

    const location = pickLocation(state.locations.get(locatorStr)!, startingCwd);

    // the files there are what .yarn-state.yml and yarn.lock say (not an older or newer tree)
    if (kind === `package`) {
      const manifest = readJson(npath.fromPortablePath(ppath.join(location, Filename.manifest)));
      if (!holds(manifest, resolved)) {
        reject(`${location} doesn't hold ${resolution}`);
      }
    } else if (!fs.existsSync(npath.fromPortablePath(location))) {
      reject(`${location} doesn't exist`);
    }

    addBins(structUtils.parseLocator(locatorStr, true), resolved.bin, location);
  }

  return binaries;
}

export type ExecuteInstalledOptions = {
  cwd: PortablePath;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
};

/** scriptUtils.executePackageShellcode for the workspace, or null (before anything runs) */
export async function executeInstalledShellcode(installed: InstalledWorkspace, command: string, args: Array<string>, {cwd, stdin, stdout, stderr}: ExecuteInstalledOptions): Promise<number | null> {
  const binaries = await installedBinaries(installed);
  if (binaries === null)
    return null;

  return await xfs.mktempPromise(async binFolder => {
    let env;
    try {
      env = await scriptUtils.makeScriptEnv({project: makeProjectStub(installed.configuration, installed.projectCwd, installed.pkg), locator: installed.pkg.locator, binFolder});
    } catch (error) {
      if (error instanceof FastPathStubAccess)
        return null;
      throw error;
    }

    await scriptUtils.installBinaries(binFolder, binaries);

    return await execute(command, args, {cwd, env, stdin, stdout, stderr});
  });
}
