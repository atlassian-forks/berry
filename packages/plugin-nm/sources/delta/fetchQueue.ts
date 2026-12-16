// install --delta: Yarn's fetches of the archives a run writes, in the order that ends them soonest. The planner's head
// start (planner/headStart.ts) queues the archives the run likely writes while the planner works, and their downloads
// start; apply.ts then narrows the queue to the archives it writes, and takes each fetch's outcome.
//
// Each fetch is Yarn's own, the call a normal install's fetch step makes: the download (Yarn's httpUtils.get keeps
// each response by URL for the rest of the process, so the download started here is the one the fetch takes), the
// conversion in Yarn's worker pool, the check against the lockfile checksum, the cache. A conversion takes one worker
// for as long as it takes, and the largest archive's (tens of MB for some packages) decides when the fetches end, so
// the largest go first: by the size expected (the archive in the cache of A's version), or the size downloaded when
// that is larger (a package with no archive at A is expected at the median), and for an archive Yarn does not download
// (in the cache, or not from the npm registry) by the size expected. The largest goes first once downloaded; while it
// is still downloading, one slot is kept for it (when there are two or more). At most `slots` fetches are under way,
// so the worker pool's own queue (first come, first served) keeps this order.
//
// An archive with a lockfile integrity (the direct route's) takes a slot of the same queue, but instead of Yarn's fetch
// its download is checked against the integrity and read into a stored archive (storedArchive.ts prepareArchive), which
// apply.ts takes (takeStored): Yarn's fetch, the conversion at the project's compression level, would be work it does
// not use.

import {ThrowReport, structUtils} from '@yarnpkg/core';
import {npath, xfs, ppath, PortablePath} from '@yarnpkg/fslib';
import fs                         from 'fs';
import {Worker, workerData, parentPort} from 'worker_threads';

import type {FetchContext}        from './apply';
import {Prepared, prepareArchive, openStoredArchive} from './storedArchive';

/** Downloads under way at once, as Yarn's fetch step runs its fetches (FETCHER_CONCURRENCY) */
const DOWNLOADS = 32;

/** The package Yarn's fetcher takes for an npm resolution, as apply.ts's writeDelta makes it */
export const npmPackageOf = (resolution: string) => ({
  ...structUtils.parseLocator(resolution),
  version: null,
  languageName: `node`,
  linkType: `HARD`,
  conditions: null,
  dependencies: new Map(),
  peerDependencies: new Map(),
  dependenciesMeta: new Map(),
  peerDependenciesMeta: new Map(),
  bin: new Map(),
});

/** The URL Yarn's fetcher downloads for a package (null: an archive in the cache or its mirror, which it does not
 * download, or a package the npm fetchers do not fetch) */
export function downloadUrlOf(npmModule: any, ctx: FetchContext, pkg: any, checksum: string | null): string | null {
  const cachePath = ctx.cache.getLocatorPath(pkg, checksum);
  if (cachePath !== null && (ctx.cache.markedFiles?.has(cachePath) || fs.existsSync(npath.fromPortablePath(cachePath))))
    return null;
  const mirrorPath = ctx.cache.getLocatorMirrorPath(pkg);
  if (mirrorPath !== null && fs.existsSync(npath.fromPortablePath(mirrorPath)))
    return null;
  // the fetcher Yarn picks: NpmSemverFetcher downloads the registry's path, NpmHttpFetcher the lockfile's __archiveUrl
  const fetchers: Array<any> | undefined = (ctx.fetcher as any).fetchers;
  const chosen = fetchers?.find(f => f.supports(pkg, {project: ctx.project, fetcher: ctx.fetcher}));
  if (chosen instanceof npmModule.NpmSemverFetcher)
    return npmModule.NpmSemverFetcher.getLocatorUrl(pkg) as string;
  const archiveUrl = structUtils.parseRange(pkg.reference).params?.__archiveUrl;
  if (chosen instanceof npmModule.NpmHttpFetcher && typeof archiveUrl === `string`)
    return archiveUrl;
  return null;
}

