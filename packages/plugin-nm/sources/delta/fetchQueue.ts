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

import {ThrowReport, structUtils} from '@yarnpkg/core';
import {npath}                    from '@yarnpkg/fslib';
import fs                         from 'fs';

import type {FetchContext}        from './apply';
import {Prepared, prepareArchive} from './storedArchive';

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
  /** (the head start) only downloaded until apply.ts takes it: an archive with a lockfile integrity, which apply.ts
   * writes straight from the download (Yarn's fetch, the conversion, would be work it does not use) */
  downloadOnly: boolean;
  /** (the head start, fetchEarly) the lockfile integrity of an archive only downloaded: once downloaded, on a fetch
   * slot, it is checked against it and read into a stored archive (storedArchive.ts prepareArchive), the outcome
   * apply.ts takes for the direct route (takePrepared); null: none is made */
  integrity: string | null;
  prepared: Promise<Prepared | null> | null;
  settlePrepared: (value: Promise<Prepared | null> | null) => void;
  /** `taken`: apply.ts takes it (the item is neither narrowed nor stopped away); `discarded`: no one does (none is
   * made, or the one made is removed) */
  preparedState: `open` | `taken` | `discarded`;
  /** its check and reading started (or its download failed: none is made) */
  prepareStarted: boolean;
  /** its download, until its check and reading start */
  body: Buffer | null;
  project: () => Promise<any>;
  outcome: Promise<any>;
  settle: {resolve: (value: any) => void, reject: (error: unknown) => void};
};

