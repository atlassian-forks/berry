// `install --delta`: the archives of B's new npm packages, fetched while the planner works, so apply.ts only reads
// them out. The fetch is the zip route's own (Yarn's fetcher: the download, Yarn's conversion, the check against the
// lockfile checksum, the cache), started early and nothing more: apply.ts takes the fetch of a package it fetches
// with the same checksum, fetches again one that failed here, and leaves the rest. Nothing is written to the project:
// a fetch writes to Yarn's cache only, which a normal install that follows reads too.

import {FetchResult, ThrowReport}                 from '@yarnpkg/core';

import {FetchContext, archivePkgOf, sourceKindOf} from './apply';
import type {LockEntry}                           from './planner/common';

/** At most this many fetches start early (a bigger delta fetches the rest in apply.ts) */
const MAX_PREFETCH = 64;
/** and this many run at once until apply.ts takes them: a run that stops (cancel) leaves no more than these to finish
 * before Yarn exits */
const MAX_IN_FLIGHT = 16;

type Entry = {checksum: string | null, result: Promise<FetchResult>, run: (() => void) | null, reject: (error: Error) => void};

export class Prefetch {
  private readonly started = new Map<string, Entry>();
  private readonly queued: Array<Entry> = [];
  private inFlight = 0;
  private cancelled = false;
  private lastAt = 0;
  private failed = 0;

  constructor(private readonly t0: number) {}

  start(resolution: string, checksum: string | null, fetch: () => Promise<FetchResult>) {
    if (this.cancelled || this.started.has(resolution) || this.started.size >= MAX_PREFETCH)
      return;
    let resolve!: (result: FetchResult) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<FetchResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    result.catch(() => {});
    const entry: Entry = {checksum, result, run: null, reject};
    entry.run = () => {
      entry.run = null;
      this.inFlight++;
      Promise.resolve().then(fetch).then(r => {
        this.lastAt = Date.now();
        resolve(r);
      }, error => {
        this.failed++;
        reject(error);
      }).finally(() => {
        this.inFlight--;
        this.next();
      });
    };
    this.started.set(resolution, entry);
    if (this.inFlight < MAX_IN_FLIGHT) {
      entry.run();
    } else {
      this.queued.push(entry);
    }
  }

  private next() {
    while (!this.cancelled && this.inFlight < MAX_IN_FLIGHT && this.queued.length > 0) {
      this.queued.shift()!.run?.();
    }
  }

  /** the fetch started for this resolution with this checksum, once (null when none was). One still queued starts
   * now: apply.ts's own runners set the pace from here */
  take(resolution: string, checksum: string | null): Promise<FetchResult> | null {
    const entry = this.started.get(resolution);
    if (entry === undefined)
      return null;
    this.started.delete(resolution);
    if (entry.checksum !== checksum) {
      this.drop(entry);
      return null;
    }
    if (entry.run !== null) {
      this.queued.splice(this.queued.indexOf(entry), 1);
      entry.run();
    }
    return entry.result;
  }

  get size() {
    return this.started.size;
  }

  /** no more fetches start (the planner stopped and a normal install follows, or apply.ts is done): the queued ones
   * are rejected, and the ones not taken are released when they arrive (once: a later call does nothing) */
  cancel() {
    if (this.cancelled)
      return;
    this.cancelled = true;
    for (const entry of this.started.values())
      this.drop(entry);
    this.started.clear();
  }

  private drop(entry: Entry) {
    if (entry.run !== null) {
      entry.run = null;
      this.queued.splice(this.queued.indexOf(entry), 1);
      entry.reject(new Error(`cancelled`));
    } else {
      entry.result.then(r => r.releaseFs?.(), () => {});
    }
  }

  /** for the timings line: fetches not taken, failed ones, and when the last one arrived (ms after the start) */
  stats() {
    return {prefetchUnused: this.started.size, prefetchFailed: this.failed, prefetchLastAtMs: this.lastAt > 0 ? this.lastAt - this.t0 : 0};
  }
}

/**
 * The npm resolutions B's changed lockfile entries hold that A's do not (no folder of tree A holds them, so apply.ts
 * fetches them), started now. Entries with conditions (a package for some platforms) are left to apply.ts
 */
export function startPrefetch({ctx, t0, changedEntriesA, changedEntriesB}: {ctx: FetchContext, t0: number, changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}): Prefetch {
  const resolutionOf = (e: LockEntry) => e.rawResolution ?? e.resolution;
  const atA = new Set([...changedEntriesA.values()].map(resolutionOf));
  const prefetch = new Prefetch(t0);
  for (const e of changedEntriesB.values()) {
    const resolution = resolutionOf(e);
    if (atA.has(resolution) || sourceKindOf(resolution) !== `npm` || e.other.some(o => o.startsWith(`conditions:`)))
      continue;
    // a head start only: an entry this cannot read is left to apply.ts
    try {
      const pkg = archivePkgOf(resolution);
      const checksum = e.checksum ?? null;
      const checksums = new Map(checksum !== null ? [[pkg.locatorHash, checksum]] : []);
      // the zip route's fetch (apply.ts), as it makes it for an npm package
      prefetch.start(resolution, checksum, () => ctx.fetcher.fetch(pkg, {checksums, project: ctx.project, cache: ctx.cache, fetcher: ctx.fetcher, report: new ThrowReport(), cacheOptions: {}}));
    } catch {}
  }
  return prefetch;
}