/** Yarn's request for `url`, as the npm fetchers make it (the response is kept by URL, whatever the options) */
export const downloadOf = (npmModule: any, ctx: FetchContext, pkg: any, url: string): Promise<Buffer> =>
  npmModule.npmHttpUtils.get(url, {customErrorMessage: npmModule.npmHttpUtils.customPackageError, configuration: ctx.configuration, ident: pkg});

/** The npm plugin's download and fetchers, as the fetch uses them (null: a build without them) */
export function npmModuleOf(plugins: any) {
  const npmModule = plugins?.modules?.get?.(`@yarnpkg/plugin-npm`);
  if (typeof npmModule?.npmHttpUtils?.get !== `function` || typeof npmModule?.NpmSemverFetcher !== `function` || typeof npmModule?.NpmHttpFetcher !== `function`)
    return null;
  return npmModule;
}

type Item = {
  resolution: string;
  pkg: any;
  checksum: string | null;
  /** the expected size of its archive, or the size downloaded when that is larger */
  size: number;
  /** what Yarn downloads first (null: nothing) */
  url: string | null;
  state: `queued` | `downloading` | `ready` | `fetching` | `done`;
  /** apply.ts took its outcome */
  taken: boolean;
  /** queued by the head start, before apply.ts narrowed the queue */
  early: boolean;
  /** its download or fetch started before apply.ts narrowed the queue */
  startedEarly: boolean;
  /** dropped (narrow, stop) while its download was under way: the request goes on, without its download slot */
  dropped: boolean;
  /** `fetch`: Yarn's fetch, whose outcome is the fetcher's result; `store`: the check of the download against
   * `integrity` and its reading into a stored archive, whose outcome is a Prepared (storedArchive.ts) */
  kind: `fetch` | `store`;
  integrity: string | null;
  project: () => Promise<any>;
  outcome: Promise<any>;
  settle: {resolve: (value: any) => void, reject: (error: unknown) => void};
};

export type FetchOptions = {
  /** the project the fetcher gets (an `exec:` package's generator needs the whole project) */
  project?: () => Promise<any>;
  /** an npm resolution: its archive is downloaded first, when Yarn downloads it */
  npm?: boolean;
};

export class FetchQueue {
  private readonly items = new Map<string, Item>();
  /** the items whose fetch has not started (what pump looks at) */
  private readonly open = new Set<Item>();
  private downloading = 0;
  private fetching = 0;
  private stopped = false;
  private narrowed = false;
  private serial = 0;
  private pumpQueued = false;
  private remote?: Worker;
  private remoteJobs = new Map<string, {i: number, integrity: string, taken: boolean, result: Promise<Prepared | null>}>();
  private flags?: Int32Array;
  private metrics?: Record<string, number>;
  private workerIds = new Map<string, number>();

