// install --delta: the downloads of B's new npm archives, started while the planner works (the manifest walk, the
// stages after it). Only the download: Yarn's httpUtils.get keeps each response by URL for the rest of the process,
// so the fetch apply.ts makes later (Yarn's fetcher: the same request, Yarn's conversion, the check against the
// lockfile checksum, the cache) takes the same response without a second request, and everything after the
// download is Yarn's own. A download that fails stays failed for its URL, as one of Yarn's own does: apply.ts's
// fetch then fails, and the run falls back to a normal install (another process, which downloads again; not the exact
// path, which would fetch in this one: exactPathFor).

import {structUtils}                                  from '@yarnpkg/core';
import {npath}                                        from '@yarnpkg/fslib';
import fs                                             from 'fs';

import {FetchContext, makeFetchContext, sourceKindOf} from '../apply';
import {StateFocus, StateReader}                      from '../state';

import type {LockEntry}                               from './common';

/** At most this many downloads start early (the rest are apply.ts's), */
const MAX_DOWNLOADS = 256;
/** and this many at once, as Yarn's fetch step runs its fetches (FETCHER_CONCURRENCY) */
const IN_FLIGHT = 32;

export type HeadStart = {
  /** the fetch context the downloads use (null: none was made), for the stages after */
  contextP: Promise<FetchContext | null>;
  /** no more downloads start: apply.ts fetches the rest itself (or the run stopped) */
  stop: () => void;
  /** whether a download started for this resolution */
  started: (resolution: string) => boolean;
};

export const NO_HEAD_START: HeadStart = {contextP: Promise.resolve(null), stop: () => {}, started: () => false};

/**
 * Starts the downloads once the lockfile delta is known: the npm resolutions B's changed entries hold that A's do
 * not (no folder of tree A holds them, so apply.ts fetches those it places), whose archive is in neither the cache
 * nor its mirror. A focused tree A holds only what its product installs: there, only packages of a name tree A
 * holds (a version that moves), which leaves out most of a lockfile's changes, the other products'. Entries with
 * conditions (a package for some platforms) are left to apply.ts
 */
