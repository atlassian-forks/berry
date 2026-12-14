// `install --delta`: the tarballs of B's new npm packages, downloaded and converted while the planner works, so apply.ts
// only writes them out. A head start and nothing more: apply.ts takes a download only for a package it would
// download itself (the direct route, nmDeltaDirectExtract), downloads again one that failed here, reads the tarball
// itself when the conversion failed, and drops the rest. Nothing is written to the project, so a run the planner
// stops is unchanged (the conversions' zips are in temporary folders Yarn removes when it exits).

import {structUtils, tgzUtils}                                   from '@yarnpkg/core';
import {Filename, npath, ppath, xfs}                             from '@yarnpkg/fslib';

import {FetchContext, archivePkgOf, directRouteOf, sourceKindOf} from './apply';
import type {LockEntry}                                          from './planner/common';

/** At most this many downloads are held in memory (a bigger delta downloads the rest in apply.ts) */
const MAX_PREFETCH = 64;
/** and this many run at once: a run that stops (cancel) leaves no more than these to finish before Yarn exits */
const MAX_IN_FLIGHT = 16;

/** the download, and the zip Yarn's own conversion makes of it (NpmSemverFetcher's: the package under its vendor path,
 * one component stripped), on Yarn's task pool, off the main thread */
export type Prefetched = {tgz: Promise<Buffer>, zip: Promise<string>};

export class Prefetch {
  private readonly started = new Map<string, Prefetched>();
  private readonly queued: Array<{run: () => void, reject: (error: Error) => void}> = [];
  private inFlight = 0;
  private cancelled = false;
  private lastAt = 0;
  private failed = 0;

  constructor(private readonly ctx: FetchContext, private readonly t0: number) {}

  start(resolution: string, download: () => Promise<Buffer>) {
    if (this.cancelled || this.started.has(resolution) || this.started.size >= MAX_PREFETCH)
      return;
    const pkg = archivePkgOf(resolution);
    const tgz = new Promise<Buffer>((resolve, reject) => {
      const run = () => {
        this.inFlight++;
        download().then(buf => {
          this.lastAt = Date.now();
          resolve(buf);
        }, error => {
          this.failed++;
          reject(error);
        }).finally(() => {
          this.inFlight--;
          this.queued.shift()?.run();
        });
      };
      if (this.inFlight < MAX_IN_FLIGHT) {
        run();
      } else {
        this.queued.push({run, reject});
      }
    });
    // stored, not compressed: the zip is read once, by the writers
    const zip = tgz.then(async buf => {
      if (this.cancelled)
        throw new Error(`cancelled`);
      const tmpFile = ppath.join(await xfs.mktempPromise(), `archive.zip` as Filename);
      await tgzUtils.getTaskPoolForConfiguration(this.ctx.configuration).run({tmpFile, tgz: buf, compressionLevel: 0, extractBufferOpts: {prefixPath: structUtils.getIdentVendorPath(pkg), stripComponents: 1}});
      return npath.fromPortablePath(tmpFile);
    });
    tgz.catch(() => {});
    zip.catch(() => {});
    this.started.set(resolution, {tgz, zip});
  }

  /** the download started for this resolution, once (null when none was) */
  take(resolution: string): Prefetched | null {
    const p = this.started.get(resolution) ?? null;
    this.started.delete(resolution);
    return p;
  }

  get size() {
    return this.started.size;
  }

  /** the planner stopped (a normal install follows): no more downloads or conversions start */
  cancel() {
    this.cancelled = true;
    for (const q of this.queued.splice(0)) {
      q.reject(new Error(`cancelled`));
    }
  }

  /** for the timings line: downloads not taken, failed ones, and when the last one arrived (ms after the start) */
  stats() {
    return {prefetchUnused: this.started.size, prefetchFailed: this.failed, prefetchLastAtMs: this.lastAt > 0 ? this.lastAt - this.t0 : 0};
  }
}

/**
 * The npm resolutions B's changed lockfile entries hold that A's do not (no folder of tree A holds them, so apply.ts
 * downloads them), started now. Entries with conditions (a package for some platforms) are left to apply.ts
 */
export function startPrefetch({ctx, plugins, t0, changedEntriesA, changedEntriesB}: {ctx: FetchContext, plugins: any, t0: number, changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}): Prefetch | null {
  const direct = directRouteOf(ctx, plugins);
  if (direct === null)
    return null;
  const resolutionOf = (e: LockEntry) => e.rawResolution ?? e.resolution;
  const atA = new Set([...changedEntriesA.values()].map(resolutionOf));
  const prefetch = new Prefetch(ctx, t0);
  for (const e of changedEntriesB.values()) {
    const resolution = resolutionOf(e);
    if (atA.has(resolution) || sourceKindOf(resolution) !== `npm` || e.other.some(o => o.startsWith(`conditions:`)))
      continue;
    // a head start only: an entry this cannot read is left to apply.ts
    try {
      const pkg = archivePkgOf(resolution);
      if (direct.ok(pkg, e.checksum ?? null)) {
        prefetch.start(resolution, () => direct.download(pkg));
      }
    } catch {}
  }
  return prefetch;
}