  offload(cwd: string, candidates: Array<{resolution: string, checksum: string | null, integrity: string, size: number}>, counts: Record<string, number>, timings: Record<string, number>) {
    if (this.remote || this.stopped || this.narrowed || !this.npm || process.platform !== `linux` || !process.argv[1]?.endsWith(`.cjs`))
      return;
    const jobs = candidates.filter(j => downloadUrlOf(this.npm, this.ctx, npmPackageOf(j.resolution), j.checksum) !== null);
    if (jobs.length < DOWNLOADS)
      return;
    const afmArchiveRoot = xfs.mktempSync();
    const flags = new Int32Array(new SharedArrayBuffer(jobs.length * 4));
    const start = Date.now();
    const worker = new Worker(process.argv[1], {execArgv: [], workerData: {afmArchiveQueue: true, afmArchiveRoot, cwd, jobs, flags, slots: this.slots}});
    this.remote = worker;
    this.flags = flags;
    this.metrics = counts;
    counts.workerQueued = jobs.length;
    counts.workerTaken = 0;
    counts.workerFallbacks = 0;
    const waiting = new Map<number, (v: Prepared | null) => void>();
    for (const [i, j] of jobs.entries()) {
      const result = new Promise<Prepared | null>(resolve => waiting.set(i, resolve));
      this.remoteJobs.set(this.keyOf(j.resolution, j.checksum), {i, integrity: j.integrity, taken: false, result});
    }
    const fail = () => {
      if (waiting.size)
        counts.workerAbandoned = waiting.size;
      for (const done of waiting.values())
        done(null);
      waiting.clear();
    };
    worker.on('messageerror', fail);
    worker.on('error', fail);
    worker.on('exit', fail);
    worker.on('message', msg => {
      if (msg.failed) {
        fail();
        return;
      }
      if (msg.ready) {
        timings.workerStartMs = msg.ready - start;
        return;
      }
      const done = waiting.get(msg.i);
      if (!done)
        return;
      const job = jobs[msg.i];
      const {prepared, folder} = msg;
      if (prepared && (!folder || ppath.dirname(folder as PortablePath) === afmArchiveRoot)) {
        const archive = folder ? openStoredArchive(folder, npmPackageOf(job.resolution)) : null;
        done({...prepared, archive});
      } else {
        done(null);
      }
      waiting.delete(msg.i);
      timings.workerLastMs = Math.max(timings.workerLastMs ?? 0, msg.finished - start);
      this.lastDownloadAt = Math.max(this.lastDownloadAt, msg.lastDownloadAt);
    });
  }

  private snapshot() {
    if (!this.flags || !this.metrics || this.metrics.workerReadyEarly !== undefined)
      return;
    let ready = 0;
    for (let i = 0; i < this.flags.length; i++) {
      const state = Atomics.load(this.flags, i);
      if (state >= 1) this.earlyDownloads++;
      if (state >= 2) this.earlyStores++;
      if (state >= 3) ready++;
    }
    this.metrics.workerReadyEarly = ready;
  }

  registerWorkerItem(resolution: string, i: number) {
    this.workerIds.set(resolution, i);
  }

  private signal(item: Item, state: number) {
    const i = this.workerIds.get(item.resolution);
    if (i !== undefined)
      Atomics.store(workerData.flags, i, state);
  }
  /** the downloads started before apply.ts narrowed the queue, those of them that failed, and the head start's
   * fetches (counts) */
  earlyDownloads = 0;
  earlyDownloadsFailed = 0;
  earlyFetches = 0;
  earlyFetched = 0;
  earlyFailed = 0;
  /** the stored archives started before apply.ts narrowed the queue, and those of the head start's apply.ts takes
   * (counts) */
  earlyStores = 0;
  earlyStoresTaken = 0;
  /** the head start's fetches under way or done when apply.ts narrowed the queue that it does not write (counts) */
  earlyUnused = 0;
  downloadsFailed = 0;
  lastDownloadAt = 0;
  lastFetchAt = 0;

  /** `fetchEarly`: (the head start) Yarn's fetch of a downloaded archive starts before apply.ts narrows the queue too,
   * not only its download */
  constructor(private readonly ctx: FetchContext, private readonly npm: any | null, private slots: number, private readonly opts: {fetchEarly?: boolean} = {}) {}

  /** (the head start) Queues Yarn's fetch of an npm resolution's package with this lockfile checksum, unless it is
   * queued already or apply.ts narrowed the queue; `expected`: its archive's expected size; `integrity`: its lockfile
   * integrity, which makes it a stored archive when Yarn downloads it (Item kind). Nothing starts before the caller's
   * turn ends: the archives it queues in one go start largest first */
  add(resolution: string, pkg: any, checksum: string | null, expected: number, {integrity = null}: {integrity?: string | null} = {}) {
    if (this.remoteJobs.has(this.keyOf(resolution, checksum)))
      return;
    if (!this.stopped && !this.narrowed && !this.items.has(this.keyOf(resolution, checksum))) {
      this.queue(this.keyOf(resolution, checksum), resolution, pkg, checksum, expected, {npm: true}, false, integrity);
      if (!this.pumpQueued) {
        this.pumpQueued = true;
        queueMicrotask(() => {
          this.pumpQueued = false;
          this.pump();
        });
      }
    }
  }

