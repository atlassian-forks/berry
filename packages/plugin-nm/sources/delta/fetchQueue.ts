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
// Verified npm tarballs can be staged during planning. Other entries still use Yarn's fetchers.

import {ThrowReport, structUtils}                    from '@yarnpkg/core';
import {npath, ppath, xfs, PortablePath}             from '@yarnpkg/fslib';
import fs                                            from 'fs';
import {Worker}                                      from 'worker_threads';

import type {FetchContext}                           from './apply';
import {Prepared, openStoredArchive, prepareArchive} from './storedArchive';
import type {StagedPackage, StageTarball}            from './tarStage';

export type ArchiveJob = {resolution: string, checksum: string | null, integrity: string, size: number};

type Verified = Pick<Prepared, `integrity` | `verifyMs` | `storeMs`>;
export type ArchiveOutcome =
  | {kind: `staged`, verified: Verified, staged: StagedPackage}
  | {kind: `zip`, verified: Verified, folder: PortablePath}
  | {kind: `mismatch`, verified: Verified}
  | {kind: `error`, message: string}
  | {kind: `fallback`};

export type ArchiveMessage =
  | {kind: `ready`, at: number, size: number}
  | {kind: `available`}
  | {kind: `result`, i: number, finished: number, lastDownloadAt: number, outcome: ArchiveOutcome};

export type ArchiveWorkerData = {afmArchiveRoot: PortablePath, extract: true} | DownloadData;
export type DownloadData = {
  extract?: false;
  cwd: string;
  jobs: Array<ArchiveJob>;
  flags: Int32Array;
  permits: Int32Array;
  slots: number;
  afmArchiveRoot: PortablePath;
};

export function startArchiveWorker(workerData: ArchiveWorkerData) {
  return new Worker(process.argv[1], {
    argv: [`nm-delta`, `archive-worker`],
    env: {...process.env, YARN_IGNORE_PATH: `1`},
    execArgv: [],
    workerData,
  });
}

/** Downloads under way at once, as Yarn's fetch step runs its fetches (FETCHER_CONCURRENCY) */
const DOWNLOADS = 32;

type DownloadBudget = {permits: Int32Array, wake: () => void};

function acquire({permits}: DownloadBudget) {
  for (;;) {
    const free = Atomics.load(permits, 0);
    if (free <= 0)
      return false;
    if (Atomics.compareExchange(permits, 0, free, free - 1) === free)
      return true;
  }
}

function release({permits, wake}: DownloadBudget) {
  if (Atomics.add(permits, 0, 1) === 0)
    wake();
}

