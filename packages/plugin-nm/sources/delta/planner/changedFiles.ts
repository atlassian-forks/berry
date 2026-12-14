import {npath}                                                                                          from '@yarnpkg/fslib';
import path                                                                                             from 'path';
import {spawnSync}                                                                                      from 'child_process';
import fs                                                                                               from 'fs';
import {parseSyml}                                                                                      from '@yarnpkg/parsers';
import crypto                                                                                           from 'crypto';
import os                                                                                               from 'os';
import {Guard, DIR_CLONE}                                                                               from './common';
import {StateReader, StateFocus, STATE_FORMAT_FOCUSED, STATE_FORMAT, focusProductsWanted, LOCKFILE_KEY} from '../state';
import {gitEnv, catFiles, gitAsync, RAW_DIFF}                                                           from './git';
import {CORE_CHANGE, deltaVersionOf, DELTA_VERSION, stable}                                             from '../tooling';
import {fullFormatView, isFullFormat}                                                                   from './lockfileView';
import {manifestFoldersOf, changedManifests}                                                            from './manifests';
import type {Base}                                                                                      from './context';

export type ReadChangesInput =
  Base<`apply` | `counts` | `cwd` | `lap` | `plugins` | `result` | `rev` | `statePath` | `stdout` | `t` | `timings`>;

