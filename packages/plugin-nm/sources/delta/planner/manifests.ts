// The manifests that changed between A and B, from git's trees

import {spawn}                                                     from 'child_process';
import fs                                                          from 'fs';
import path                                                        from 'path';

import {blobIdOf}                                                  from '../manifestStore';

import {Guard}                                                     from './common';
import {gitAsync, gitEnv}                                          from './git';
import {derivedWorkspaceResolutions, isFullFormat, workspaceEdgesOf} from './lockfileView';
import {unquote}                                                   from './lockfile';
import {localPathOf}                                               from './ranges';

/** The folders (relative, `` for the root) whose manifest the delta reads: every workspace the lockfile lists, and
 * every portal and folder `file:` package inside the project (their folders get workspace-like records). The
 * top-level folders are added by changedManifests. The lockfile as it is or its full-format view (lockfileView.ts)
 * give the same folders: the view's resolutions are the file's and those derived on workspace entries */
export function manifestFoldersOf(lock: Buffer, cwd: string, into: Set<string>, memo?: Map<string, string>) {
  const add = (raw: string) => {
    const ws = raw.indexOf(`@workspace:`);
    if (ws > 0) {
      const p = raw.slice(ws + `@workspace:`.length);
      into.add(p === `.` ? `` : p);
      return;
    }
    try {
      const rel = localPathOf(raw, cwd);
      if (rel !== null) {
        into.add(rel.split(path.sep).join(`/`));
      }
    } catch {}
  };
  const local = (text: string) => text.includes(`@workspace:`) || text.includes(`@portal:`) || text.includes(`@file:`);
  const needle = Buffer.from(`\n  resolution: `);
  for (let at = lock.indexOf(needle); at >= 0; at = lock.indexOf(needle, at + 1)) {
    const from = at + needle.length;
    let end = lock.indexOf(10, from);
    if (end < 0)
      end = lock.length;
    const text = lock.toString(`utf8`, from, end);
    if (!local(text))
      continue;
    let raw: string;
    try {
      raw = unquote(text);
    } catch {
      continue;
    }
    add(raw);
  }
  // (a lockfile in the full format has every resolution)
  if (isFullFormat(lock))
    return;
  for (const raw of derivedWorkspaceResolutions(lock, memo)) {
    if (local(raw)) {
      add(raw);
    }
  }
}

/** For the bake: the manifests of tree A changedManifests may report changed (the folders of manifestFoldersOf,
 * every top-level folder, the root), by folder, as the checkout holds them (the state file keeps them by blob id,
 * manifestStore.ts: one the checkout changed is never taken for A's) */
export async function bakedManifests(cwd: string): Promise<Map<string, Buffer>> {
  const folders = new Set<string>([``]);
  manifestFoldersOf(await fs.promises.readFile(path.join(cwd, `yarn.lock`)), cwd, folders);
  for (const entry of await fs.promises.readdir(cwd, {withFileTypes: true})) {
    if (entry.isDirectory()) {
      folders.add(entry.name);
    }
  }
  const bodies = new Map<string, Buffer>();
  await Promise.all([...folders].map(async f => {
    try {
      bodies.set(f, await fs.promises.readFile(path.join(cwd, f, `package.json`)));
    } catch {}
  }));
  return bodies;
}

/** `\0wsEdges`: the `workspace:` dependencies (workspaceEdgesOf) of each baked folder's manifest at the bake commit,
 * as [name, range, name, range, ...]. With compactLockfile workspaceEdges, `install --delta` takes a manifest the
 * walk finds unchanged from here instead of reading all of them (seconds on a CI runner). Optional: an older bake
 * has none, and a folder not here is read as before */
export type WsEdgesRecord = {commit: string, edges: Record<string, Array<string>>};

/** The record for the baked manifests, keeping only the folders whose manifest in the checkout is the commit's
 * blob (the bake does not check that the checkout is clean, and the record is read as the commit's) */
export async function bakedWorkspaceEdges(cwd: string, commit: string, manifests: ReadonlyMap<string, Buffer>): Promise<WsEdgesRecord> {
  const folders = [...manifests.keys()];
  const file = (f: string) => f === `` ? `package.json` : `${f}/package.json`;
  const out = await gitAsync(cwd, [`cat-file`, `--batch-check=%(objectname)`], folders.map(f => `${commit}:${file(f)}\n`).join(``));
  const ids = out.toString().split(`\n`);
  const idLength = commit.length === 64 ? 32 : 20;
  const edges: Record<string, Array<string>> = {};
  folders.forEach((f, k) => {
    const body = manifests.get(f)!;
    if (ids[k] !== blobIdOf(body, idLength))
      return;
    try {
      edges[f] = [...workspaceEdgesOf(body, f)].flat();
    } catch {
      // (a manifest that does not parse is left out: read at delta time, it stops the run there)
    }
  });
  return {commit, edges};
}

/** The edges of a `\0wsEdges` record baked at `commit`, by folder (undefined: not in the record), or null when the
 * value is not such a record */
