import {Configuration, nodeUtils}                                              from '@yarnpkg/core';
import {FakeFS, PortablePath, NodeFS, ppath, xfs, npath, constants, statUtils} from '@yarnpkg/fslib';
import {ZipCompression, ZipFS}                                                 from '@yarnpkg/libzip';
import {AsyncLocalStorage}                                                     from 'async_hooks';
import {PassThrough, Readable}                                                 from 'stream';
import * as tar                                                                from 'tar';
import zlib                                                                    from 'zlib';

import {AsyncPool, TaskPool, WorkerPool}                                       from './TaskPool';
import * as miscUtils                                                          from './miscUtils';
import {getContent as getZipWorkerSource}                                      from './worker-zip';

export type ConvertToZipPayload = {
  tmpFile: PortablePath;
  tgz: Buffer | Uint8Array;
  extractBufferOpts: ExtractBufferOptions;
  compressionLevel: ZipCompression;
  /** write only this share of the files (every folder is still made), see convertToZipChunked */
  chunk?: {index: number, count: number};
};

/** a chunk's archive and, for each entry it made, its place in the order a whole conversion adds entries */
export type ChunkResult = {tmpFile: PortablePath, keys: Record<string, number>};

export type ZipWorkerPool = TaskPool<ConvertToZipPayload, PortablePath>;

function createTaskPool(poolMode: string, poolSize: number): ZipWorkerPool {
  switch (poolMode) {
    case `async`:
      return new AsyncPool(convertToZipWorker, {poolSize});

    case `workers`:
      return new WorkerPool(getZipWorkerSource(), {poolSize});

    default: {
      throw new Error(`Assertion failed: Unknown value ${poolMode} for taskPoolMode`);
    }
  }
}

let defaultWorkerPool: ZipWorkerPool | undefined;

export function getDefaultTaskPool() {
  if (typeof defaultWorkerPool === `undefined`)
    defaultWorkerPool = createTaskPool(`workers`, nodeUtils.availableParallelism());

  return defaultWorkerPool;
}

const workerPools = new WeakMap<Configuration, ZipWorkerPool>();

export function getTaskPoolForConfiguration(configuration: Configuration | void): ZipWorkerPool {
  if (typeof configuration === `undefined`)
    return getDefaultTaskPool();

  return miscUtils.getFactoryWithDefault(workerPools, configuration, () => {
    const poolMode = configuration.get(`taskPoolMode`);
    const poolSize = configuration.get(`taskPoolConcurrency`);

    switch (poolMode) {
      case `async`:
        return new AsyncPool(convertToZipWorker, {poolSize});

      case `workers`:
        return new WorkerPool(getZipWorkerSource(), {poolSize});

      default: {
        throw new Error(`Assertion failed: Unknown value ${poolMode} for taskPoolMode`);
      }
    }
  });
}

export async function convertToZipWorker(data: ConvertToZipPayload): Promise<any> {
  const {tmpFile, tgz, compressionLevel, extractBufferOpts, chunk} = data;

  const zipFs = new ZipFS(tmpFile, {create: true, level: compressionLevel, stats: statUtils.makeDefaultStats()});

  // Buffers sent through Node are turned into regular Uint8Arrays
  const tgzBuffer = Buffer.from(tgz.buffer, tgz.byteOffset, tgz.byteLength);
  const keys: Record<string, number> = {};
  await extractArchiveTo(tgzBuffer, zipFs, {...extractBufferOpts, chunk, keys});

  zipFs.saveAndClose();

  return chunk ? {tmpFile, keys} satisfies ChunkResult : tmpFile;
}

// The zip's local records and central directory, as libzip writes them (no zip64, no archive comment)
function zipRecords(buf: Buffer) {
  const eocd = buf.length - 22;
  if (eocd < 0 || buf.readUInt32LE(eocd) !== 0x06054b50)
    throw new Error(`Assertion failed: unexpected zip end record`);
  const n = buf.readUInt16LE(eocd + 10);
  let o = buf.readUInt32LE(eocd + 16);
  const records: Array<{name: string, local: Buffer, central: Buffer}> = [];
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(o) !== 0x02014b50)
      throw new Error(`Assertion failed: unexpected zip central record`);
    const flags = buf.readUInt16LE(o + 8);
    const csize = buf.readUInt32LE(o + 20);
    const nl = buf.readUInt16LE(o + 28);
    const centralLength = 46 + nl + buf.readUInt16LE(o + 30) + buf.readUInt16LE(o + 32);
    const lo = buf.readUInt32LE(o + 42);
    if (buf.readUInt32LE(lo) !== 0x04034b50 || (flags & 0x8) !== 0)
      throw new Error(`Assertion failed: unexpected zip local record`);
    const localLength = 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28) + csize;
    records.push({name: buf.toString(`utf8`, o + 46, o + 46 + nl), local: buf.subarray(lo, lo + localLength), central: buf.subarray(o, o + centralLength)});
    o += centralLength;
  }
  return records;
}

