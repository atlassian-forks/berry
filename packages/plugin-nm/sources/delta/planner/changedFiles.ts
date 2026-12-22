import {npath}                                                                                          from '@yarnpkg/fslib';
import path                                                                                             from 'path';
import {spawnSync}                                                                                      from 'child_process';
import fs                                                                                               from 'fs';
import {parseSyml}                                                                                      from '@yarnpkg/parsers';
import crypto                                                                                           from 'crypto';
import os                                                                                               from 'os';
import {ManifestStore, MANIFESTS_KEY, blobIdOf}                                                         from '../manifestStore';
import {Guard, TREE_CHANGED, DIR_CLONE}                                                                 from './common';
import {yarnStateHash, dirtyManifest, keptTree}                                                         from '../treeState';
import {StateReader, StateFocus, STATE_FORMAT_FOCUSED, STATE_FORMAT, focusProductsWanted, LOCKFILE_KEY} from '../state';
import {batchReader, gitEnv, catFiles, gitAsync, RAW_DIFF}                                              from './git';
import {CORE_CHANGE, deltaVersionOf, DELTA_VERSION, stable}                                             from '../tooling';
import {startHeadStart, focusNamesOf, NO_HEAD_START}                                                    from './headStart';
import {lockfileDelta}                                                                                  from './lockDelta';
import {lendWorkspaceEdges}                                                                             from './lockfile';
import {fullFormatView, isFullFormat, leavesOutWorkspaceEdges, stripWorkspaceEdges, workspaceEdgesOf}   from './lockfileView';
import {manifestFoldersOf, changedManifests, treeReaders, TreeReaders}                                  from './manifests';
import type {Base}                                                                                      from './context';

const ENV_YARN = `.env.yarn exists (Yarn reads it into script environments)`;

export type ReadChangesInput =
  Base<`apply` | `cleanups` | `counts` | `cwd` | `lap` | `plugins` | `report` | `result` | `rev` | `statePath` | `stops` | `t` | `timings`>;

/** f's promise, made on the first call */
function once<T>(f: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => {
    if (p === null) {
      p = f();
      p.catch(() => {});
    }
    return p;
  };
}

/** A file in one read: fs.promises.readFile reads 512 KiB at a time, and each piece waits for a turn of the main
 * thread, which the planner keeps busy meanwhile */
async function readWhole(file: string): Promise<Buffer> {
  const handle = await fs.promises.open(file, `r`);
  try {
    const {size} = await handle.stat();
    const buf = Buffer.allocUnsafe(size);
    let done = 0;
    while (done < size) {
      const {bytesRead} = await handle.read(buf, done, size - done, done);
      if (bytesRead === 0)
        break;
      done += bytesRead;
    }
    return done === size ? buf : buf.subarray(0, done);
  } finally {
    await handle.close();
  }
}