export type FetchOptions = {
  /** the project the fetcher gets (an `exec:` package's generator needs the whole project) */
  project?: () => Promise<any>;
  /** an npm resolution: its archive is downloaded first, when Yarn downloads it */
  npm?: boolean;
  /** (the head start) only its download starts, until apply.ts takes its fetch (Item downloadOnly) */
  downloadOnly?: boolean;
  /** (the head start) the lockfile integrity of one only downloaded (Item integrity) */
  integrity?: string | null;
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
  /** the downloads started before apply.ts narrowed the queue, those of them that failed, and the head start's
   * fetches (counts) */
  earlyDownloads = 0;
  earlyDownloadsFailed = 0;
  earlyFetches = 0;
  earlyFetched = 0;
  earlyFailed = 0;
  /** the head start's checks and readings into a stored archive started before apply.ts narrowed the queue, and
   * those apply.ts takes (counts) */
  earlyPrepares = 0;
  preparesTaken = 0;
  /** the head start's fetches under way or done when apply.ts narrowed the queue that it does not write (counts) */
  earlyUnused = 0;
  downloadsFailed = 0;
  lastDownloadAt = 0;
  lastFetchAt = 0;

  /** `fetchEarly`: (the head start) Yarn's fetch of a downloaded archive starts before apply.ts narrows the queue too,
   * not only its download */
  constructor(private readonly ctx: FetchContext, private readonly npm: any | null, private slots: number, private readonly opts: {fetchEarly?: boolean} = {}) {}

  /** (the head start) Queues Yarn's fetch of an npm resolution's package with this lockfile checksum, unless it is
   * queued already or apply.ts narrowed the queue; `expected`: its archive's expected size; `downloadOnly`: only its
   * download starts (Item downloadOnly), and `integrity`, its lockfile integrity, which it is checked against (Item
   * integrity). Nothing starts before the caller's turn ends: the archives it queues in one go start largest first */
  add(resolution: string, pkg: any, checksum: string | null, expected: number, {downloadOnly = false, integrity = null}: {downloadOnly?: boolean, integrity?: string | null} = {}) {
    if (!this.stopped && !this.narrowed && !this.items.has(this.keyOf(resolution, checksum))) {
      this.queue(this.keyOf(resolution, checksum), resolution, pkg, checksum, expected, {npm: true, downloadOnly, integrity}, false);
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
    // (an item the head start checks and reads into a stored archive is no fetch: one of its own)
    if (item !== undefined && item.prepareStarted)
      this.discardPrepared(item);
    if (item === undefined || item.taken || item.prepareStarted)
      item = this.queue(item === undefined ? key : `${key}\0${this.serial++}`, resolution, pkg, checksum, expected, opts);
    item.taken = true;
    // the head start only downloaded it, and apply.ts takes Yarn's fetch of it after all (the zip route)
    if (item.downloadOnly) {
      item.downloadOnly = false;
      this.discardPrepared(item);
      // (one taken for its stored archive before its check started gets none: it is a fetch now)
      item.body = null;
      item.settlePrepared(null);
      this.pump();
    }
    return item.outcome;
  }

  /** (apply.ts) The head start's check of an archive only downloaded against its lockfile integrity, and its stored
   * archive (storedArchive.ts prepareArchive), once its download ends; the stored archive is the caller's to release.
   * null: there is none (not queued with an integrity, or taken already); a promise of null: none is made (the
   * download failed, or the check could not be made) */
  takePrepared(resolution: string, checksum: string | null): Promise<Prepared | null> | null {
    const item = this.items.get(this.keyOf(resolution, checksum));
    if (item === undefined || item.prepared === null || item.preparedState !== `open`)
      return null;
    item.preparedState = `taken`;
    this.preparesTaken++;
    return item.prepared;
  }

  /** Whether the head start started this resolution's download or fetch (counts) */
  startedEarly(resolution: string, checksum: string | null) {
    return this.items.get(this.keyOf(resolution, checksum))?.startedEarly === true;
  }

  /** From now on only these resolutions start, on this many slots: the head start's others are dropped unless their
   * fetch is under way (a download under way goes on, without its slot) */
  narrow(keep: Set<string>, slots: number) {
    this.narrowed = true;
    this.slots = slots;
    for (const [key, item] of this.items) {
      if (keep.has(item.resolution) || item.preparedState === `taken`)
        continue;
      if (item.state !== `fetching` && item.state !== `done`) {
        this.drop(key, item);
      } else if (item.prepareStarted) {
        this.discardPrepared(item);
      } else {
        this.earlyUnused++;
      }
    }
    this.pump();
  }

  /** The head start's fetches no one took and that are not under way are dropped, and it queues no more (the run
   * stopped, or applies without them); what is under way goes on (a download, without its slot) */
  stop() {
    this.stopped = true;
    for (const [key, item] of this.items) {
      if (item.prepareStarted && item.preparedState !== `taken`)
        this.discardPrepared(item);
      if (!item.taken && item.preparedState !== `taken` && item.state !== `fetching` && item.state !== `done`) {
        this.drop(key, item);
      }
    }
  }

  /** a request under way cannot be cancelled: it goes on, but no longer holds a download slot that the archives
   * still wanted wait for */
  private drop(key: string, item: Item) {
    this.items.delete(key);
    this.open.delete(item);
    this.discardPrepared(item);
    if (item.state === `downloading`) {
      item.dropped = true;
      this.downloading--;
    }
  }

  /** a stored archive no one takes: none is made, or the one made is removed once made */
  private discardPrepared(item: Item) {
    if (item.prepared === null || item.preparedState !== `open`)
      return;
    item.preparedState = `discarded`;
    item.body = null;
    // (once its check and reading started, the outcome is theirs: this settles nothing)
    item.settlePrepared(null);
    item.prepared.then(prepared => prepared?.archive?.release(), () => {});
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

  private queue(key: string, resolution: string, pkg: any, checksum: string | null, expected: number, {project = async () => this.ctx.project, npm = false, downloadOnly = false, integrity = null}: FetchOptions, pump = true): Item {
    let url: string | null = null;
    try {
      url = npm && this.npm !== null ? downloadUrlOf(this.npm, this.ctx, pkg, checksum) : null;
    } catch {}
    let settle!: Item[`settle`];
    const outcome = new Promise<any>((resolve, reject) => settle = {resolve, reject});
    outcome.catch(() => {});
    // (only one Yarn downloads: one in the cache is not the direct route's)
    let settlePrepared: Item[`settlePrepared`] = () => {};
    const prepared = downloadOnly && integrity !== null && url !== null && this.opts.fetchEarly === true
      ? new Promise<Prepared | null>(resolve => settlePrepared = resolve)
      : null;
    const item: Item = {resolution, pkg, checksum, size: expected, url, state: url !== null ? `queued` : `ready`, taken: false, early: !this.narrowed, startedEarly: false, dropped: false, downloadOnly, integrity, prepared, settlePrepared, preparedState: `open`, prepareStarted: false, body: null, project, outcome, settle};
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
    // fetches, largest first once downloaded; a slot kept for the largest while it downloads, when there are two or
    // more (before apply.ts narrows the queue, only with fetchEarly); none of one only downloaded, but its check and
    // reading into a stored archive on a slot of its own (Item integrity)
    while (this.fetching < this.slots && (this.narrowed || this.opts.fetchEarly === true)) {
      let largest: Item | null = null;
      let ready: Item | null = null;
      for (const item of this.open) {
        if (item.downloadOnly && (item.prepared === null || item.preparedState === `discarded` || item.prepareStarted))
          continue;
        if (largest === null || item.size > largest.size)
          largest = item;
        if (item.state === `ready` && (ready === null || item.size > ready.size)) {
          ready = item;
        }
      }
      if (ready === null || (ready !== largest && this.slots > 1 && this.fetching >= this.slots - 1))
        break;
      if (ready.downloadOnly) {
        this.prepare(ready);
      } else {
        this.fetch(ready);
      }
    }
  }

  private download(item: Item) {
    item.state = `downloading`;
    item.startedEarly ||= !this.narrowed;
    const early = !this.narrowed;
    if (early)
      this.earlyDownloads++;
    this.downloading++;
    downloadOf(this.npm, this.ctx, item.pkg, item.url!).then(body => {
      this.lastDownloadAt = Date.now();
      item.size = Math.max(item.size, body.length);
      if (item.prepared !== null && item.preparedState !== `discarded`) {
        item.body = body;
      }
    }, () => {
      if (early)
        this.earlyDownloadsFailed++;
      // no stored archive: apply.ts's own download fails as this one did (the same request's)
      if (item.prepared !== null) {
        item.prepareStarted = true;
        item.settlePrepared(null);
      }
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

  /** the check of a downloaded archive against its lockfile integrity, and its reading into a stored archive, in
   * Yarn's worker pool (storedArchive.ts prepareArchive); a check that could not be made gives none (apply.ts makes
   * its own) */
  private prepare(item: Item) {
    item.state = `fetching`;
    this.open.delete(item);
    item.prepareStarted = true;
    this.fetching++;
    if (!this.narrowed)
      this.earlyPrepares++;
    const body = item.body;
    item.body = null;
    const prepared = body === null ? Promise.resolve(null) : prepareArchive(this.ctx.configuration, item.pkg, body, item.integrity!).catch(() => null);
    item.settlePrepared(prepared);
    prepared.finally(() => {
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