  /** (apply.ts) The outcome of Yarn's fetch of `pkg` with this lockfile checksum: the head start's, when it queued it
   * and no one took it, else a fetch queued now. The fetcher's result is the caller's to release */
  get(resolution: string, pkg: any, checksum: string | null, expected: number, opts: FetchOptions = {}): Promise<any> {
    const key = this.keyOf(resolution, checksum);
    let item = this.items.get(key);
    // the head start's stored archive of it, and apply.ts takes Yarn's fetch of it after all (the zip route): one not
    // started is a fetch now, the stored archive of one started is removed
    if (item !== undefined && item.kind === `store` && !item.taken) {
      if (item.state === `fetching` || item.state === `done`) {
        this.discard(item);
      } else {
        item.kind = `fetch`;
      }
    }
    if (item === undefined || item.taken)
      item = this.queue(item === undefined ? key : `${key}\0${this.serial++}`, resolution, pkg, checksum, expected, opts);
    item.taken = true;
    return item.outcome;
  }

  /** (apply.ts) The stored archive of the tarball of `pkg` with this lockfile checksum, checked against `integrity`
   * (Item kind `store`): the head start's, when it queued it and no one took it, else one queued now. The stored
   * archive is the caller's to release. A promise of null: Yarn wouldn't download the tarball (it is in the cache or
   * its mirror); a rejection: the download failed */
  takeStored(resolution: string, pkg: any, checksum: string | null, expected: number, integrity: string): Promise<Prepared | null> {
    const key = this.keyOf(resolution, checksum);
    let item = this.items.get(key);
    const remote = this.remoteJobs.get(key);
    if (remote && !remote.taken && remote.integrity === integrity) {
      remote.taken = true;
      this.earlyStoresTaken++;
      return remote.result.then(result => {
        if (result !== null) {
          this.metrics!.workerTaken++;
          return result;
        }
        this.metrics!.workerFallbacks++;
        return this.takeStored(resolution, pkg, checksum, expected, integrity);
      });
    }
    if (item === undefined || item.taken || item.kind !== 'store') {
      let url: string | null = null;
      try {
        url = this.npm !== null ? downloadUrlOf(this.npm, this.ctx, pkg, checksum) : null;
      } catch {}
      if (url === null)
        return Promise.resolve(null);

      item = this.queue(item === undefined ? key : `${key}\0${this.serial++}`, resolution, pkg, checksum, expected, {npm: true}, true, integrity);
    } else if (item.early) {
      this.earlyStoresTaken++;
    }
    item.taken = true;
    return item.outcome;
  }

  /** Whether the head start started this resolution's download or fetch (counts) */
  startedEarly(resolution: string, checksum: string | null) {
    const remote = this.remoteJobs.get(this.keyOf(resolution, checksum));
    if (remote && this.flags)
      return Atomics.load(this.flags, remote.i) > 0;
    return this.items.get(this.keyOf(resolution, checksum))?.startedEarly === true;
  }

  /** From now on only these resolutions start, on this many slots: the head start's others are dropped unless their
   * fetch is under way (a download under way goes on, without its slot) */
  narrow(keep: Set<string>, slots: number) {
    this.snapshot();
    this.narrowed = true;
    this.slots = slots;
    for (const [key, item] of this.items) {
      if (item.taken)
        continue;
      // apply.ts takes Yarn's fetch of it (the zip route, get): one not started is a fetch now
      if (keep.has(item.resolution)) {
        if (item.kind === `store` && item.state !== `fetching` && item.state !== `done`)
          item.kind = `fetch`;

        continue;
      }
      if (item.state !== `fetching` && item.state !== `done`) {
        this.drop(key, item);
      } else if (item.kind === `store`) {
        this.discard(item);
      } else {
        this.earlyUnused++;
      }
    }
    this.pump();
  }

