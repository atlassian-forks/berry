// The manifests that changed between A and B, from git's trees

import path          from 'path';
import {spawn}       from 'child_process';
import {unquote}     from './lockfile';
import {localPathOf} from './ranges';
import {gitEnv}      from './git';
import {Guard}       from './common';

/** The folders (relative, `` for the root) whose manifest the delta reads: every workspace the lockfile lists, and
 * every portal and folder `file:` package inside the project (their folders get workspace-like records). The
 * top-level folders are added by changedManifests */
export function manifestFoldersOf(lock: Buffer, cwd: string, into: Set<string>) {
  const needle = Buffer.from(`\n  resolution: `);
  for (let at = lock.indexOf(needle); at >= 0; at = lock.indexOf(needle, at + 1)) {
    const from = at + needle.length;
    let end = lock.indexOf(10, from);
    if (end < 0)
      end = lock.length;
    const text = lock.toString(`utf8`, from, end);
    if (!text.includes(`@workspace:`) && !text.includes(`@portal:`) && !text.includes(`@file:`))
      continue;
    let raw: string;
    try {
      raw = unquote(text);
    } catch {
      continue;
    }
    const ws = raw.indexOf(`@workspace:`);
    if (ws > 0) {
      const p = raw.slice(ws + `@workspace:`.length);
      into.add(p === `.` ? `` : p);
      continue;
    }
    try {
      const rel = localPathOf(raw, cwd);
      if (rel !== null)
        into.add(rel.split(path.sep).join(`/`));
    } catch {}
  }
}

export type TreeEntry = {mode: string, tree: boolean, oid: string};

/** The `package.json` of each of `folders` that differs between trees A and B, with its blob at A and at B (null:
 * absent), in git's path order: what `git diff --raw A B -- <folder>/package.json...` reports. Only the trees on the
 * way to one of the folders are read (a `**` pathspec makes git read every tree that changed), and only where A's
 * and B's differ, through a few `git cat-file --batch` */
export async function changedManifests(cwd: string, a: string, b: string, wanted: Set<string>, counts: Record<string, number>, blobs?: Map<string, Promise<Buffer | null>>): Promise<Array<{path: string, from: string | null, to: string | null}>> {
  const folders = new Set([``, ...wanted]);
  const descend = new Set<string>();
  for (const f of folders) {
    const parts = f === `` ? [] : f.split(`/`);
    for (let k = 0; k <= parts.length; k++)
      descend.add(parts.slice(0, k).join(`/`));
  }
  // several readers side by side: on a runner whose page cache cannot hold the pack, each read waits on the disk,
  // and one reader leaves the disk one read deep (NM_DELTA_TREE_READERS, for measurements)
  const readerCount = Math.max(1, Number(process.env.NM_DELTA_TREE_READERS ?? 16) || 16);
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
    const child = spawn(`git`, [`cat-file`, `--batch`], {cwd, env: gitEnv(), stdio: [`pipe`, `pipe`, `pipe`]});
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
  const idLength = a.length === 64 ? 32 : 20;
  let reads = 0;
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
  // the blobs of the changed manifests (`blobs`), read by the same readers while the walk goes on
  const prefetch = (oid: string | undefined) => {
    if (blobs === undefined || oid === undefined || blobs.has(oid))
      return;
    const p = new Promise<Buffer | null>((resolve, reject) => request(oid, resolve, reject));
    p.catch(() => {});
    blobs.set(oid, p);
  };
  const readTree = (spec: string) => new Promise<Map<string, TreeEntry>>((resolve, reject) => {
    reads++;
    request(spec, body => {
      if (body === null) {
        reject(new Guard(`cannot read tree ${spec} (partial clone?)`));
        return;
      }
      // `<mode> <name>\0<id>` per entry (20 bytes, 32 in a SHA-256 repository)
      const entries = new Map<string, TreeEntry>();
      for (let p = 0; p < body.length;) {
        const sp = body.indexOf(32, p);
        const nul = body.indexOf(0, sp);
        const mode = body.toString(`latin1`, p, sp);
        entries.set(body.toString(`utf8`, sp + 1, nul), {mode, tree: mode === `40000`, oid: body.toString(`hex`, nul + 1, nul + 1 + idLength)});
        p = nul + 1 + idLength;
      }
      resolve(entries);
    }, reject);
  });
  const out: Array<{path: string, from: string | null, to: string | null}> = [];
  const visit = async (dir: string, treeA: string | null, treeB: string | null): Promise<void> => {
    const empty = new Map<string, TreeEntry>();
    const [ea, eb] = await Promise.all([treeA !== null ? readTree(treeA) : empty, treeB !== null ? readTree(treeB) : empty]);
    // every top-level folder's manifest too, workspace or not (the `root:` rules read them as products)
    if (dir === ``) {
      for (const [name, e] of [...ea, ...eb]) {
        if (e.tree) {
          folders.add(name);
          descend.add(name);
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
        out.push({path: dir === `` ? `package.json` : `${dir}/package.json`, from: from?.oid ?? null, to: to?.oid ?? null});
        prefetch(from?.oid);
        prefetch(to?.oid);
      }
    }
    const next: Array<Promise<void>> = [];
    for (const name of new Set([...ea.keys(), ...eb.keys()])) {
      const sub = dir === `` ? name : `${dir}/${name}`;
      if (!descend.has(sub))
        continue;
      const xa = ea.get(name);
      const xb = eb.get(name);
      const ta = xa?.tree ? xa.oid : null;
      const tb = xb?.tree ? xb.oid : null;
      if (ta !== tb)
        next.push(visit(sub, ta, tb));
    }
    await Promise.all(next);
  };
  try {
    await visit(``, `${a}^{tree}`, `${b}^{tree}`);
  } finally {
    for (const r of readers) {
      r.child.removeAllListeners(`close`);
      // prefetched blobs may still be on their way: a reader that goes before answering rejects them
      r.child.on(`close`, () => {
        for (const w of r.waiting.splice(0))
          w.reject(new Error(`git cat-file --batch exited`));
      });
      r.child.stdin!.end();
    }
  }
  counts.manifestTreeReads = reads;
  counts.manifestTreeReaders = readerCount;
  // git's order: paths compared byte by byte (a folder sorts as its name and `/`, as in the full path)
  out.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
  return out;
}