export function workspaceEdgesStore(value: unknown, commit: string): ((folder: string) => Map<string, string> | undefined) | null {
  if (typeof value !== `object` || value === null)
    return null;
  // (the state file's JSON: every field is checked below)
  const {commit: baked, edges} = value as Partial<WsEdgesRecord>;
  if (baked !== commit || typeof edges !== `object` || edges === null)
    return null;
  const memo = new Map<string, Map<string, string>>();
  return folder => {
    let got = memo.get(folder);
    if (got !== undefined)
      return got;
    const flat = Object.hasOwn(edges, folder) ? edges[folder] : undefined;
    if (!Array.isArray(flat) || flat.length % 2 !== 0 || !flat.every(x => typeof x === `string`))
      return undefined;
    got = new Map();
    for (let k = 0; k < flat.length; k += 2)
      got.set(flat[k], flat[k + 1]);
    memo.set(folder, got);
    return got;
  };
}

export type TreeReaders = ReturnType<typeof treeReaders>;

/** The `git cat-file --batch` readers of changedManifests' walk, started ahead of it: each spawn takes the main thread
 * for a few milliseconds (a fork of a big process), better spent while it waits on the first reads. `end` lets them
 * go (a read still waiting then is rejected) */
export function treeReaders(cwd: string) {
  // several readers side by side: on a runner whose page cache cannot hold the pack, each read waits on the disk,
  // and one reader leaves the disk one read deep (NM_DELTA_TREE_READERS, for measurements)
  const readerCount = Math.max(1, Number(process.env.NM_DELTA_TREE_READERS ?? 16) || 16);
  const env = gitEnv();
  let failed: Error | null = null;
  const readers: Array<{child: ReturnType<typeof spawn>, waiting: Array<{resolve: (body: Buffer | null) => void, reject: (error: Error) => void}>}> = [];
  const fail = (error: Error) => {
    if (failed !== null)
      return;
    failed = error;
    for (const r of readers)
      for (const w of r.waiting.splice(0))
        w.reject(error);
  };
  for (let k = 0; k < readerCount; k++) {
    const child = spawn(`git`, [`cat-file`, `--batch`], {cwd, env, stdio: [`pipe`, `pipe`, `pipe`]});
    const reader = {child, waiting: [] as Array<{resolve: (body: Buffer | null) => void, reject: (error: Error) => void}>};
    readers.push(reader);
    const err: Array<Buffer> = [];
    child.stderr!.on(`data`, (d: Buffer) => err.push(d));
    child.on(`error`, fail);
    child.on(`close`, code => fail(new Error(`git cat-file --batch exited with ${code}: ${Buffer.concat(err).toString()}`)));
    child.stdin!.on(`error`, fail);
    let pending = Buffer.alloc(0);
    child.stdout!.on(`data`, (d: Buffer) => {
      pending = pending.length === 0 ? d : Buffer.concat([pending, d]);
      for (;;) {
        const nl = pending.indexOf(10);
        if (nl < 0)
          return;
        const header = pending.toString(`utf8`, 0, nl).split(` `);
        if (header[1] === `missing`) {
          pending = pending.subarray(nl + 1);
          reader.waiting.shift()?.resolve(null);
          continue;
        }
        const size = Number(header[2]);
        if (pending.length < nl + 1 + size + 1)
          return;
        const body = Buffer.from(pending.subarray(nl + 1, nl + 1 + size));
        pending = pending.subarray(nl + 2 + size);
        reader.waiting.shift()?.resolve(body);
      }
    });
  }
  // one object's body (null: missing), on the reader with the fewest reads waiting
  const request = (spec: string, onBody: (body: Buffer | null) => void, reject: (error: Error) => void) => {
    if (failed !== null) {
      reject(failed);
      return;
    }
    let reader = readers[0];
    for (const r of readers)
      if (r.waiting.length < reader.waiting.length)
        reader = r;
    reader.waiting.push({resolve: onBody, reject});
    reader.child.stdin!.write(`${spec}\n`);
  };
  let ended = false;
  const end = () => {
    if (ended)
      return;
    ended = true;
    for (const r of readers) {
      r.child.removeAllListeners(`close`);
      r.child.on(`close`, () => {
        for (const w of r.waiting.splice(0)) {
          w.reject(new Error(`git cat-file --batch exited`));
        }
      });
      r.child.stdin!.end();
    }
  };
  return {count: readerCount, request, end};
}

export type TreeEntry = {mode: string, tree: boolean, oid: string};

/** The `package.json` of each of `folders` that differs between trees A and B, with its blob at A and at B (null:
 * absent), in git's path order: what `git diff --raw A B -- <folder>/package.json...` reports. Only the trees on the
 * way to one of the folders are read (a `**` pathspec makes git read every tree that changed), and only where A's
 * and B's differ, through a few `git cat-file --batch`; no blob is read (`onChange` hears of each change as the walk
 * finds it) */
