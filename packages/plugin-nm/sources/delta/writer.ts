// `install --delta`: the write stage's filesystem work, on a few worker threads (as the node-modules linker's
// materializer does for a normal install). Each operation is one synchronous function, the same on the main
// thread and in a worker:
//   - extract: a package's files out of its cache archive into a staging folder (the archive read with the same
//     rules as ZipFS: listings, implicit folders, unix modes, symlinks, stored or deflated entries);
//   - write: a share of a downloaded tarball's files (tarTree.ts) into a staging folder, as extract would;
//   - rm: a folder and everything under it (a symlink goes, its target stays);
//   - clear: a folder's entries except its own node_modules folder (a non-folder goes);
//   - clone: hardlinks of a written package's files, except its own node_modules and `.bin`.

import os         from 'os';
import {Worker}   from 'worker_threads';

/** part: write only this share of the files and links (every folder is still made; see apply.ts readOut) */
export type ExtractArgs = {zipPath: string, prefix: string, dir: string, finalDir: string, part?: {index: number, count: number}};
/** `files`: every entry under the package folder (the archive's own node_modules, not what it holds); `manifest`:
 * package.json's text when it is a regular file in the archive, else null (read through ZipFS then) */
export type ExtractResult = {files: Array<string>, manifest: string | null, ms: number};
/** files: [path under dir, offset in data, length, mode]; every folder in `dirs` is made, parents first */
export type WriteArgs = {dir: string, dirs: Array<string>, files: Array<[string, number, number, number]>, data: Uint8Array};

type Ops = {
  extract: (args: ExtractArgs) => ExtractResult;
  write: (args: WriteArgs) => {ms: number};
  rm: (args: {dir: string}) => null;
  clear: (args: {dir: string}) => null;
  clone: (args: {src: string, dst: string}) => null;
};

