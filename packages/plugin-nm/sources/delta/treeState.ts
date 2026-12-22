// The tree `install --delta` writes, between two installs.
//
// The state file records the hash of node_modules/.yarn-state.yml it was baked against (`yarnStateSha1` in its
// header). A run uses it only while that hash still matches: any install rewrites .yarn-state.yml, so a tree another
// install changed takes a normal install (exit 3), and the next bake describes it.
//
//   - the bake bakes HEAD only: a checkout whose yarn.lock or workspace manifests differ from HEAD's is not baked, and
//     a bake whose inputs or .yarn-state.yml changed while it ran is thrown away (it writes a temporary file, then
//     renames it);
//   - one bake at a time per checkout (node_modules/.yarn-delta-bake.lock); `--delta` stops a bake still running;
//   - a `--delta` run marks node_modules/.yarn-delta-applying before it writes and clears it once .yarn-state.yml
//     lists the tree it wrote. A run stopped part way leaves the mark: the next `--delta` then removes
//     .yarn-state.yml, so the normal install writes every folder again;
//   - a run that changed .yarn-state.yml removes the state file (it describes the tree before the run).

import {spawnSync}                  from 'child_process';
import crypto                       from 'crypto';
import fs                           from 'fs';
import path                         from 'path';

import {blobIdOf}                   from './manifestStore';
import {gitAsync}                   from './planner/git';
import {manifestFoldersOf}          from './planner/manifests';

/**
 * Whether node_modules is a tree kept between installs (a developer machine: afm sets NM_DELTA_KEPT_TREE=1) rather
 * than one restored with its state file (CI, and any other caller). Everything in this file, and the checks and writes
 * that use it, runs only for a kept tree, so the bake and --delta behave as before for everyone else
 */
export const keptTree = () => process.env.NM_DELTA_KEPT_TREE === `1`;

/** The install inputs: two commits with the same ones have the same tree */
export const INPUT_PATHSPECS = [`yarn.lock`, `.yarnrc.yml`, `.yarn/releases`, `.yarn/plugins`, `:(glob)**/package.json`];

export const APPLYING_FILE = `node_modules/.yarn-delta-applying`;
export const BAKE_LOCK_FILE = `node_modules/.yarn-delta-bake.lock`;

const sha1 = (p: string) => {
  try {
    return crypto.createHash(`sha1`).update(fs.readFileSync(p)).digest(`hex`);
  } catch {
    return null;
  }
};

/** sha1 of node_modules/.yarn-state.yml (null: none) */
export const yarnStateHash = (cwd: string) => sha1(path.join(cwd, `node_modules/.yarn-state.yml`));

const gitEnv = () => ({...process.env, GIT_OPTIONAL_LOCKS: `0`});

function git(cwd: string, args: Array<string>) {
  const res = spawnSync(`git`, args, {cwd, maxBuffer: 1 << 30, env: gitEnv()});
  if (res.status !== 0)
    throw new Error(`git ${args.slice(0, 3).join(` `)} failed: ${res.stderr?.toString().trim().split(`\n`).pop()}`);
  return res.stdout.toString();
}

export function headCommit(cwd: string) {
  return git(cwd, [`rev-parse`, `HEAD^{commit}`]).trim();
}

/** package.json fields an install reads; script bodies are read from the checkout */
const INSTALL_FIELDS = [`name`, `version`, `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`, `peerDependenciesMeta`, `dependenciesMeta`, `bin`, `directories`, `workspaces`, `resolutions`, `installConfig`, `os`, `cpu`, `libc`];
const INSTALL_SCRIPTS = [`preinstall`, `install`, `postinstall`];

const installView = (body: Buffer) => {
  const m = JSON.parse(body.toString(`utf8`));
  return JSON.stringify([INSTALL_FIELDS.map(f => m[f] ?? null), INSTALL_SCRIPTS.map(s => typeof m.scripts?.[s] === `string`)]);
};

/**
 * The first manifest of these folders (relative to cwd, `` the root) whose install fields differ between `commit`
 * and the checkout, else null. Blob ids first: no index read (seconds on a CI runner)
 */
export async function dirtyManifest(cwd: string, commit: string, folders: Iterable<string>): Promise<string | null> {
  const files = [...new Set(folders)].sort().map(f => f === `` ? `package.json` : `${f}/package.json`);
  if (files.length === 0)
    return null;
  const out = (await gitAsync(cwd, [`cat-file`, `--batch-check=%(objectname)`], files.map(f => `${commit}:${f}\n`).join(``))).toString().split(`\n`);
  const ids = files.map((_, k) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(out[k] ?? ``) ? out[k] : null);
  const idLength = commit.length === 64 ? 32 : 20;
  let next = 0;
  let found: string | null = null;
  const worker = async () => {
    while (found === null && next < files.length) {
      const k = next++;
      const body = await fs.promises.readFile(path.join(cwd, files[k])).catch(() => null);
      const id = ids[k];
      if (body === null ? id === null : id !== null && blobIdOf(body, idLength) === id)
        continue;
      if (body !== null && id !== null) {
        try {
          if (installView(body) === installView(await gitAsync(cwd, [`cat-file`, `blob`, id])))
            continue;
        } catch {}
      }
      found = files[k];
    }
  };
  await Promise.all(Array.from({length: 32}, worker));
  return found;
}