export async function changedManifests(cwd: string, a: string, b: string, wanted: Set<string>, counts: Record<string, number>, onChange?: (path: string, from: string | null, to: string | null) => void, readers: TreeReaders = treeReaders(cwd)): Promise<Array<{path: string, from: string | null, to: string | null}>> {
  const {request} = readers;
  const folders = new Set([``, ...wanted]);
  const descend = new Set<string>();
  for (const f of folders) {
    const parts = f === `` ? [] : f.split(`/`);
    for (let k = 0; k <= parts.length; k++) {
      descend.add(parts.slice(0, k).join(`/`));
    }
  }
  const idLength = a.length === 64 ? 32 : 20;
  let reads = 0;
  // per side (A, B): the trees read, and the time from each request to its answer, summed
  const sideReads = [0, 0];
  const sideWaitMs = [0, 0];
  // the folders on the way to each wanted one, by parent: a tree's entries are looked up by name, not by path
  const childrenOf = new Map<string, Set<string>>();
  const addChild = (sub: string) => {
    const cut = sub.lastIndexOf(`/`);
    const parent = cut < 0 ? `` : sub.slice(0, cut);
    let names = childrenOf.get(parent);
    if (names === undefined)
      childrenOf.set(parent, names = new Set());
    names.add(cut < 0 ? sub : sub.slice(cut + 1));
  };
  for (const d of descend) {
    if (d !== ``) {
      addChild(d);
    }
  }
  const treeMode = Buffer.from(`40000`);
  // `<mode> <name>\0<id>` per entry (20 bytes, 32 in a SHA-256 repository): the entries the walk reads, the
  // manifest and the folders on the way (every folder at the root)
  const entriesOf = (body: Buffer, dir: string) => {
    const names = childrenOf.get(dir);
    const entries = new Map<string, TreeEntry>();
    for (let p = 0; p < body.length;) {
      const sp = body.indexOf(32, p);
      const nul = body.indexOf(0, sp);
      const name = body.toString(`utf8`, sp + 1, nul);
      const tree = sp - p === treeMode.length && body.compare(treeMode, 0, treeMode.length, p, sp) === 0;
      if (dir === `` ? tree || name === `package.json` : name === `package.json` || names?.has(name))
        entries.set(name, {mode: body.toString(`latin1`, p, sp), tree, oid: body.toString(`hex`, nul + 1, nul + 1 + idLength)});
      p = nul + 1 + idLength;
    }
    return entries;
  };
  const readTree = (spec: string, side: 0 | 1, dir: string) => new Promise<Map<string, TreeEntry>>((resolve, reject) => {
    reads++;
    sideReads[side]++;
    const sent = Date.now();
    request(spec, body => {
      sideWaitMs[side] += Date.now() - sent;
      if (body === null) {
        reject(new Guard(`cannot read tree ${spec} (partial clone?)`));
        return;
      }
      resolve(entriesOf(body, dir));
    }, reject);
  });
  const out: Array<{path: string, from: string | null, to: string | null}> = [];
  const visit = async (dir: string, treeA: string | null, treeB: string | null): Promise<void> => {
    const empty = new Map<string, TreeEntry>();
    const [ea, eb] = await Promise.all([treeA !== null ? readTree(treeA, 0, dir) : empty, treeB !== null ? readTree(treeB, 1, dir) : empty]);
    // every top-level folder's manifest too, workspace or not (the `root:` rules read them as products)
    if (dir === ``) {
      for (const [name, e] of [...ea, ...eb]) {
        if (e.tree) {
          folders.add(name);
          descend.add(name);
          addChild(name);
        }
      }
    }
    if (folders.has(dir)) {
      // a manifest that is a folder on one side counts as absent there (git reports the files under it instead)
      const fa = ea.get(`package.json`);
      const fb = eb.get(`package.json`);
      const from = fa !== undefined && !fa.tree ? fa : null;
      const to = fb !== undefined && !fb.tree ? fb : null;
      // a mode change alone is a change to git too
      if (from?.oid !== to?.oid || from?.mode !== to?.mode) {
        const change = {path: dir === `` ? `package.json` : `${dir}/package.json`, from: from?.oid ?? null, to: to?.oid ?? null};
        out.push(change);
        onChange?.(change.path, change.from, change.to);
      }
    }
    const next: Array<Promise<void>> = [];
    for (const name of childrenOf.get(dir) ?? []) {
      const xa = ea.get(name);
      const xb = eb.get(name);
      const ta = xa?.tree ? xa.oid : null;
      const tb = xb?.tree ? xb.oid : null;
      if (ta !== tb)
        next.push(visit(dir === `` ? name : `${dir}/${name}`, ta, tb));
    }
    await Promise.all(next);
  };
  try {
    await visit(``, `${a}^{tree}`, `${b}^{tree}`);
  } finally {
    readers.end();
  }
  counts.manifestTreeReads = reads;
  counts.manifestTreeReadsA = sideReads[0];
  counts.manifestTreeReadsB = sideReads[1];
  counts.manifestTreeWaitMsA = sideWaitMs[0];
  counts.manifestTreeWaitMsB = sideWaitMs[1];
  counts.manifestTreeReaders = readers.count;
  // git's order: paths compared byte by byte (a folder sorts as its name and `/`, as in the full path)
  out.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
  return out;
}