export function startHeadStart({cwd, plugins, t, timings, counts, focusA, gateP, lockDeltaP, stateBufP, stateFile, deps = {}}: {
  cwd: string;
  plugins: any;
  t: Record<string, number>;
  timings: Record<string, number>;
  counts: Record<string, number>;
  focusA: StateFocus | null;
  /** the guards a run checks first: nothing starts when one stops it */
  gateP: Promise<unknown>;
  lockDeltaP: Promise<{changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}>;
  stateBufP: Promise<Buffer | null>;
  stateFile: string;
  /** (tests) */
  deps?: {makeFetchContext?: typeof makeFetchContext, namesOf?: (stateFile: string, buf: Buffer) => {mayHave: (name: string) => boolean}};
}): HeadStart {
  // the npm plugin's download, as its fetchers make it
  const npmModule = plugins?.modules?.get?.(`@yarnpkg/plugin-npm`);
  if (typeof npmModule?.npmHttpUtils?.get !== `function` || typeof npmModule?.NpmSemverFetcher !== `function` || typeof npmModule?.NpmHttpFetcher !== `function`)
    return NO_HEAD_START;

  const resolutionOf = (e: LockEntry) => e.rawResolution ?? e.resolution;
  const candidatesP = (async () => {
    await gateP;
    const {changedEntriesA, changedEntriesB} = await lockDeltaP;
    const atA = new Set([...changedEntriesA.values()].map(resolutionOf));
    let state: {mayHave: (name: string) => boolean} | null = null;
    if (focusA) {
      const buf = await stateBufP;
      if (buf === null)
        return [];
      state = (deps.namesOf ?? ((file, whole) => new StateReader(file, whole)))(stateFile, buf);
    }
    const out: Array<LockEntry> = [];
    for (const e of changedEntriesB.values()) {
      const resolution = resolutionOf(e);
      if (atA.has(resolution) || sourceKindOf(resolution) !== `npm` || e.other.some(o => o.startsWith(`conditions:`)))
        continue;
      try {
        if (state !== null && !state.mayHave(structUtils.stringifyIdent(structUtils.parseLocator(resolution)))) {
          continue;
        }
      } catch {
        continue;
      }
      out.push(e);
    }
    return out.slice(0, MAX_DOWNLOADS);
  })();
  candidatesP.catch(() => {});
  const contextP = (async () => {
    const candidates = await candidatesP.catch(() => []);
    return candidates.length === 0 ? null : await (deps.makeFetchContext ?? makeFetchContext)(cwd, plugins).catch(() => null);
  })();

  const started = new Set<string>();
  const queue: Array<{resolution: string, run: () => void}> = [];
  let stopped = false;
  let inFlight = 0;
  let failed = 0;
  let lastAt = 0;
  const next = () => {
    while (!stopped && inFlight < IN_FLIGHT && queue.length > 0) {
      queue.shift()!.run();
    }
  };
  // the URL Yarn's fetcher downloads for a package (null: one it does not download, or not with the npm fetchers)
  const urlOf = (ctx: FetchContext, e: LockEntry) => {
    const pkg = {
      ...structUtils.parseLocator(resolutionOf(e)),
      version: null,
      languageName: `node`,
      linkType: `HARD`,
      conditions: null,
      dependencies: new Map(),
      peerDependencies: new Map(),
      dependenciesMeta: new Map(),
      peerDependenciesMeta: new Map(),
      bin: new Map(),
    };
    // an archive in the cache or its mirror is not downloaded
    const cachePath = ctx.cache.getLocatorPath(pkg, e.checksum ?? null);
    if (cachePath !== null && fs.existsSync(npath.fromPortablePath(cachePath)))
      return null;
    const mirrorPath = ctx.cache.getLocatorMirrorPath(pkg);
    if (mirrorPath !== null && fs.existsSync(npath.fromPortablePath(mirrorPath)))
      return null;
    // the fetcher Yarn picks: NpmSemverFetcher downloads the registry's path, NpmHttpFetcher the lockfile's
    // __archiveUrl
    const fetchers: Array<any> | undefined = (ctx.fetcher as any).fetchers;
    const chosen = fetchers?.find(f => f.supports(pkg, {project: ctx.project, fetcher: ctx.fetcher}));
    if (chosen instanceof npmModule.NpmSemverFetcher)
      return {pkg, url: npmModule.NpmSemverFetcher.getLocatorUrl(pkg) as string};
    const archiveUrl = structUtils.parseRange(pkg.reference).params?.__archiveUrl;
    if (chosen instanceof npmModule.NpmHttpFetcher && typeof archiveUrl === `string`)
      return {pkg, url: archiveUrl};
    return null;
  };
  (async () => {
    const candidates = await candidatesP;
    const ctx = await contextP;
    if (ctx === null || stopped)
      return;
    timings.headStartAtMs = Date.now() - t.start;
    for (const e of candidates) {
      let target: {pkg: any, url: string} | null = null;
      try {
        target = urlOf(ctx, e);
      } catch {}
      if (target === null)
        continue;
      const {pkg, url} = target;
      const resolution = resolutionOf(e);
      started.add(resolution);
      queue.push({resolution, run: () => {
        inFlight++;
        const download: Promise<Buffer> = npmModule.npmHttpUtils.get(url, {customErrorMessage: npmModule.npmHttpUtils.customPackageError, configuration: ctx.configuration, ident: pkg});
        download.then(() => {
          lastAt = Date.now();
        }, () => {
          failed++;
        }).finally(() => {
          inFlight--;
          next();
        });
      }});
    }
    next();
  })().catch(() => {});

  return {
    contextP,
    stop: () => {
      if (stopped)
        return;
      stopped = true;
      // the ones still queued are apply.ts's to fetch
      for (const q of queue.splice(0))
        started.delete(q.resolution);
      counts.headStartStarted = started.size;
      counts.headStartFailed = failed;
      if (lastAt > 0) {
        timings.headStartLastAtMs = lastAt - t.start;
      }
    },
    started: resolution => started.has(resolution),
  };
}