// Runs in the workers from its source: it must not reference anything but its parameters
export function writerOps(fs: typeof import('fs'), path: typeof import('path'), zlib: typeof import('zlib')): Ops {
  const S_IFMT = 0o170000;
  const S_IFLNK = 0o120000;
  const ZIP_UNIX = 3;

  // JsZipImpl.readZipSync
  const readEntries = (fd: number, fileSize: number) => {
    if (fileSize < 22)
      throw new Error(`Invalid ZIP file: EOCD not found`);
    let eocdOffset = -1;
    let eocd = Buffer.alloc(22);
    fs.readSync(fd, eocd, 0, 22, fileSize - 22);
    if (eocd.readUInt32LE(0) === 0x06054b50) {
      eocdOffset = 0;
    } else {
      const bufferSize = Math.min(65557, fileSize);
      eocd = Buffer.alloc(bufferSize);
      fs.readSync(fd, eocd, 0, bufferSize, Math.max(0, fileSize - bufferSize));
      for (let i = eocd.length - 4; i >= 0; i--) {
        if (eocd.readUInt32LE(i) === 0x06054b50) {
          eocdOffset = i;
          break;
        }
      }
      if (eocdOffset === -1)
        throw new Error(`Not a zip archive`);
    }
    const totalEntries = eocd.readUInt16LE(eocdOffset + 10);
    const cdSize = eocd.readUInt32LE(eocdOffset + 12);
    const cdOffset = eocd.readUInt32LE(eocdOffset + 16);
    const commentLength = eocd.readUInt16LE(eocdOffset + 20);
    if (eocdOffset + commentLength + 22 > eocd.length)
      throw new Error(`Zip archive inconsistent`);
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
      throw new Error(`Zip 64 is not supported`);
    if (cdSize > fileSize || totalEntries > cdSize / 46)
      throw new Error(`Zip archive inconsistent`);
    const cd = Buffer.alloc(cdSize);
    if (fs.readSync(fd, cd, 0, cd.length, cdOffset) !== cd.length)
      throw new Error(`Zip archive inconsistent`);
    const entries: Array<{name: string, os: number, method: number, compressedSize: number, size: number, attrs: number, offset: number, symlink: boolean}> = [];
    let offset = 0;
    let sumCompressed = 0;
    for (let index = 0; index < totalEntries; index++) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50)
        throw new Error(`Zip archive inconsistent`);
      const os = cd.readUInt16LE(offset + 4) >>> 8;
      if ((cd.readUInt16LE(offset + 8) & 0x0001) !== 0)
        throw new Error(`Encrypted zip files are not supported`);
      const method = cd.readUInt16LE(offset + 10);
      const nameLength = cd.readUInt16LE(offset + 28);
      const extraLength = cd.readUInt16LE(offset + 30);
      const entryCommentLength = cd.readUInt16LE(offset + 32);
      const name = cd.toString(`utf8`, offset + 46, offset + 46 + nameLength).replaceAll(`\0`, ` `);
      const compressedSize = cd.readUInt32LE(offset + 20);
      const attrs = cd.readUInt32LE(offset + 38);
      entries.push({name, os, method, compressedSize, size: cd.readUInt32LE(offset + 24), attrs, offset: cd.readUInt32LE(offset + 42), symlink: os === ZIP_UNIX && ((attrs >>> 16) & S_IFMT) === S_IFLNK});
      sumCompressed += compressedSize;
      offset += 46 + nameLength + extraLength + entryCommentLength;
    }
    if (sumCompressed > fileSize || offset !== cd.length)
      throw new Error(`Zip archive inconsistent`);
    return entries;
  };

  // the package's files as ZipFS gives them (P1's extract in apply.ts, over readdirSync/readFileSync/lstatSync/readlinkSync)
  const extract = ({zipPath, prefix, dir, finalDir, part}: ExtractArgs): ExtractResult => {
    const start = Date.now();
    const fd = fs.openSync(zipPath, `r`);
    try {
      const fileSize = fs.fstatSync(fd).size;
      const entries = readEntries(fd, fileSize);
      const byPath = new Map<string, number>();
      const listings = new Map<string, Set<string>>([[`/`, new Set()]]);
      const registerListing = (p: string): Set<string> => {
        let listing = listings.get(p);
        if (listing)
          return listing;
        registerListing(path.posix.dirname(p)).add(path.posix.basename(p));
        listing = new Set();
        listings.set(p, listing);
        return listing;
      };
      let symlinkCount = 0;
      for (let t = 0; t < entries.length; t++) {
        if (entries[t].symlink)
          symlinkCount++;
        const raw = entries[t].name;
        if (path.posix.isAbsolute(raw))
          continue;
        const p = path.posix.resolve(`/`, raw);
        registerListing(path.posix.dirname(p)).add(path.posix.basename(p));
        byPath.set(p, t);
        if (raw.endsWith(`/`))
          registerListing(p);
      }
      // the whole archive in one read (not two reads per entry); a part reads only the entries it writes, as each
      // part of a big archive would read all of it otherwise
      const whole = part ? null : fs.readFileSync(fd);
      const header = Buffer.alloc(30);
      const readAt = (length: number, position: number) => {
        const out = Buffer.allocUnsafe(length);
        for (let n = 0; n < length;) {
          const r = fs.readSync(fd, out, n, length - n, position + n);
          if (r === 0)
            throw new Error(`Invalid ZIP file`);
          n += r;
        }
        return out;
      };
      const read = (t: number) => {
        const e = entries[t];
        if (e.offset + 30 > fileSize)
          throw new Error(`Invalid ZIP file`);
        let local = header;
        if (whole !== null)
          local = whole.subarray(e.offset, e.offset + 30);
        else if (fs.readSync(fd, header, 0, 30, e.offset) !== 30)
          throw new Error(`Invalid ZIP file`);
        const start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (start + e.compressedSize > fileSize)
          throw new Error(`Invalid ZIP file`);
        const data = whole !== null ? whole.subarray(start, start + e.compressedSize) : readAt(e.compressedSize, start);
        if (e.method === 0)
          return data;
        if (e.method === 8)
          return zlib.inflateRawSync(data);
        throw new Error(`Unsupported compression method: ${e.method}`);
      };
      const root = path.posix.resolve(`/`, prefix);
      if (!listings.has(root))
        throw new Error(`ENOTDIR or ENOENT: scandir '${root}'`);
      const files: Array<string> = [];
      let manifest: string | null = null;
      // a part takes the files the least loaded part has (by size, in the order they are visited), as every part
      // works it out the same way
      const loads = part ? new Array(part.count).fill(0) : null;
      const mine = (size: number) => {
        if (!loads)
          return true;
        let k = 0;
        for (let u = 1; u < loads.length; u++)
          if (loads[u] < loads[k])
            k = u;
        loads[k] += size + 4096;
        return k === part!.index;
      };
      fs.mkdirSync(dir, {recursive: true});
      const visit = (rel: string) => {
        const srcDir = path.posix.join(root, rel);
        for (const name of listings.get(srcDir)!) {
          const relEntry = path.posix.join(rel, name);
          files.push(relEntry);
          const src = path.posix.join(srcDir, name);
          const dst = path.join(dir, relEntry);
          if (listings.has(src)) {
            fs.mkdirSync(dst, {recursive: true});
            if (relEntry !== `node_modules`)
              visit(relEntry);
            continue;
          }
          const t = byPath.get(src)!;
          const e = entries[t];
          if (!mine(e.size))
            continue;
          if (symlinkCount !== 0 && e.symlink) {
            const finalDirname = path.dirname(path.join(finalDir, relEntry));
            fs.symlinkSync(path.relative(finalDirname, path.resolve(finalDirname, read(t).toString())), dst);
          } else {
            const data = read(t);
            // the same default mode as writeFileSync, then the archive's when it is not 0644
            const mode = (e.os === ZIP_UNIX ? e.attrs >>> 16 : 0o644) & 0o777;
            fs.writeFileSync(dst, data);
            if (mode !== 0o644)
              fs.chmodSync(dst, mode);
            if (relEntry === `package.json`) {
              manifest = data.toString(`utf8`);
            }
          }
        }
      };
      visit(`.`);
      return {files, manifest, ms: Date.now() - start};
    } finally {
      fs.closeSync(fd);
    }
  };

  const write = ({dir, dirs, files, data}: WriteArgs) => {
    const start = Date.now();
    fs.mkdirSync(dir, {recursive: true});
    for (const d of dirs)
      fs.mkdirSync(path.join(dir, d), {recursive: true});
    for (const [rel, offset, length, mode] of files) {
      const dst = path.join(dir, rel);
      // as extract: the same default mode as writeFileSync, then the archive's when it is not 0644
      fs.writeFileSync(dst, data.subarray(offset, offset + length));
      if (mode !== 0o644)
        fs.chmodSync(dst, mode);
    }
    return {ms: Date.now() - start};
  };

  const rm = ({dir}: {dir: string}) => {
    fs.rmSync(dir, {recursive: true, force: true});
    return null;
  };

  const clear = ({dir}: {dir: string}) => {
    let entries: Array<import('fs').Dirent>;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) {
        fs.unlinkSync(dir);
        return null;
      }
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === `ENOENT`)
        return null;
      throw e;
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name === `node_modules`)
        continue;
      fs.rmSync(path.join(dir, e.name), {recursive: true, force: true});
    }
    return null;
  };

  const cloneInto = (src: string, dst: string, inner: boolean) => {
    if (!inner)
      fs.mkdirSync(dst, {recursive: true});
    for (const e of fs.readdirSync(src, {withFileTypes: true})) {
      if (!inner && e.name === `.bin`)
        continue;
      const s = path.join(src, e.name);
      const d = path.join(dst, e.name);
      if (e.isDirectory()) {
        if (e.name !== `node_modules` || inner) {
          fs.mkdirSync(d, {recursive: true});
          cloneInto(s, d, true);
        }
      } else {
        fs.linkSync(s, d);
      }
    }
  };
  const clone = ({src, dst}: {src: string, dst: string}) => {
    cloneInto(src, dst, false);
    return null;
  };

  return {extract, write, rm, clear, clone};
}