  /** The head start's fetches no one took and that are not under way are dropped, and it queues no more (the run
   * stopped, or applies without them); what is under way goes on (a download, without its slot) */
  stop() {
    this.snapshot();
    if (this.remote) {
      void this.remote.terminate();
      this.remote = undefined;
    }
    this.stopped = true;
    for (const [key, item] of this.items) {
      if (item.taken)
        continue;
      if (item.state !== `fetching` && item.state !== `done`) {
        this.drop(key, item);
      } else if (item.kind === `store`) {
        this.discard(item);
      }
    }
  }

  /** a request under way cannot be cancelled: it goes on, but no longer holds a download slot that the archives
   * still wanted wait for */
  private drop(key: string, item: Item) {
    this.items.delete(key);
    this.open.delete(item);
    if (item.state === `downloading`) {
      item.dropped = true;
      this.downloading--;
    }
  }

  /** a stored archive no one takes: removed once made (it is taken, so that no one does) */
  private discard(item: Item) {
    item.taken = true;
    item.outcome.then((prepared: Prepared | null) => prepared?.archive?.release(), () => {});
  }

  /** a download or fetch is under way: each goes on only in turns of the main thread */
  get busy() {
    return this.downloading > 0 || this.fetching > 0;
  }

  /** what is under way and what waits (counts) */
  get state() {
    let waiting = 0;
    for (const item of this.items.values()) {
      if (item.state === `queued` || item.state === `ready`) {
        waiting++;
      }
    }
    return {fetching: this.fetching, downloading: this.downloading, waiting};
  }

  private keyOf(resolution: string, checksum: string | null) {
    return `${resolution}\0${checksum ?? ``}`;
  }

  private queue(key: string, resolution: string, pkg: any, checksum: string | null, expected: number, {project = async () => this.ctx.project, npm = false}: FetchOptions, pump = true, integrity: string | null = null): Item {
    let url: string | null = null;
    try {
      url = npm && this.npm !== null ? downloadUrlOf(this.npm, this.ctx, pkg, checksum) : null;
    } catch {}
    let settle!: Item[`settle`];
    const outcome = new Promise<any>((resolve, reject) => settle = {resolve, reject});
    outcome.catch(() => {});
    // (only one Yarn downloads is a stored archive: one in the cache or its mirror is the zip route's)
    const kind = integrity !== null && url !== null ? `store` : `fetch`;
    const item: Item = {resolution, pkg, checksum, size: expected, url, state: url !== null ? `queued` : `ready`, taken: false, early: !this.narrowed, startedEarly: false, dropped: false, kind, integrity, project, outcome, settle};
    this.items.set(key, item);
    this.open.add(item);
    if (pump)
      this.pump();
    return item;
  }

  private pump() {
    // downloads, largest expected first
    while (this.downloading < DOWNLOADS) {
      let next: Item | null = null;
      for (const item of this.open)
        if (item.state === `queued` && (next === null || item.size > next.size))
          next = item;
      if (next === null)
        break;
      this.download(next);
    }
    // fetches and stored archives, largest first once downloaded; a slot kept for the largest while it downloads, when
    // there are two or more (before apply.ts narrows the queue, only with fetchEarly)
    while (this.fetching < this.slots && (this.narrowed || this.opts.fetchEarly === true)) {
      let largest: Item | null = null;
      let ready: Item | null = null;
      for (const item of this.open) {
        if (largest === null || item.size > largest.size)
          largest = item;
        if (item.state === `ready` && (ready === null || item.size > ready.size)) {
          ready = item;
        }
      }
      if (ready === null || (ready !== largest && this.slots > 1 && this.fetching >= this.slots - 1))
        break;
      if (ready.kind === `store`) {
        this.store(ready);
      } else {
        this.fetch(ready);
      }
    }
  }

  private download(item: Item) {
    this.signal(item, 1);
    item.state = `downloading`;
    item.startedEarly ||= !this.narrowed;
    const early = !this.narrowed;
    if (early)
      this.earlyDownloads++;
    this.downloading++;
    downloadOf(this.npm, this.ctx, item.pkg, item.url!).then(body => {
      this.lastDownloadAt = Date.now();
      item.size = Math.max(item.size, body.length);
    }, () => {
      if (early)
        this.earlyDownloadsFailed++;
      // fetched first: Yarn's fetch then fails with Yarn's own error (the same request's), or makes its own retry,
      // without waiting for a slot behind the conversions
      this.downloadsFailed++;
      item.size = Infinity;
    }).finally(() => {
      if (item.dropped)
        return;
      item.state = `ready`;
      this.downloading--;
      this.pump();
    });
  }