/** The archive a whole conversion makes, from chunk archives that each compressed a share of the files: their
 * entries in the whole conversion's order (a folder every chunk made is taken once) */
async function mergeChunks(chunks: Array<ChunkResult>, tmpFile: PortablePath) {
  const byName = new Map<string, {key: number, local: Buffer, central: Buffer}>();
  for (const {tmpFile: chunkFile, keys} of chunks) {
    let buf: Buffer;
    try {
      buf = await xfs.readFilePromise(chunkFile);
    } catch (error) {
      // libzip writes no file for an archive without entries
      if (error.code === `ENOENT`)
        continue;
      throw error;
    }
    for (const r of zipRecords(buf)) {
      const key = keys[r.name.replace(/\/$/, ``)];
      if (typeof key !== `number`)
        throw new Error(`Assertion failed: no order for ${r.name}`);
      const prev = byName.get(r.name);
      if (prev) {
        if (!r.name.endsWith(`/`) || prev.key !== key || !prev.local.equals(r.local))
          throw new Error(`Assertion failed: ${r.name} in two chunks`);
        continue;
      }
      byName.set(r.name, {key, local: r.local, central: r.central});
    }
  }
  const entries = [...byName.values()].sort((a, b) => a.key - b.key);
  const out: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const e of entries) {
    const central = Buffer.from(e.central);
    central.writeUInt32LE(offset, 42);
    centrals.push(central);
    out.push(e.local);
    offset += e.local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  if (entries.length >= 0xffff || offset + cdSize >= 0xffffffff)
    throw new Error(`Assertion failed: zip64 needed`);
  await xfs.writeFilePromise(tmpFile, Buffer.concat([...out, ...centrals, end]));
}

/** archives made from chunks (their temporary paths), and whether chunking is off (a merged archive that did not
 * match its checksum turns it off for the rest of the run) */
export const zipChunks = {disabled: false, merged: new Set<string>()};
/** false while the cache fetches an archive the lockfile gives no checksum for: a merge could not be checked */
export const zipChunksAllowed = new AsyncLocalStorage<boolean>();

/** How many chunks a conversion goes in: a big archive's files are compressed side by side (NM_ZIP_CHUNK_BYTES sets
 * the tarball size per chunk, 0 turns it off) */
function chunkCountOf(tgz: Buffer, compressionLevel: ZipCompression, configuration?: Configuration) {
  if (zipChunks.disabled || zipChunksAllowed.getStore() === false || compressionLevel === 0 || (configuration && configuration.get(`taskPoolMode`) !== `workers`))
    return 1;
  const per = process.env.NM_ZIP_CHUNK_BYTES !== undefined ? Number(process.env.NM_ZIP_CHUNK_BYTES) : 8 * 1024 * 1024;
  if (!(per > 0))
    return 1;
  const poolSize = configuration?.get(`taskPoolConcurrency`) ?? nodeUtils.availableParallelism();
  return Math.max(1, Math.min(poolSize, Math.floor(tgz.length / per)));
}

/** The tarball's bytes unpacked (on the libuv pool, in 1 MiB steps: zlib's default 16 KiB steps cost a main-thread
 * turn each), straight into memory every worker sees; null: not gzip */
async function sharedTarOf(tgz: Buffer): Promise<Uint8Array | null> {
  if (tgz.length < 18 || tgz[0] !== 0x1f || tgz[1] !== 0x8b)
    return null;
  // the gzip trailer's size of the (last member's) data, mod 2^32: the right size for one member under 4 GiB (capped:
  // the trailer is only a hint, the buffer grows as needed)
  let shared = new Uint8Array(new SharedArrayBuffer(Math.min(tgz.readUInt32LE(tgz.length - 4), 16 * tgz.length)));
  let size = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const gunzip = zlib.createGunzip({chunkSize: 1 << 20});
      gunzip.on(`data`, (part: Buffer) => {
        if (size + part.length > shared.length) {
          const grown = new Uint8Array(new SharedArrayBuffer(Math.max(2 * shared.length, size + part.length)));
          grown.set(shared.subarray(0, size));
          shared = grown;
        }
        shared.set(part, size);
        size += part.length;
      });
      gunzip.on(`error`, reject);
      gunzip.on(`end`, resolve);
      gunzip.end(tgz);
    });
  } catch {
    return null;
  }
  return size === shared.length ? shared : shared.subarray(0, size);
}

/** How many chunks an unpacked tarball goes in (NM_ZIP_CHUNK_RAW_BYTES of files per chunk, up to four per
 * worker); null: as chunkCountOf says */
