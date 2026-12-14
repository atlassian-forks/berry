// `install --delta`: an npm tarball's files as the zip route writes them (tgz -> zip -> writer.ts extract), without
// making the zip. Core's own tar reading (tgzUtils.extractArchiveTo) fills a stand-in for the ZipFS it writes to; the
// stand-in does what ZipFS does with files and folders and gives up (TarUnsupported) on anything else, so the caller
// takes the zip route then: symlinks, a path that is both a file and a folder, a folder made twice, no package.json.

import {tgzUtils}                         from '@yarnpkg/core';
import {Filename, PortablePath, ppath}    from '@yarnpkg/fslib';
import zlib                               from 'zlib';

import type {WriteArgs}                   from './writer';

export class TarUnsupported extends Error {}

/** What the writer writes and apply.ts records: `entries` as the zip route's `files` (the package's own top-level
 * node_modules folder, not what it holds) */
export type TarTree = {
  dirs: Array<string>;
  files: Array<{rel: string, data: Buffer, mode: number}>;
  entries: Array<string>;
  manifest: string;
};

// The calls extractArchiveTo makes on its target, with ZipFS's outcome (ZipFS.ts mkdirSync, writeFileSync, chmodSync;
// FakeFS.mkdirpSync); every ZipFS error is a TarUnsupported here
class ZipLike {
  dirs = new Set<PortablePath>([PortablePath.root]);
  files = new Map<PortablePath, {data: Buffer, mode: number}>();

  private abs(p: PortablePath) {
    const a = ppath.resolve(PortablePath.root, p);
    if (a.includes(`\0`))
      throw new TarUnsupported(`NUL in ${a}`);
    return a;
  }

  existsSync(p: PortablePath) {
    const a = this.abs(p);
    return this.dirs.has(a) || this.files.has(a);
  }

  mkdirpSync(p: PortablePath) {
    const a = this.abs(p);
    let sub = PortablePath.root;
    for (const seg of a.split(`/`).filter(s => s !== ``) as Array<Filename>) {
      sub = ppath.join(sub, seg);
      if (this.files.has(sub))
        throw new TarUnsupported(`${sub} is a file and a folder`);
      this.dirs.add(sub);
    }
  }

  mkdirSync(p: PortablePath) {
    const a = this.abs(p);
    if (this.existsSync(a))
      throw new TarUnsupported(`EEXIST ${a}`);
    if (!this.dirs.has(ppath.dirname(a)))
      throw new TarUnsupported(`ENOTDIR ${a}`);
    this.dirs.add(a);
  }

  writeFileSync(p: PortablePath, data: Buffer, opts: {mode?: number} = {}) {
    const a = this.abs(p);
    if (this.dirs.has(a))
      throw new TarUnsupported(`EISDIR ${a}`);
    if (!this.dirs.has(ppath.dirname(a)))
      throw new TarUnsupported(`ENOTDIR ${a}`);
    // ZipFS keeps no group or other write bits; a later entry for the same path replaces content and mode
    this.files.set(a, {data, mode: (opts.mode ?? 0o644) & 0o755});
  }

  symlinkSync(target: PortablePath, p: PortablePath) {
    throw new TarUnsupported(`symlink ${p}`);
  }

  chmodSync() {}
  utimesSync() {}
  lutimesSync() {}
}

// the output in one piece, sized from the gzip trailer (the size mod 2^32; only a hint): one job on the thread pool,
// where 16 KiB pieces each wait for a turn of the event loop, which the planner gives only every few ms
const gunzip = (data: Buffer) => new Promise<Buffer | null>(resolve => {
  const size = data.length >= 18 ? data.readUInt32LE(data.length - 4) : 0;
  const chunkSize = Math.min(Math.max(size + 1, 64 * 1024), 256 * 1024 * 1024);
  zlib.gunzip(data, {chunkSize}, (error, out) => resolve(error ? null : out));
});

/** The files a tarball gives under `prefixPath` with stripComponents 1, as NpmSemverFetcher's conversion makes them */
export async function readTarTree(tgz: Buffer, prefixPath: PortablePath): Promise<TarTree> {
  // gunzipped off the main thread; anything zlib refuses goes to tar's own reading, as in the conversion
  const raw = tgz.length > 2 && tgz[0] === 0x1f && tgz[1] === 0x8b ? (await gunzip(tgz)) ?? tgz : tgz;
  const target = new ZipLike();
  await tgzUtils.extractArchiveTo(raw, target as any, {prefixPath, stripComponents: 1});

  const root = ppath.resolve(PortablePath.root, prefixPath);
  if (!target.dirs.has(root))
    throw new TarUnsupported(`no ${root} folder`);
  const under = `${root}/`;
  // writer.ts extract lists the package's own node_modules but does not go into it
  const keep = (p: PortablePath) => p.startsWith(under) && !p.startsWith(`${under}node_modules/`);
  const tree: TarTree = {dirs: [], files: [], entries: [], manifest: ``};
  for (const d of target.dirs) {
    if (!keep(d))
      continue;
    const rel = d.slice(under.length);
    tree.dirs.push(rel);
    tree.entries.push(rel);
  }
  for (const [p, f] of target.files) {
    if (!keep(p))
      continue;
    const rel = p.slice(under.length);
    tree.files.push({rel, ...f});
    tree.entries.push(rel);
  }
  const manifest = target.files.get(ppath.join(root, `package.json`));
  if (!manifest)
    throw new TarUnsupported(`no package.json`);
  tree.manifest = manifest.data.toString(`utf8`);
  // parents first, for the writer's mkdirs
  tree.dirs.sort((x, y) => x.split(`/`).length - y.split(`/`).length);
  return tree;
}

/** The tree's writes in `count` parts (each file in the least loaded part, by size), each with its own buffer to hand
 * over to a writer; every part makes every folder */
export function partsOf(tree: TarTree, dir: string, count: number): Array<WriteArgs> {
  const loads = new Array(count).fill(0);
  const picks: Array<Array<number>> = Array.from({length: count}, () => []);
  for (let t = 0; t < tree.files.length; t++) {
    let k = 0;
    for (let u = 1; u < count; u++)
      if (loads[u] < loads[k])
        k = u;
    loads[k] += tree.files[t].data.length + 4096;
    picks[k].push(t);
  }
  return picks.map(list => {
    const data = Buffer.allocUnsafeSlow(list.reduce((n, t) => n + tree.files[t].data.length, 0));
    const files: WriteArgs[`files`] = [];
    let at = 0;
    for (const t of list) {
      const f = tree.files[t];
      f.data.copy(data, at);
      files.push([f.rel, at, f.data.length, f.mode]);
      at += f.data.length;
    }
    return {dir, dirs: tree.dirs, files, data};
  });
}