type QueueOptions = {
  fetchEarly?: boolean;
  stage?: StageTarball;
  budget?: DownloadBudget;
  start?: (resolution: string, state: 1 | 2) => boolean;
};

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
    return (npmModule.NpmSemverFetcher.getFetchUrls(pkg, {configuration: ctx.configuration}) as Array<string>)[0];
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
  if (typeof npmModule?.npmHttpUtils?.get !== `function` || typeof npmModule?.NpmSemverFetcher?.getFetchUrls !== `function` || typeof npmModule?.NpmHttpFetcher !== `function`)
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
  tarball?: Promise<Buffer>;
  state: `queued` | `downloading` | `ready` | `fetching` | `done`;
  /** apply.ts took its outcome */
  taken: boolean;
  /** queued by the head start, before apply.ts narrowed the queue */
  early: boolean;
  /** its download or fetch started before apply.ts narrowed the queue */
  startedEarly: boolean;
  /** dropped (narrow, stop) while its download was under way: the request goes on, without its download slot */
  dropped: boolean;
  kind: `fetch` | `store` | `tarball`;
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
  private budget?: DownloadBudget;
  private readonly downloadLimit: number;
  private terminateRemote?: () => void;
  private readonly remoteJobs = new Map<string, {i: number, integrity: string, taken: boolean, result: Promise<ArchiveOutcome>}>();
  private readonly waiting = new Map<number, (v: ArchiveOutcome) => void>();
  private readonly draining = new Set<number>();
  /** Keep the archive root alive until cancelled conversions finish. */
  drainingWorker?: Promise<void>;
  private flags?: Int32Array;
  private metrics?: Record<string, number>;

  offload(cwd: string, candidates: Array<ArchiveJob>, counts: Record<string, number>, timings: Record<string, number>) {
    if (candidates.length < DOWNLOADS || this.flags || this.stopped || this.narrowed || this.ctx.cache.immutable || !this.npm || !process.argv[1]?.endsWith(`.cjs`))
      return;
    const unique = new Map(candidates.map(j => [j.resolution, j]));
    const jobs = [...unique.values()].filter(j =>
      !this.items.has(this.keyOf(j.resolution, j.checksum)) &&
      downloadUrlOf(this.npm, this.ctx, npmPackageOf(j.resolution), j.checksum) !== null,
    );
    if (jobs.length < DOWNLOADS)
      return;
    const start = Date.now();
    const afmArchiveRoot = xfs.mktempSync();
    const flags = new Int32Array(new SharedArrayBuffer(jobs.length * 4));
    const permits = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    permits[0] = this.downloadLimit - this.downloading;
    const workerData: ArchiveWorkerData = {afmArchiveRoot, cwd, jobs, flags, permits, slots: this.slots};
    const worker = startArchiveWorker(workerData);
    this.budget = {permits, wake: () => worker.postMessage(`available`)};
    this.flags = flags;
    this.metrics = counts;
    counts.workerQueued = jobs.length;
    counts.workerTaken = 0;
    counts.workerFallbacks = 0;
    const {waiting} = this;
    for (const [i, j] of jobs.entries()) {
      const result = new Promise<ArchiveOutcome>(resolve => waiting.set(i, resolve));
      this.remoteJobs.set(this.keyOf(j.resolution, j.checksum), {i, integrity: j.integrity, taken: false, result});
    }
    const idleMs = Math.max(60000, this.ctx.configuration.get(`httpTimeout`) ?? 0);
    const finish = () => {
      if (!this.terminateRemote)
        return;
      clearTimeout(timer);
      this.terminateRemote = undefined;
      this.budget = undefined;
      if (waiting.size)
        counts.workerAbandoned = waiting.size;
      for (const done of waiting.values())
        done({kind: `fallback`});
      waiting.clear();
      if (!this.stopped)
        this.pump();
    };
    const kill = () => {
      clearTimeout(timer);
      this.draining.clear();
      void worker.terminate();
    };
    const terminate = () => {
      if (!this.terminateRemote)
        return;
      for (const i of waiting.keys())
        this.cancelRemote(i);
      finish();
      if (this.draining.size === 0)
        return kill();
      this.drainingWorker = new Promise<void>(resolve => worker.once(`exit`, () => resolve()));
      timer = setTimeout(kill, 30000).unref();
    };
    this.terminateRemote = terminate;
    let timer = setTimeout(terminate, 30000).unref();
    worker.on(`messageerror`, terminate);
    worker.on(`error`, finish);
    worker.on(`exit`, () => {
      clearTimeout(timer);
      this.draining.clear();
      finish();
    });
    worker.on(`message`, (msg: ArchiveMessage) => {
      if (msg.kind === `result` && this.draining.delete(msg.i)) {
        if (this.draining.size === 0 && !this.terminateRemote)
          kill();
        return;
      }
      if (!this.terminateRemote)
        return;
      if (msg.kind === `available`) {
        this.pump();
        return;
      }
      if (msg.kind === `ready`) {
        clearTimeout(timer);
        timer = setTimeout(terminate, idleMs).unref();
        timings.workerStartMs = msg.at - start;
        counts.workerExtractors = msg.size;
        return;
      }
      const done = waiting.get(msg.i);
      if (!done)
        return;
      const {outcome} = msg;
      const folder = outcome.kind === `staged` ? outcome.staged.folder : outcome.kind === `zip` ? outcome.folder : null;
      if (folder !== null && (ppath.dirname(folder) !== afmArchiveRoot || !/^item-[a-zA-Z0-9]{6}$/.test(ppath.basename(folder)))) {
        done({kind: `fallback`});
      } else {
        done(outcome);
      }
      waiting.delete(msg.i);
      if (waiting.size === 0)
        terminate();
      else
        timer.refresh();
      timings.workerLastMs = Math.max(timings.workerLastMs ?? 0, msg.finished - start);
      this.lastDownloadAt = Math.max(this.lastDownloadAt, msg.lastDownloadAt);
    });
  }

  private cancelRemote(i: number) {
    // Race the worker's 1 -> 2 claim so we never terminate it during decompression.
    if (Atomics.exchange(this.flags!, i, -1) === 2 && this.waiting.has(i))
      this.draining.add(i);
  }

  private snapshot() {
    if (!this.flags || !this.metrics || this.metrics.workerReadyEarly !== undefined)
      return;
    let ready = 0;
    let staged = 0;
    for (let i = 0; i < this.flags.length; i++) {
      const state = Atomics.load(this.flags, i);
      if (state >= 1) this.earlyDownloads++;
      if (state >= 2) this.earlyStores++;
      if (state >= 3) ready++;
      if (state === 4) staged++;
    }
    this.metrics.workerReadyEarly = ready;
    this.metrics.workerStagedEarly = staged;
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
  constructor(private readonly ctx: FetchContext, private readonly npm: any | null, private slots: number, private readonly opts: QueueOptions = {}) {
    this.budget = opts.budget;
    this.downloadLimit = Math.max(1, Math.min(DOWNLOADS, ctx.configuration.get(`networkConcurrency`) ?? DOWNLOADS));
  }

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

  // A fetch already converting or cached stays on the ZIP route.
  takeTarball(resolution: string, pkg: any, expected: number): Promise<Buffer> | null {
    const key = this.keyOf(resolution, null);
    const item = this.items.get(key) ?? this.queue(key, resolution, pkg, null, expected, {npm: true}, false);
    if (item.taken || item.kind !== `fetch` || (item.state !== `queued` && item.state !== `downloading`))
      return null;

    item.kind = `tarball`;
    item.taken = true;
    this.pump();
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
      return remote.result.then(outcome => {
        if (outcome.kind === `error`)
          throw new Error(outcome.message);
        if (outcome.kind === `fallback`) {
          this.metrics!.workerFallbacks++;
          return this.takeStored(resolution, pkg, checksum, expected, integrity);
        }
        this.metrics!.workerTaken++;
        return {
          ...outcome.verified,
          error: null,
          archive: outcome.kind === `zip` ? openStoredArchive(outcome.folder, pkg) : null,
          staged: outcome.kind === `staged` ? outcome.staged : undefined,
        };
      });
    }
    if (item === undefined || item.taken || item.kind !== `store`) {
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

  // Apply has already claimed the verified archives. Keep the remaining Yarn fetches it needs.
  narrow(keep: Set<string>, slots: number) {
    this.snapshot();
    if (this.flags) {
      for (const [key, job] of this.remoteJobs) {
        if (!job.taken) {
          this.cancelRemote(job.i);
          this.remoteJobs.delete(key);
          this.waiting.delete(job.i);
        }
      }
    }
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
    if (this.terminateRemote && this.waiting.size === 0)
      this.terminateRemote();
    else
      this.pump();
  }

  /** The head start's fetches no one took and that are not under way are dropped, and it queues no more (the run
   * stopped, or applies without them); what is under way goes on (a download, without its slot) */
  stop() {
    this.snapshot();
    this.stopped = true;
    this.terminateRemote?.();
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

  // In-flight requests keep their shared permit until they settle.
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

  pump() {
    // downloads, largest expected first
    let reserved = false;
    while (this.downloading < this.downloadLimit) {
      let next: Item | null = null;
      for (const item of this.open)
        if (item.state === `queued` && (next === null || item.size > next.size))
          next = item;
      if (next === null)
        break;
      if (this.budget && !reserved) {
        if (!acquire(this.budget))
          break;
        reserved = true;
      }
      if (!this.start(next, 1))
        continue;
      reserved = false;
      this.download(next);
    }
    if (reserved && this.budget)
      release(this.budget);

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
        if (this.start(ready, 2))
          this.store(ready);
      } else {
        this.fetch(ready);
      }
    }
  }

  private start(item: Item, state: 1 | 2) {
    if (this.opts.start?.(item.resolution, state) !== false)
      return true;
    this.open.delete(item);
    item.settle.resolve(null);
    return false;
  }

  private download(item: Item) {
    item.state = `downloading`;
    item.startedEarly ||= !this.narrowed;
    const early = !this.narrowed;
    if (early)
      this.earlyDownloads++;
    this.downloading++;
    const url = item.url!;
    // the rest of NpmSemverFetcher's URLs, in its order, after the first (an __archiveUrl has no other)
    const alternates: Array<string> = typeof structUtils.parseRange(item.pkg.reference).params?.__archiveUrl === `string`
      ? []
      : (this.npm.NpmSemverFetcher.getFetchUrls(item.pkg, {configuration: this.ctx.configuration}) as Array<string>).filter(u => u !== url);
    const download = alternates.reduce<Promise<Buffer>>((previous, alternate) => previous.catch(error => {
      if (item.kind === `fetch` || item.dropped)
        throw error;
      return downloadOf(this.npm, this.ctx, item.pkg, alternate);
    }), downloadOf(this.npm, this.ctx, item.pkg, url));
    if (item.kind === `store`)
      item.tarball = download;
    download.then(body => {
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
      if (this.budget)
        release(this.budget);
      if (!item.dropped) {
        this.downloading--;
        if (item.kind === `tarball`) {
          this.open.delete(item);
          item.state = `done`;
          item.settle.resolve(download);
        } else {
          item.state = `ready`;
        }
      }
      this.pump();
    });
  }

  private store(item: Item) {
    item.state = `fetching`;
    this.open.delete(item);
    item.startedEarly ||= !this.narrowed;
    this.fetching++;
    if (!this.narrowed)
      this.earlyStores++;
    const prepared = item.tarball!.then(tgz => prepareArchive(this.ctx.configuration, item.pkg, tgz, item.integrity!, this.opts.stage));
    item.tarball = undefined;
    prepared.then(item.settle.resolve, item.settle.reject).finally(() => {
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