function rawChunkCountOf(size: number, configuration?: Configuration) {
  const per = process.env.NM_ZIP_CHUNK_RAW_BYTES !== undefined ? Number(process.env.NM_ZIP_CHUNK_RAW_BYTES) : 8 * 1024 * 1024;
  if (!(per > 0))
    return null;
  const poolSize = configuration?.get(`taskPoolConcurrency`) ?? nodeUtils.availableParallelism();
  return Math.max(2, Math.min(4 * poolSize, Math.ceil(size / per)));
}

export interface MakeArchiveFromDirectoryOptions {
  baseFs?: FakeFS<PortablePath>;
  prefixPath?: PortablePath | null;
  compressionLevel?: ZipCompression;
  inMemory?: boolean;
}

export async function makeArchiveFromDirectory(source: PortablePath, {baseFs = new NodeFS(), prefixPath = PortablePath.root, compressionLevel, inMemory = false}: MakeArchiveFromDirectoryOptions = {}): Promise<ZipFS> {
  let zipFs;
  if (inMemory) {
    zipFs = new ZipFS(null, {level: compressionLevel});
  } else {
    const tmpFolder = await xfs.mktempPromise();
    const tmpFile = ppath.join(tmpFolder, `archive.zip`);

    zipFs = new ZipFS(tmpFile, {create: true, level: compressionLevel});
  }

  const target = ppath.resolve(PortablePath.root, prefixPath!);
  await zipFs.copyPromise(target, source, {baseFs, stableTime: true, stableSort: true});

  return zipFs;
}

export interface ExtractBufferOptions {
  prefixPath?: PortablePath;
  stripComponents?: number;
}

interface ExtractChunkOptions {
  chunk?: {index: number, count: number};
  keys?: Record<string, number>;
}

export interface ConvertToZipOptions extends ExtractBufferOptions {
  configuration?: Configuration;
  compressionLevel?: ZipCompression;
  taskPool?: ZipWorkerPool;
}

export async function convertToZip(tgz: Buffer, opts: ConvertToZipOptions = {}) {
  const tmpFolder = await xfs.mktempPromise();
  const tmpFile = ppath.join(tmpFolder, `archive.zip`);

  const compressionLevel = opts.compressionLevel
    ?? opts.configuration?.get(`compressionLevel`)
    ?? `mixed`;

  const extractBufferOpts: ExtractBufferOptions = {
    prefixPath: opts.prefixPath,
    stripComponents: opts.stripComponents,
  };

  const taskPool = opts.taskPool ?? getTaskPoolForConfiguration(opts.configuration);
  let count = chunkCountOf(tgz, compressionLevel, opts.configuration);
  let merged = false;
  if (count > 1) {
    try {
      // the tarball unpacked once (off the main thread) and shared: no chunk unpacks it again, so a chunk costs
      // little more than its share of the files and there can be more chunks than workers (the pool balances them)
      const unpacked = await sharedTarOf(tgz);
      if (unpacked !== null)
        count = rawChunkCountOf(unpacked.length, opts.configuration) ?? count;
      const input = unpacked ?? tgz;
      const chunks = await Promise.all(Array.from({length: count}, (_, index) => {
        return taskPool.run({tmpFile: ppath.join(tmpFolder, `chunk-${index}.zip`), tgz: input, compressionLevel, extractBufferOpts, chunk: {index, count}}, tgz.length) as unknown as Promise<ChunkResult>;
      }));
      await mergeChunks(chunks, tmpFile);
      merged = true;
      zipChunks.merged.add(tmpFile);
    } catch {}
    for (let index = 0; index < count; index++) {
      await xfs.removePromise(ppath.join(tmpFolder, `chunk-${index}.zip`)).catch(() => {});
    }
  }
  // the biggest tarballs first: they are the longest conversions (a chunk counts as its whole tarball, so a chunked
  // archive's chunks start together)
  if (!merged)
    await taskPool.run({tmpFile, tgz, compressionLevel, extractBufferOpts}, tgz.length);

  // the fetchers hand this to the cache, which only takes its path and closes it: read-only, so closing it does not
  // write the whole archive again on the main thread
  return new ZipFS(tmpFile, {level: opts.compressionLevel, readOnly: true});
}

async function * parseTar(tgz: Buffer) {
  const parser = new tar.Parser();

  const passthrough = new PassThrough({objectMode: true, autoDestroy: true, emitClose: true});

  parser.on(`entry`, (entry: tar.ReadEntry) => {
    passthrough.write(entry);
  });

  parser.on(`error`, error => {
    passthrough.destroy(error);
  });

  parser.on(`close`, () => {
    if (!passthrough.destroyed) {
      passthrough.end();
    }
  });

  parser.end(tgz);

  for await (const entry of passthrough) {
    const it = entry as tar.ReadEntry;
    yield it;
    it.resume();
  }
}