// 1. Changed files (commit trees only): A and B, the guards on the state file's header and the checkout, and
// every git read of A and B (lockfiles, manifests, .yarnrc.yml), started side by side
export async function readChanges(input: ReadChangesInput) {
  const {apply, counts, cwd, lap, plugins, result, rev, statePath, stdout, t, timings} = input;
  // NM_DELTA_HEAD: a dry run against another commit than the checkout (replays; everything is read from git)
  // macOS with nmDirClone (the default; not with hardlinks-global): Yarn copies package folders with clonefile, so
  // the copies share no inodes and each gets its own modes; the writer (fast and exact path) makes hardlinks. A dry
  // run writes nothing, so its plan stands
  if (apply && process.platform === `darwin`) {
    const {Configuration} = require(`@yarnpkg/core`);
    const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
    if (configuration.get(`nmDirClone`) && configuration.get(`nmMode`) !== `hardlinks-global`)
      throw new Guard(`${DIR_CLONE}Yarn clones package folders on macOS, and --delta writes hardlinks`);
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
    throw new Guard(`state file has bake format ${stateFormat} (baked by Yarn ${stateHeader.yarnVersion ?? `of an older build`}), this build reads format ${formatWanted}${focusA ? ` for a focused bake` : ``}: bake tree A again with this build`);
  // NM_DELTA_FOCUS: the install this run stands in for must be the one that made tree A
  {
    const wanted = focusProductsWanted();
    const baked = focusA?.products ?? [];
    if (wanted.join(`,`) !== baked.join(`,`))
      throw new Guard(`state file was baked for ${baked.length > 0 ? `an install focused on ${baked.join(`, `)}` : `a global install`}, and this install is ${wanted.length > 0 ? `focused on ${wanted.join(`, `)}` : `global`}`);
    counts.focused = focusA ? 1 : 0;
  }
  const bakeCommit = stateHeader.bakeCommit;
  if (typeof bakeCommit !== `string` || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(bakeCommit))
    throw new Guard(`state file has no bake commit in its header (${JSON.stringify(bakeCommit ?? null)}): bake tree A again with this build`);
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
      throw new Guard(`cannot read ${bakeCommit} (A, the state file's bake commit) in this clone, and fetching it from origin failed (${why})`);
    }
    counts.fetchedA = 1;
    stdout.write(`fetched A ${bakeCommit.slice(0, 12)} from origin${shallow ? ` at depth 1` : ``} in ${timings.fetchAMs} ms\n`);
    parsed = spawnSync(`git`, [`rev-parse`, ...specs], {cwd, env});
  }
  if (parsed.status !== 0)
    throw new Guard(`cannot read ${[bakeCommit, head, rev].filter(x => x !== undefined).join(` or `)} in this clone (${/fatal: [^\n]*/.exec(parsed.stderr?.toString() ?? ``)?.[0] ?? `git rev-parse failed`})`);
  const [a, b, given] = parsed.stdout.toString().trim().split(`\n`);
  result.commits = {a, b};
  if (given !== undefined && given !== a)
    throw new Guard(`state file was baked at ${a}, not ${rev} (${given}): leave out the revision or give A`);
  // every read of A and B starts now and runs side by side; the lockfile ones whether or not it changed
  // (an unchanged lockfile diffs to nothing, and A's copy is then not used)
  // the state file, read whole while git works (one sequential read; a failure shows where it is opened)
  const stateBufP = fs.promises.readFile(stateFile).catch(() => null);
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
      throw new Guard(`${CORE_CHANGE}.yarnrc.yml (does not parse at ${(k === 0 ? a : b).slice(0, 12)}: ${error.message})`);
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
      throw new Guard(`${DELTA_VERSION}the state file was baked with ${JSON.stringify(deltaVersionA)}, .yarnrc.yml at ${b.slice(0, 12)} has ${JSON.stringify(deltaVersionB)}`);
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
      const [disk, ids] = await Promise.all([fs.promises.readFile(path.join(cwd, `yarn.lock`)), blobIdsP]);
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
  // A's lockfile as the state file holds it (null when it does not, or the file does not read)
  const rawAP = stateBufP.then(buf => {
    try {
      return buf ? new StateReader(stateFile, buf).getRaw(LOCKFILE_KEY) ?? null : null;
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
  // is already)
  const lockBP = lockBRawP.then(fullFormatView);
  lockBP.catch(() => {});
  const lockAP = lockARawP.then(fullFormatView);
  lockAP.catch(() => {});
  // the manifests that changed, of the folders whose manifest anything below reads: the workspaces (and local
  // packages) of A's and B's lockfiles, and the focused bake's. Another manifest is not read by Yarn
  // the changed manifests' blobs, read while the walk below goes on (readSourceDelta takes them)
  const manifestBlobs = new Map<string, Promise<Buffer | null>>();
  const manifestChangesP = (async () => {
    await deltaVersionP;
    const ids = await blobIdsP;
    const [lockA, lockB] = await Promise.all([ids !== null && ids[0] === ids[1] ? null : lockAP, lockBP]);
    const tw = Date.now();
    const folders = new Set<string>();
    manifestFoldersOf(lockB, cwd, folders);
    if (lockA !== null)
      manifestFoldersOf(lockA, cwd, folders);
    for (const p of [...Object.keys(focusA?.classes ?? {}), ...Object.keys(focusA?.globs ?? {})])
      folders.add(p);
    counts.manifestFolders = folders.size;
    const changes = await changedManifests(cwd, a, b, folders, counts, manifestBlobs);
    timings.manifestWalkMs = Date.now() - tw;
    return changes;
  })();
  manifestChangesP.catch(() => {});
  // A's lockfile (the state file's copy) against the checkout's, with git's own diff (same hunks as the tree diff: the
  // same diff machinery and settings, on the same bytes, without reading the blobs out of the pack). Started as soon
  // as A's copy is read; used only when the checks below find both files to be A's and B's blobs
  const noIndexP = (async () => {
    const rawA = await rawAP;
    // (a replay of another commit than the checkout's reads B's lockfile from git; a lockfile in another format is
    // diffed as its full-format view below)
    if (rawA === null || head !== `HEAD` || !isFullFormat(rawA))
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
  const lockDiffP = (async () => {
    const [lockARaw, lockA, lockBRaw, lockB] = await Promise.all([lockARawP, lockAP, lockBRawP, lockBP]);
    if (lockA === lockARaw && lockB === lockBRaw)
      return fileDiff();
    counts.lockDiffViews = 1;
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `nm-delta-lock-`));
    try {
      const fileA = path.join(dir, `a.lock`);
      const fileB = path.join(dir, `b.lock`);
      await Promise.all([fs.promises.writeFile(fileA, lockA), fs.promises.writeFile(fileB, lockB)]);
      return await gitAsync(cwd, [`diff`, `--no-index`, ...RAW_DIFF, `-U0`, fileA, fileB], undefined, [0, 1]);
    } finally {
      await fs.promises.rm(dir, {recursive: true, force: true});
    }
  })();
  lockDiffP.catch(() => {});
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
  await deltaVersionP;
  // testing: send every run down the exact path (exact.ts); after the deltaVersion guard, which never takes it
  if (process.env.NM_DELTA_EXACT_FORCE === `1`)
    throw new Guard(`exact path forced (NM_DELTA_EXACT_FORCE)`);
  const dirty = await dirtyP;
  if (dirty !== null)
    throw new Guard(`the working tree's ${dirty} differs from HEAD's (B is HEAD's commit)`);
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
  // Yarn's injectEnvironmentFiles (default `.env.yarn?`) would go into every script's environment
  if (fs.existsSync(path.join(cwd, `.env.yarn`)) || fs.existsSync(path.join(process.cwd(), `.env.yarn`)))
    throw new Guard(`.env.yarn exists (Yarn reads it into script environments)`);
  const changed = all.filter(f => f === `yarn.lock` || f.endsWith(`package.json`));
  result.source.changedFiles = changed;
  counts.changedFiles = changed.length;
  lap(`changedFilesMs`);
  return {
    stateFile, stateHeader, stateFormat, focusA, a, b, stateBufP, rootManifestAP, lockBP, lockAP, lockARawP, lockDiffP,
    topManifestsP, blobsOf, manifestBlobs, rcA, rcB, packageExtensionsChanged, changed,
  };
}