type Pending = {resolve: (value: any) => void, reject: (error: Error) => void};

/**
 * The operations on `size` workers (started on first use), or on the main thread when `size` is 0. Every call
 * resolves or rejects; a worker that dies fails what it held and gets nothing more.
 */
export class WriterPool {
  private readonly workers: Array<{worker: Worker, pending: Map<number, Pending>, error: Error | null}> = [];
  private nextId = 0;
  private inline: Ops | null = null;

  /** NM_DELTA_WRITERS overrides the size (0: the main thread); by default up to 8 workers, as the materializer */
  static create() {
    const fromEnv = Number(process.env.NM_DELTA_WRITERS);
    const size = Number.isInteger(fromEnv) && fromEnv >= 0 && process.env.NM_DELTA_WRITERS !== `` ? fromEnv : Math.min(8, os.availableParallelism?.() ?? os.cpus().length);
    return new WriterPool(size < 2 ? 0 : size);
  }

  private constructor(public readonly size: number) {
  }

  private start() {
    const source = `const ops = (${writerOps.toString()})(require('fs'), require('path'), require('zlib'));
const port = require('worker_threads').parentPort;
port.on('message', ({id, op, args}) => {
  let response;
  try {
    response = {id, result: ops[op](args)};
  } catch (error) {
    response = {id, error: {message: String(error && error.message || error), code: error && error.code}};
  }
  port.postMessage(response);
});`;
    for (let t = 0; t < this.size; t++) {
      const worker = new Worker(source, {eval: true});
      const slot: WriterPool[`workers`][number] = {worker, pending: new Map(), error: null};
      worker.on(`message`, ({id, result, error}: {id: number, result?: any, error?: {message: string, code?: string}}) => {
        const p = slot.pending.get(id);
        if (!p)
          return;
        slot.pending.delete(id);
        if (error) {
          p.reject(Object.assign(new Error(error.message), {code: error.code}));
        } else {
          p.resolve(result);
        }
      });
      const onCrash = (error: Error) => {
        slot.error ??= error;
        for (const p of slot.pending.values())
          p.reject(slot.error);
        slot.pending.clear();
      };
      worker.on(`error`, onCrash);
      worker.on(`exit`, code => onCrash(new Error(`delta writer worker exited unexpectedly (code ${code})`)));
      this.workers.push(slot);
    }
  }