/** yarn.lock (its bytes), or the first manifest of its workspaces and local packages, that differs between `commit` and the checkout */
export async function dirtyInputs(cwd: string, commit: string): Promise<string | null> {
  const lock = await fs.promises.readFile(path.join(cwd, `yarn.lock`)).catch(() => null);
  const id = (await gitAsync(cwd, [`rev-parse`, `--verify`, `--quiet`, `${commit}:yarn.lock`], undefined, [0, 1])).toString().trim() || null;
  if ((lock === null ? null : blobIdOf(lock, commit.length === 64 ? 32 : 20)) !== id)
    return `yarn.lock`;
  const folders = new Set([``]);
  if (lock !== null)
    manifestFoldersOf(lock, cwd, folders);
  return dirtyManifest(cwd, commit, folders);
}

/** Whether two commits hold the same install inputs (then their trees are the same) */
export function sameInputs(cwd: string, x: string, y: string) {
  if (x === y)
    return true;
  const res = spawnSync(`git`, [`diff`, `--quiet`, `--no-renames`, x, y, `--`, ...INPUT_PATHSPECS], {cwd, env: gitEnv()});
  return res.status === 0;
}

export const isApplying = (cwd: string) => fs.existsSync(path.join(cwd, APPLYING_FILE));

/** The pid of another `--delta` run still writing the tree (its mark names it), or null */
export function applyingOwner(cwd: string): number | null {
  let pid: number;
  try {
    pid = parseInt(fs.readFileSync(path.join(cwd, APPLYING_FILE), `utf8`), 10);
  } catch {
    return null;
  }
  return Number.isFinite(pid) && pid > 0 && pid !== process.pid && alive(pid) ? pid : null;
}

export function markApplying(cwd: string) {
  fs.writeFileSync(path.join(cwd, APPLYING_FILE), `${process.pid}\n`);
}

export function clearApplying(cwd: string) {
  fs.rmSync(path.join(cwd, APPLYING_FILE), {force: true});
}

/**
 * A run stopped part way left the tree between two installs: without .yarn-state.yml (and without a state file) the
 * normal install writes every folder again
 */
export function forgetTree(cwd: string, statePath: string) {
  fs.rmSync(path.join(cwd, `node_modules/.yarn-state.yml`), {force: true});
  fs.rmSync(statePath, {force: true});
  clearApplying(cwd);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === `EPERM`;
  }
};

/** Whether `pid` runs `nm-delta bake` (a pid the system gave to another process since is not one) */
const isBake = (pid: number) => {
  const res = spawnSync(`ps`, [`-o`, `command=`, `-p`, String(pid)]);
  return res.status === 0 && res.stdout.toString().includes(`nm-delta`);
};

function lockOwner(cwd: string): number | null {
  let pid: number;
  try {
    pid = parseInt(fs.readFileSync(path.join(cwd, BAKE_LOCK_FILE), `utf8`), 10);
  } catch {
    return null;
  }
  return Number.isFinite(pid) && pid > 0 && pid !== process.pid && alive(pid) && isBake(pid) ? pid : null;
}

/** Takes the checkout's bake lock: false when another bake holds it */
export function takeBakeLock(cwd: string) {
  const file = path.join(cwd, BAKE_LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, {flag: `wx`});
      return true;
    } catch (error) {
      if (error.code !== `EEXIST`)
        throw error;
      if (lockOwner(cwd) !== null)
        return false;
      // a bake that was stopped: its lock is stale
      fs.rmSync(file, {force: true});
    }
  }
  return false;
}

export function releaseBakeLock(cwd: string) {
  const file = path.join(cwd, BAKE_LOCK_FILE);
  try {
    if (parseInt(fs.readFileSync(file, `utf8`), 10) === process.pid) {
      fs.rmSync(file, {force: true});
    }
  } catch {
  }
}

/** Stops a bake still running in this checkout (it is thrown away anyway once the tree changes) */
export function stopBake(cwd: string, waitMs = 3000) {
  const pid = lockOwner(cwd);
  if (pid === null)
    return null;
  try {
    process.kill(pid, `SIGTERM`);
  } catch {
    return null;
  }
  const until = Date.now() + waitMs;
  while (alive(pid) && Date.now() < until)
    spawnSync(`sleep`, [`0.05`]);
  if (alive(pid)) {
    try {
      process.kill(pid, `SIGKILL`);
    } catch {
    }
  }
  fs.rmSync(path.join(cwd, BAKE_LOCK_FILE), {force: true});
  return pid;
}

/** node_modules/.yarn-state.yml's layout: folder -> locator (as readYarnStateLayout in commands.ts) */
export function copiesFromYarnState(cwd: string, changes: Array<{folder: string, to: string | null}>, devirt: (l: string) => string) {
  const {parseSyml} = require(`@yarnpkg/parsers`);
  const parsed = parseSyml(fs.readFileSync(path.join(cwd, `node_modules/.yarn-state.yml`), `utf8`));
  const at = new Map<string, string>();
  for (const [locator, entry] of Object.entries<any>(parsed)) {
    if (locator === `__metadata`)
      continue;
    for (const location of entry.locations ?? [])
      at.set(location, devirt(locator));
  }
  for (const c of changes) {
    if (c.to === null)
      at.delete(c.folder);
    else
      at.set(c.folder, c.to);
  }
  const byIdent = new Map<string, Array<string>>();
  for (const [f, l] of at) {
    if (!f.includes(`node_modules/`) || /@(workspace|link|portal):/.test(l))
      continue;
    let list = byIdent.get(l);
    if (!list)
      byIdent.set(l, list = []);
    list.push(f);
  }
  return (folder: string) => {
    const l = at.get(folder);
    return l === undefined ? [] : byIdent.get(l) ?? [];
  };
}