  /** the download (the request already made: Yarn's httpUtils.get keeps each response by URL; then without %2f, as
   * NpmSemverFetcher downloads it) checked against the lockfile integrity, and read into a stored archive in Yarn's
   * worker pool (storedArchive.ts prepareArchive) */
  private store(item: Item) {
    this.signal(item, 2);
    item.state = `fetching`;
    this.open.delete(item);
    item.startedEarly ||= !this.narrowed;
    this.fetching++;
    if (!this.narrowed)
      this.earlyStores++;
    (async () => {
      let tgz: Buffer;
      try {
        tgz = await downloadOf(this.npm, this.ctx, item.pkg, item.url!);
      } catch (error) {
        if (typeof structUtils.parseRange(item.pkg.reference).params?.__archiveUrl === `string`)
          throw error;
        tgz = await downloadOf(this.npm, this.ctx, item.pkg, item.url!.replace(/%2f/g, `/`));
      }
      return await prepareArchive(this.ctx.configuration, item.pkg, tgz, item.integrity!);
    })().then(item.settle.resolve, item.settle.reject).finally(() => {
      item.state = `done`;
      this.fetching--;
      this.pump();
    });
  }

  private fetch(item: Item) {
    item.state = `fetching`;
    this.open.delete(item);
    item.startedEarly ||= !this.narrowed;
    this.fetching++;
    const early = !this.narrowed;
    if (early)
      this.earlyFetches++;
    const checksums = new Map(item.checksum !== null ? [[item.pkg.locatorHash, item.checksum]] : []);
    (async () => {
      const project = await item.project();
      return await this.ctx.fetcher.fetch(item.pkg, {checksums, project, cache: this.ctx.cache, fetcher: this.ctx.fetcher, report: new ThrowReport(), cacheOptions: {}});
    })().then(result => {
      this.lastFetchAt = Date.now();
      if (early)
        this.earlyFetched++;
      item.settle.resolve(result);
    }, error => {
      if (early)
        this.earlyFailed++;
      item.settle.reject(error);
    }).finally(() => {
      item.state = `done`;
      this.fetching--;
      this.pump();
    });
  }
}

export async function runArchiveWorker(plugins: any) {
  const {cwd, jobs, slots, flags} = workerData;
  const ctx = await require('./apply').makeFetchContext(cwd, plugins);
  const queue = new FetchQueue(ctx, npmModuleOf(plugins), slots, {fetchEarly: true});
  parentPort!.postMessage({ready: Date.now()});
  for (const [i, job] of jobs.entries()) {
    const {resolution, checksum, integrity, size} = job;
    const pkg = npmPackageOf(resolution);
    queue.registerWorkerItem(resolution, i);
    if (downloadUrlOf(npmModuleOf(plugins), ctx, pkg, checksum) === null) {
      parentPort!.postMessage({i, finished: Date.now(), lastDownloadAt: queue.lastDownloadAt});
      continue;
    }
    queue.add(resolution, pkg, checksum, size, {integrity});
    void queue.takeStored(resolution, pkg, checksum, size, integrity).then(value => {
      const folder = value?.archive ? ppath.dirname(value.archive.fs.getRealPath()) : null;
      if (folder)
        Atomics.store(flags, i, 3);
      const prepared = value && {integrity: value.integrity, verifyMs: value.verifyMs, storeMs: value.storeMs, error: null};
      parentPort!.postMessage({i, prepared, folder, finished: Date.now(), lastDownloadAt: queue.lastDownloadAt});
    }).catch(() => parentPort!.postMessage({i, finished: Date.now(), lastDownloadAt: queue.lastDownloadAt}));
  }
}