// 1. Changed files (commit trees only): A and B, the guards on the state file's header and the checkout, and
// every git read of A and B (lockfiles, manifests, .yarnrc.yml), started side by side
export async function readChanges(input: ReadChangesInput) {
  const {apply, cleanups, counts, cwd, lap, plugins, report, result, rev, statePath, stops, t, timings} = input;
  // NM_DELTA_HEAD: a dry run against another commit than the checkout (replays; everything is read from git)
  // macOS with nmDirClone (the default; not with hardlinks-global): Yarn clones package folders. On a kept tree the
  // writer clones them the same way (apply.ts); a restored one (CI) stops as before. A dry run writes nothing
  if (apply && process.platform === `darwin` && !keptTree()) {
    const {Configuration} = require(`@yarnpkg/core`);
    const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
    if (configuration.get(`nmDirClone`) && configuration.get(`nmMode`) !== `hardlinks-global`)
      throw new Guard(`${DIR_CLONE}Yarn clones package folders on macOS, and --delta writes hardlinks`, `nm-dir-clone`);
  }
  const head = apply ? `HEAD` : (process.env.NM_DELTA_HEAD ?? `HEAD`);
  // A is the commit the state file was baked at (its header, format 12 on); only the header is read here
  const stateFile = statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`);
  const stateHeader = (() => {
    const r = new StateReader(stateFile);
    r.close();
    return r.header;
  })();
  // a bake of another format may lack what this build places with, or hold it differently: never guess
  const stateFormat = stateHeader.format ?? 1;
  // a focused bake (`nm-delta bake <product>`) has its own format and a `focus` header
  const focusA: StateFocus | null = stateHeader.focus ?? null;
  const formatWanted = focusA ? STATE_FORMAT_FOCUSED : STATE_FORMAT;
  if (stateFormat !== formatWanted)
    throw new Guard(`state file has bake format ${stateFormat} (baked by Yarn ${stateHeader.yarnVersion ?? `of an older build`}), this build reads format ${formatWanted}${focusA ? ` for a focused bake` : ``}: bake tree A again with this build`, `state-other-format`);
  // NM_DELTA_FOCUS: the install this run stands in for must be the one that made tree A
  {
    const wanted = focusProductsWanted();
    const baked = focusA?.products ?? [];
    if (wanted.join(`,`) !== baked.join(`,`))
      throw new Guard(`state file was baked for ${baked.length > 0 ? `an install focused on ${baked.join(`, `)}` : `a global install`}, and this install is ${wanted.length > 0 ? `focused on ${wanted.join(`, `)}` : `global`}`, `state-baked-for-other`);
    counts.focused = focusA ? 1 : 0;
  }
  const bakeCommit = stateHeader.bakeCommit;
  if (typeof bakeCommit !== `string` || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(bakeCommit))
    throw new Guard(`state file has no bake commit in its header (${JSON.stringify(bakeCommit ?? null)}): bake tree A again with this build`, `state-no-bake-commit`);
  // the tree must still be the one baked: an install rewrites node_modules/.yarn-state.yml (older bakes have no hash)
  if (apply && keptTree() && typeof stateHeader.yarnStateSha1 === `string` && yarnStateHash(cwd) !== stateHeader.yarnStateSha1)
    throw new Guard(`${TREE_CHANGED}node_modules/.yarn-state.yml changed since the bake (another install ran)`, `yarn-state-changed`);
  const env = gitEnv();
  const specs = [bakeCommit, head, ...(rev !== undefined ? [rev] : [])].map(x => `${x}^{commit}`);
  let parsed = spawnSync(`git`, [`rev-parse`, ...specs], {cwd, env});
  if (parsed.status !== 0 && spawnSync(`git`, [`cat-file`, `-e`, `${bakeCommit}^{commit}`], {cwd, env}).status !== 0) {
    // a shallow clone (CI) may not reach A: fetch that one commit (at depth 1 in a shallow clone); a dry run
    // fetches too (it adds A to the clone's objects and, when shallow, to .git/shallow)
    const tf = Date.now();
    const shallow = spawnSync(`git`, [`rev-parse`, `--is-shallow-repository`], {cwd, env}).stdout?.toString().trim() === `true`;
    const fetched = spawnSync(`git`, [`fetch`, `--quiet`, `--no-tags`, ...(shallow ? [`--depth=1`] : []), `origin`, bakeCommit], {cwd, env: {...env, GIT_TERMINAL_PROMPT: `0`}});
    timings.fetchAMs = Date.now() - tf;
    if (fetched.status !== 0) {
      const why = fetched.stderr?.toString().trim().split(`\n`).pop() || `git fetch exited with ${fetched.status ?? fetched.signal}`;
      throw new Guard(`cannot read ${bakeCommit} (A, the state file's bake commit) in this clone, and fetching it from origin failed (${why})`, `missing-bake-commit`);
    }
    counts.fetchedA = 1;
    report.info(`fetched A ${bakeCommit.slice(0, 12)} from origin${shallow ? ` at depth 1` : ``} in ${report.duration(timings.fetchAMs)}`);
    parsed = spawnSync(`git`, [`rev-parse`, ...specs], {cwd, env});
  }
  if (parsed.status !== 0)
    throw new Guard(`cannot read ${[bakeCommit, head, rev].filter(x => x !== undefined).join(` or `)} in this clone (${/fatal: [^\n]*/.exec(parsed.stderr?.toString() ?? ``)?.[0] ?? `git rev-parse failed`})`, `missing-commit`);
  const [a, b, given] = parsed.stdout.toString().trim().split(`\n`);
  result.commits = {a, b};
  if (given !== undefined && given !== a)
    throw new Guard(`state file was baked at ${a}, not ${rev} (${given}): leave out the revision or give A`, `state-rev-not-a`);
  // every read of A and B starts now and runs side by side; the lockfile ones whether or not it changed
  // (an unchanged lockfile diffs to nothing, and A's copy is then not used)
  // the state file, read whole while git works (one sequential read; a failure shows where it is opened)
  const stateBufP = readWhole(stateFile).catch(() => null);
  // A's root manifest, against the hash the bake took of the disk's (a bake from an extracted project cannot check
  // its tree against A itself)
  const rootManifestAP = catFiles(cwd, [`${a}:package.json`]).then(([body]) => body);
  rootManifestAP.catch(() => {});
  // A's and B's .yarnrc.yml, read side by side with the rest: B's deltaVersion and both packageExtensions (a
  // .yarnrc.yml that does not parse falls back)
  const rcValuesP = catFiles(cwd, [`${a}:.yarnrc.yml`, `${b}:.yarnrc.yml`]).then(rcs => rcs.map((rc, k) => {
    try {
      return rc ? parseSyml(rc.toString(`utf8`)) : null;
    } catch (error) {
      throw new Guard(`${CORE_CHANGE}.yarnrc.yml (does not parse at ${(k === 0 ? a : b).slice(0, 12)}: ${error.message})`, `yarnrc-unparsable`);
    }
  }));
  rcValuesP.catch(() => {});
  // Yarn's own inputs (W11, tooling.ts): the deltaVersion the bake recorded against B's .yarnrc.yml. A change to
  // Yarn, its plugins or its settings that changes what an install writes bumps it, so any other value runs a
  // normal install. Checked first (below, before the dirty check), and the manifest walk waits for it: after a
  // bump every run falls back here until the next bake. packageExtensions are followed entry by entry below
  const deltaVersionP = rcValuesP.then(([, rcB]) => {
    const deltaVersionA = deltaVersionOf(stateHeader.deltaVersion);
    const deltaVersionB = deltaVersionOf(rcB?.deltaVersion);
    result.deltaVersion = {a: deltaVersionA, b: deltaVersionB};
    if (deltaVersionA !== deltaVersionB)
      throw new Guard(`${DELTA_VERSION}the state file was baked with ${JSON.stringify(deltaVersionA)}, .yarnrc.yml at ${b.slice(0, 12)} has ${JSON.stringify(deltaVersionB)}`, `delta-version-changed`);
  });
  deltaVersionP.catch(() => {});
  // the lockfile; the manifests are walked for below (changedManifests)
  const namesP = gitAsync(cwd, [`diff`, `--no-renames`, `--raw`, `--no-abbrev`, `-z`, a, b, `--`, `yarn.lock`]);
  // the lockfiles: B's from the checkout and A's from the state file when they are those blobs (git's object id of
  // the bytes), else from git; then git's own diff of the two, which needs no object reads
  const blobId = (buf: Buffer) => crypto.createHash(`sha1`).update(`blob ${buf.length}\0`).update(buf).digest(`hex`);
  const blobIdsP = gitAsync(cwd, [`rev-parse`, `${a}:yarn.lock`, `${b}:yarn.lock`]).then(o => o.toString().trim().split(`\n`), () => null);
  // whether the checkout's yarn.lock is B's (null: git could not tell)
  let diskLockIsB: boolean | null = null;
  const diskBP = (async () => {
    try {
      const [disk, ids] = await Promise.all([readWhole(path.join(cwd, `yarn.lock`)), blobIdsP]);
      if (ids) {
        diskLockIsB = blobId(disk) === ids[1];
        if (diskLockIsB)
          return disk;
      }
    } catch {
      diskLockIsB = false;
    }
    return null;
  })();
  // B is HEAD's commit: the files Yarn reads first must be the same in the checkout, or the plan would be HEAD's
  // tree while a normal install reads the disk (workspace manifests are not compared: listing them reads the
  // index, seconds on a CI runner)
  const dirtyP = head !== `HEAD` ? Promise.resolve(null) : (async () => {
    const tops = [`package.json`, `.yarnrc.yml`];
    const atB = new Map<string, string>();
    for (const rec of (await gitAsync(cwd, [`ls-tree`, `-z`, b, `--`, ...tops])).toString().split(`\0`)) {
      const tab = rec.indexOf(`\t`);
      if (tab > 0)
        atB.set(rec.slice(tab + 1), rec.slice(0, tab).split(` `)[2]);
    }
    for (const f of tops) {
      const disk = await fs.promises.readFile(path.join(cwd, f)).catch(() => null);
      if ((disk === null ? null : blobId(disk)) !== (atB.get(f) ?? null))
        return f;
    }
    await diskBP;
    return diskLockIsB === false ? `yarn.lock` : null;
  })();
  dirtyP.catch(() => {});
  // the state file, read whole (null when it does not read)
  const stateReaderP = stateBufP.then(buf => {
    try {
      return buf ? new StateReader(stateFile, buf) : null;
    } catch {
      return null;
    }
  });
  // A's lockfile as the state file holds it (null when it does not, or the file does not read)
  const rawAP = stateReaderP.then(reader => {
    try {
      return reader?.getRaw(LOCKFILE_KEY) ?? null;
    } catch {
      return null;
    }
  });
  // A's manifests as the bake recorded them (manifestStore.ts; null: an older bake)
  const manifestStoreP = stateReaderP.then(reader => {
    try {
      return ManifestStore.of(reader?.getRaw(MANIFESTS_KEY) ?? null);
    } catch {
      return null;
    }
  });
  const stateLockP = (async () => {
    const [raw, ids] = await Promise.all([rawAP, blobIdsP]);
    return raw && ids && blobId(raw) === ids[0] ? raw : null;
  })();
  const lockBRawP = diskBP.then(disk => disk ?? gitAsync(cwd, [`cat-file`, `blob`, `${b}:yarn.lock`]));
  lockBRawP.catch(() => {});
  const lockARawP = stateLockP.then(raw => raw ?? gitAsync(cwd, [`cat-file`, `blob`, `${a}:yarn.lock`]));
  lockARawP.catch(() => {});
  // what the planner reads: the full format, whichever format each side's file is in (the same buffer when it
  // is already), converted as soon as the file is read: the lockfile side (the diff below, then lockDelta.ts) is
  // the longer one, so its main-thread work goes first and the manifest walk's after it
  const viewOf = (raw: Buffer, side: `A` | `B`) => {
    const view = fullFormatView(raw);
    if (view !== raw)
      timings[`lockView${side}AtMs`] = Date.now() - t.start;
    return view;
  };
  // compactLockfile workspaceEdges: the views leave the workspace edges out as the file does, and an entry parsed out
  // of one gets its workspace's back from that side's manifest (lendWorkspaceEdges), read when a reader first parses
  // the entry: the few workspaces a plan reads, not every one. B's manifest is the checkout's (what a normal install
  // reads), or git's in a replay; A's is B's except where the manifest walk finds it changed (its A blob)
  const manifestPath = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
  const edgesOfBody = (body: Buffer | null, p: string) => body === null ? null : workspaceEdgesOf(body, p);
  const edgesB = new Map<string, ReadonlyMap<string, string> | null>();
  const edgesOfB = (p: string) => {
    let edges = edgesB.get(p);
    if (edges === undefined) {
      const tm = Date.now();
      let body: Buffer | null;
      if (head === `HEAD`) {
        try {
          body = fs.readFileSync(path.join(cwd, manifestPath(p)));
        } catch {
          body = null;
        }
      } else {
        const out = spawnSync(`git`, [`cat-file`, `blob`, `${b}:${manifestPath(p)}`], {cwd, env: gitEnv(), maxBuffer: 64 * 1024 * 1024});
        body = out.status === 0 ? out.stdout : null;
      }
      edgesB.set(p, edges = edgesOfBody(body, p));
      counts.wsEdgesManifestsRead = (counts.wsEdgesManifestsRead ?? 0) + 1;
      timings.wsEdgesManifestsMs = (timings.wsEdgesManifestsMs ?? 0) + Date.now() - tm;
    }
    return edges;
  };
  const lockBP = lockBRawP.then(raw => {
    const view = viewOf(raw, `B`);
    if (leavesOutWorkspaceEdges(raw))
      lendWorkspaceEdges(view, edgesOfB);
    return view;
  });
  lockBP.catch(() => {});
  // (A's only when the file changed)
  const lockAP = once(async () => {
    const [raw, rawB] = await Promise.all([lockARawP, lockBRawP]);
    const outA = leavesOutWorkspaceEdges(raw);
    const outB = leavesOutWorkspaceEdges(rawB);
    if (outA && !outB)
      throw new Guard(`yarn.lock leaves out workspace edges at A only (compactLockfile: workspaceEdges was turned off)`, `lock-no-workspace-edges-at-a`);
    const view = viewOf(raw, `A`);
    if (!outB)
      return view;
    // the run where the file switches to workspaceEdges: A's view is cut to B's shape, and its entries get back
    // what was cut (A's file has every edge: no manifest is read, and nothing waits for the walk)
    if (!outA) {
      const ts = Date.now();
      const {view: cut, removed} = stripWorkspaceEdges(view, await lockBP);
      timings.wsEdgesStripMs = Date.now() - ts;
      const none = new Map<string, string>();
      lendWorkspaceEdges(cut, p => removed.get(p) ?? none);
      return cut;
    }
    const bodiesA = new Map<string, Buffer | null>();
    for (const {path: f, from} of await manifestChangesP) {
      const body = from === null ? null : await manifestBlobs.get(from);
      if (body === undefined)
        throw new Guard(`cannot read ${f} at A (${from}): its workspace edges are not known`, `missing-manifest-at-a`);
      bodiesA.set(f === `package.json` ? `` : f.slice(0, -`/package.json`.length), body);
    }
    const edgesA = new Map<string, ReadonlyMap<string, string> | null>();
    lendWorkspaceEdges(view, p => {
      if (!bodiesA.has(p))
        return edgesOfB(p);
      let edges = edgesA.get(p);
      if (edges === undefined)
        edgesA.set(p, edges = edgesOfBody(bodiesA.get(p)!, p));
      return edges;
    });
    return view;
  });
  // the changed manifests' blobs, found while the walk below goes on (readSourceDelta takes them; undefined, and
  // the ones not here, it reads from git): A's from the state file's record, B's from the checkout when it is B's
  // commit, each the bytes of its blob id; the others out of git, one reader beside the walk's. Out of git's packs,
  // an old tree A's manifests take seconds on a CI runner (their delta chains, read cold)
  const manifestBlobs = new Map<string, Promise<Buffer | undefined>>();
  const idLength = a.length === 64 ? 32 : 20;
  let blobReader: ReturnType<typeof batchReader> | null = null;
  // once the run stops, no reader starts (none would be ended, and its pipes would keep the process alive): the walk
  // can still report changes git answers after its readers end
  let blobsStopped = false;
  stops.push(() => {
    blobsStopped = true;
    blobReader?.end();
  });
  const fromGit = (id: string): Promise<Buffer | undefined> => {
    if (blobsStopped)
      return Promise.resolve(undefined);
    blobReader ??= batchReader(cwd);
    counts.manifestBlobsRead = (counts.manifestBlobsRead ?? 0) + 1;
    return blobReader.read(id).then(body => body ?? undefined);
  };
  const onManifestChange = (file: string, from: string | null, to: string | null) => {
    if (from !== null && !manifestBlobs.has(from)) {
      manifestBlobs.set(from, manifestStoreP.then(store => {
        const body = store?.get(from) ?? null;
        if (body === null)
          return fromGit(from);
        counts.manifestBlobsFromState = (counts.manifestBlobsFromState ?? 0) + 1;
        return body;
      }));
    }
    if (to !== null && !manifestBlobs.has(to)) {
      manifestBlobs.set(to, head !== `HEAD` ? fromGit(to) : fs.promises.readFile(path.join(cwd, file)).then(body => {
        if (blobIdOf(body, idLength) !== to)
          return fromGit(to);
        counts.manifestBlobsFromCheckout = (counts.manifestBlobsFromCheckout ?? 0) + 1;
        return body;
      }, () => fromGit(to)));
    }
  };
  // the manifests that changed, of the folders whose manifest anything below reads: the workspaces (and local
  // packages) of A's and B's lockfiles, and the focused bake's. Another manifest is not read by Yarn. A file as it
  // is and its view give the same folders (manifestFoldersOf): B's view, made first anyway, and A's file (its view
  // is made only when the lockfile changed)
  // the walk's readers, started below once every other read is under way
  let walkReaders: TreeReaders | null = null;
  let wsDirtyP: Promise<string | null> = Promise.resolve(null);
  const manifestChangesP = (async () => {
    await deltaVersionP;
    const ids = await blobIdsP;
    const [lockA, lockB] = await Promise.all([ids !== null && ids[0] === ids[1] ? null : lockARawP, lockBRawP]);
    const tw = Date.now();
    timings.manifestWalkAtMs = tw - t.start;
    const folders = new Set<string>();
    const memo = new Map<string, string>();
    manifestFoldersOf(lockB, cwd, folders, memo);
    if (lockA !== null)
      manifestFoldersOf(lockA, cwd, folders, memo);
    for (const p of [...Object.keys(focusA?.classes ?? {}), ...Object.keys(focusA?.globs ?? {})])
      folders.add(p);
    counts.manifestFolders = folders.size;
    // B is HEAD's commit: the workspaces' manifests must hold HEAD's install fields (treeState.ts)
    if (head === `HEAD` && keptTree()) {
      wsDirtyP = dirtyManifest(cwd, b, folders);
      wsDirtyP.catch(() => {});
    }
    const changes = await changedManifests(cwd, a, b, folders, counts, onManifestChange, walkReaders ?? treeReaders(cwd));
    timings.manifestWalkMs = Date.now() - tw;
    return changes;
  })();
  manifestChangesP.catch(() => {});
  // A's lockfile (the state file's copy) against the checkout's, with git's own diff (same hunks as the tree diff: the
  // same diff machinery and settings, on the same bytes, without reading the blobs out of the pack). Started as soon
  // as both are read and found to be A's and B's blobs in the full format
  const noIndexP = (async () => {
    const [rawA, diskB] = await Promise.all([stateLockP, diskBP]);
    // (a replay of another commit than the checkout's reads B's lockfile from git; a lockfile in another format is
    // diffed as its full-format view below)
    if (rawA === null || diskB === null || head !== `HEAD` || !isFullFormat(rawA) || !isFullFormat(diskB))
      return null;
    const td = Date.now();
    timings.lockDiffAtMs = td - t.start;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nm-delta-lock-`));
    try {
      const fileA = path.join(dir, `yarn.lock`);
      // (in one call: written in pieces, each piece waits for a turn of the busy main thread)
      fs.writeFileSync(fileA, rawA);
      return await gitAsync(cwd, [`diff`, `--no-index`, ...RAW_DIFF, `-U0`, fileA, path.join(cwd, `yarn.lock`)], undefined, [0, 1]);
    } finally {
      timings.lockDiffMs = Date.now() - td;
      await fs.promises.rm(dir, {recursive: true, force: true});
    }
  })();
  noIndexP.catch(() => {});
  // the files' own hunks: the no-index diff when both files are A's and B's blobs, else the tree diff
  const fileDiff = async () => {
    const [rawA, diskB] = await Promise.all([stateLockP, diskBP]);
    if (rawA !== null && diskB !== null) {
      const out = await noIndexP;
      if (out !== null) {
        counts.lockDiffNoIndex = 1;
        return out;
      }
    }
    return gitAsync(cwd, [`diff`, ...RAW_DIFF, `-U0`, a, b, `--`, `yarn.lock`]);
  };
  // the hunks of what the planner reads: the files' own when both are in the full format, else the views'
  const lockDiff = once(async () => {
    const [lockARaw, lockA, lockBRaw, lockB] = await Promise.all([lockARawP, lockAP(), lockBRawP, lockBP]);
    if (lockA === lockARaw && lockB === lockBRaw)
      return fileDiff();
    counts.lockDiffViews = 1;
    const td = Date.now();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nm-delta-lock-`));
    try {
      const fileA = path.join(dir, `a.lock`);
      const fileB = path.join(dir, `b.lock`);
      // (in one call each, as above)
      fs.writeFileSync(fileA, lockA);
      fs.writeFileSync(fileB, lockB);
      return await gitAsync(cwd, [`diff`, `--no-index`, ...RAW_DIFF, `-U0`, fileA, fileB], undefined, [0, 1]);
    } finally {
      timings.lockDiffViewsMs = Date.now() - td;
      await fs.promises.rm(dir, {recursive: true, force: true});
    }
  });
  // the lockfile side of the source delta (lockDelta.ts), worked out while the manifest walk goes on
  const lockChangedP = namesP.then(out => out.length > 0);
  lockChangedP.catch(() => {});
  // (views without workspace edges change only where the files do: a manifest's `workspace:` dependency edit is the
  // manifest walk's, as it is with them)
  const lockDeltaP = lockfileDelta({lockAP, lockBP, lockDiff, fileChangedP: lockChangedP});
  lockDeltaP.then(() => {
    timings.lockDeltaAtMs = Date.now() - t.start;
  }, () => {});
  // Yarn's injectEnvironmentFiles (default `.env.yarn?`) would go into every script's environment
  const envYarn = fs.existsSync(path.join(cwd, `.env.yarn`)) || fs.existsSync(path.join(process.cwd(), `.env.yarn`));
  // B's new npm archives, downloaded while the planner works (headStart.ts), once the guards of this stage that stop
  // a run pass (a download under way when a later one stops it is waited for); not in a dry run
  const gateP = (async () => {
    await deltaVersionP;
    if (await dirtyP !== null) {
      throw new Error(`the working tree differs from HEAD's`);
    }
    if (envYarn) {
      throw new Error(ENV_YARN);
    }
  })();
  gateP.catch(() => {});
  // (a focused tree A) the names changed manifests of the workspaces tree A installs depend on at B (focusNamesOf)
  const focusNamesP = focusA === null ? Promise.resolve(null) : manifestChangesP.then(changes => focusNamesOf(focusA, changes, id => manifestBlobs.get(id)));
  focusNamesP.catch(() => {});
  const headStart = apply ? startHeadStart({cwd, plugins, t, timings, counts, focusA, gateP, lockChangedP, lockDeltaP, stateBufP, stateFile, focusNamesP}) : NO_HEAD_START;
  stops.push(() => {
    headStart.stop();
    const exit = headStart.queue()?.drainingWorker;
    if (exit && !cleanups.includes(exit))
      cleanups.push(exit);
  });
  // B's manifests above the workspaces (root, products), read by `root:` ranges and walk windows
  const topManifestsP = (async () => {
    const dirs = (await gitAsync(cwd, [`ls-tree`, `--name-only`, `-d`, `-z`, b])).toString().split(`\0`).filter(x => x);
    const specs = [`${b}:package.json`, ...dirs.map(d => `${b}:${d}/package.json`)];
    const bodies = await catFiles(cwd, specs);
    const m = new Map<string, Buffer | null>();
    m.set(``, bodies[0]);
    dirs.forEach((d, k) => m.set(d, bodies[k + 1]));
    return m;
  })();
  topManifestsP.catch(() => {});
  walkReaders = treeReaders(cwd);
  stops.push(() => walkReaders?.end());
  await deltaVersionP;
  // testing: send every run down the exact path (exact.ts); after the deltaVersion guard, which never takes it
  if (process.env.NM_DELTA_EXACT_FORCE === `1`)
    throw new Guard(`exact path forced (NM_DELTA_EXACT_FORCE)`, `exact-forced`);
  const dirty = await dirtyP;
  if (dirty !== null)
    throw new Guard(`the working tree's ${dirty} differs from HEAD's (B is HEAD's commit)`, `working-tree-dirty`);
  // `:<mode> <mode> <blob at A> <blob at B> <status>\0<path>\0` per file: the blobs are read by id below (a
  // `<commit>:<path>` lookup walks the trees again for every file)
  const raw = (await namesP).toString().split(`\0`);
  const diffRecords: Array<{path: string, from: string | null, to: string | null}> = [];
  for (let k = 0; k + 1 < raw.length; k += 2) {
    const fields = raw[k].split(` `);
    const p = raw[k + 1];
    if (fields.length < 5 || !p)
      throw new Error(`git diff --raw: unexpected record ${JSON.stringify(raw[k])}`);
    const id = (x: string) => /^0+$/.test(x) ? null : x;
    diffRecords.push({path: p, from: id(fields[2]), to: id(fields[3])});
  }
  diffRecords.push(...await manifestChangesP);
  const dirtyWs = await wsDirtyP;
  if (dirtyWs !== null)
    throw new Guard(`the working tree's ${dirtyWs} differs from HEAD's (B is HEAD's commit)`, `working-tree-dirty-manifest`);
  // one list in git's path order, as one diff of both would print it
  diffRecords.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
  const all: Array<string> = [];
  const blobsOf = new Map<string, [string | null, string | null]>();
  for (const r of diffRecords) {
    all.push(r.path);
    blobsOf.set(r.path, [r.from, r.to]);
  }
  // packageExtensions, which the lockfile does not record, are followed entry by entry below (deltaVersion was
  // checked above)
  const [rcA, rcB] = await rcValuesP;
  const packageExtensionsChanged = stable(rcA?.packageExtensions) !== stable(rcB?.packageExtensions);
  lap(`toolingMs`);
  if (envYarn)
    throw new Guard(ENV_YARN, `env-yarn-exists`);
  const changed = all.filter(f => f === `yarn.lock` || f.endsWith(`package.json`));
  result.source.changedFiles = changed;
  counts.changedFiles = changed.length;
  lap(`changedFilesMs`);
  return {
    stateFile, stateHeader, stateFormat, focusA, a, b, stateBufP, rootManifestAP, lockARawP, lockDeltaP, headStart,
    fetchContextP: headStart.contextP, topManifestsP, blobsOf, manifestBlobs, rcA, rcB, packageExtensionsChanged, changed,
  };
}