export async function extractArchiveTo<T extends FakeFS<PortablePath>>(tgz: Buffer, targetFs: T, {stripComponents = 0, prefixPath = PortablePath.dot, chunk, keys}: ExtractBufferOptions & ExtractChunkOptions = {}): Promise<T> {
  // a chunk: every entry's folders are made, as a whole conversion does, but only the chunk's share of the files
  // (least loaded chunk by size, in tarball order; a path seen again goes to the same chunk); each entry made gets
  // its place in the whole conversion's order
  const loads = chunk ? new Array(chunk.count).fill(0) : null;
  const owner = new Map<string, number>();
  let entryIndex = 0;
  const noteFolders = (p: PortablePath) => {
    if (!keys)
      return undefined;
    const parts = targetFs.resolve(p).split(`/`);
    let sub = 0;
    for (let u = 2; u <= parts.length; ++u) {
      const subPath = parts.slice(0, u).join(`/`) as PortablePath;
      if (!targetFs.existsSync(subPath)) {
        keys[subPath.slice(1)] = entryIndex * 65536 + sub++;
      }
    }
    return sub;
  };
  const mine = (p: PortablePath, size: number) => {
    if (!loads)
      return true;
    let k = owner.get(p);
    if (typeof k === `undefined`) {
      k = 0;
      for (let t = 1; t < loads.length; t++)
        if (loads[t] < loads[k])
          k = t;
      loads[k] += size + 512;
      owner.set(p, k);
    }
    return k === chunk!.index;
  };

  function ignore(entry: tar.ReadEntry) {
    // Disallow absolute paths; might be malicious (ex: /etc/passwd)
    if (entry.path[0] === `/`)
      return true;

    const parts = entry.path.split(/\//g);

    // We also ignore paths that could lead to escaping outside the archive
    if (parts.some((part: string) => part === `..`))
      return true;

    if (parts.length <= stripComponents)
      return true;

    return false;
  }

  for await (const entry of parseTar(tgz)) {
    if (ignore(entry))
      continue;

    const parts = ppath.normalize(npath.toPortablePath(entry.path)).replace(/\/$/, ``).split(/\//g);
    if (parts.length <= stripComponents)
      continue;

    const slicePath = parts.slice(stripComponents).join(`/`) as PortablePath;
    const mappedPath = ppath.join(prefixPath, slicePath);

    let mode = 0o644;

    // If a single executable bit is set, normalize so that all are
    if (entry.type === `Directory` || ((entry.mode ?? 0) & 0o111) !== 0)
      mode |= 0o111;

    // the types below; any other entry is skipped, folders included
    if (entry.type !== `Directory` && entry.type !== `File` && entry.type !== `OldFile` && entry.type !== `SymbolicLink`)
      continue;
    entryIndex++;
    const made = noteFolders(ppath.dirname(mappedPath)) ?? 0;
    // a path written again keeps its first place
    if (keys)
      keys[targetFs.resolve(mappedPath).slice(1)] ??= entryIndex * 65536 + made;
    if (chunk && entry.type !== `Directory` && !mine(targetFs.resolve(mappedPath), entry.size ?? 0)) {
      targetFs.mkdirpSync(ppath.dirname(mappedPath), {chmod: 0o755, utimes: [constants.SAFE_TIME, constants.SAFE_TIME]});
      continue;
    }

    switch (entry.type) {
      case `Directory`: {
        targetFs.mkdirpSync(ppath.dirname(mappedPath), {chmod: 0o755, utimes: [constants.SAFE_TIME, constants.SAFE_TIME]});

        targetFs.mkdirSync(mappedPath, {mode});
        targetFs.utimesSync(mappedPath, constants.SAFE_TIME, constants.SAFE_TIME);
      } break;

      case `OldFile`:
      case `File`: {
        targetFs.mkdirpSync(ppath.dirname(mappedPath), {chmod: 0o755, utimes: [constants.SAFE_TIME, constants.SAFE_TIME]});

        targetFs.writeFileSync(mappedPath, await miscUtils.bufferStream(entry as unknown as Readable), {mode});
        targetFs.utimesSync(mappedPath, constants.SAFE_TIME, constants.SAFE_TIME);
      } break;

      case `SymbolicLink`: {
        targetFs.mkdirpSync(ppath.dirname(mappedPath), {chmod: 0o755, utimes: [constants.SAFE_TIME, constants.SAFE_TIME]});

        targetFs.symlinkSync((entry as any).linkpath, mappedPath);
        targetFs.lutimesSync(mappedPath, constants.SAFE_TIME, constants.SAFE_TIME);
      } break;
    }
  }

  return targetFs;
}