  run(op: `extract`, args: ExtractArgs): Promise<ExtractResult>;
  run(op: `write`, args: WriteArgs, transfer?: Array<ArrayBuffer>): Promise<{ms: number}>;
  run(op: `rm` | `clear`, args: {dir: string}): Promise<null>;
  run(op: `clone`, args: {src: string, dst: string}): Promise<null>;
  run(op: keyof Ops, args: any, transfer?: Array<ArrayBuffer>): Promise<any> {
    if (this.size === 0) {
      this.inline ??= writerOps(require(`fs`), require(`path`), require(`zlib`));
      try {
        return Promise.resolve((this.inline as any)[op](args));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (this.workers.length === 0)
      this.start();
    let slot: WriterPool[`workers`][number] | null = null;
    for (const candidate of this.workers)
      if (candidate.error === null && (slot === null || candidate.pending.size < slot.pending.size))
        slot = candidate;
    if (slot === null)
      return Promise.reject(this.workers[0].error);
    const id = this.nextId++;
    const target = slot;
    return new Promise((resolve, reject) => {
      target.pending.set(id, {resolve, reject});
      try {
        target.worker.postMessage({id, op, args}, transfer);
      } catch (error) {
        target.pending.delete(id);
        reject(error);
      }
    });
  }

  async destroy() {
    await Promise.all(this.workers.map(({worker}) => {
      worker.removeAllListeners(`exit`);
      return worker.terminate();
    }));
  }
}

/** Runs every task, then throws the first failure in task order (nothing is left running) */
export async function runAll(tasks: Array<() => Promise<unknown>>) {
  const results = await Promise.allSettled(tasks.map(task => task()));
  for (const r of results) {
    if (r.status === `rejected`) {
      throw r.reason;
    }
  }
}
