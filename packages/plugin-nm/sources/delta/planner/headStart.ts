// install --delta: Yarn's fetches of B's new npm archives, started while the planner works (the stages after the
// lockfile delta), on the workers the planner leaves idle: the downloads, largest expected first, then Yarn's fetch of
// each downloaded archive, the call apply.ts makes (the conversion in Yarn's worker pool, the check against the
// lockfile checksum, the cache), largest first (fetchQueue.ts fetchEarly). The longest conversion (a package of tens
// of MB) decides when apply.ts's fetches end, and here it starts before the planner is done. apply.ts narrows the
// queue to the archives it writes, takes the outcome of each fetch started here, and queues the rest.
//
// A download or fetch that fails stays failed, as one of Yarn's own does: apply.ts's fetch then fails, and the run
// falls back to a normal install (another process, which fetches again; not the exact path, which would fetch in this
// one: exactPathFor). Nothing here writes to node_modules; a fetch writes only Yarn's cache, as any fetch of B's does
// (one apply.ts does not take leaves an archive there that the install does not use; a fetch under way when the run
// stops goes on, and the normal install a fallback runs then finds its archive in the cache).

import {miscUtils, nodeUtils, structUtils}            from '@yarnpkg/core';
import {npath}                                        from '@yarnpkg/fslib';
import fs                                             from 'fs';

import {FetchContext, makeFetchContext, sourceKindOf} from '../apply';
import {FetchQueue, npmModuleOf, npmPackageOf}        from '../fetchQueue';
import {StateFocus, StateReader}                      from '../state';

import type {LockEntry}                               from './common';

/** At most this many archives are queued early, the largest expected (the rest are apply.ts's) */
const MAX_DOWNLOADS = 256;

export type HeadStart = {
  /** the fetch context of the fetches started early and apply.ts's (null: none was made), for the stages after */
  contextP: Promise<FetchContext | null>;
  /** the queue of the fetches started early (null: none was made yet), for apply.ts to narrow and take from */
  queue: () => FetchQueue | null;
  /** a download or fetch it started is under way (fetchQueue.ts busy) */
  busy: () => boolean;
  /** the run is over: the fetches no one took and that are not under way are dropped */
  stop: () => void;
};

export const NO_HEAD_START: HeadStart = {contextP: Promise.resolve(null), queue: () => null, busy: () => false, stop: () => {}};

const resolutionOf = (e: LockEntry) => e.rawResolution ?? e.resolution;
/** the name of a resolution (`<name>@<reference>`, the name maybe scoped) */
const nameOf = (resolution: string) => resolution.slice(0, resolution.indexOf(`@`, 1));

/**
 * B's changed entries a focused install likely reaches, in lockfile order: those of a name `seed` takes, and the changed
 * entries those depend on (through B's changed entries only: an entry A's lockfile holds as it is was fetched for A).
 * Only an order of work: what the install fetches is the plan's
 */
export function reachedFrom(entries: Map<string, LockEntry>, seed: (name: string) => boolean): Array<LockEntry> {
  const byDescriptor = new Map<string, LockEntry>();
  for (const e of entries.values())
    for (const key of e.keys)
      byDescriptor.set(key, e);
  const reached = new Set<LockEntry>();
  const queue: Array<LockEntry> = [];
  for (const e of entries.values()) {
    let name: string;
    try {
      name = structUtils.stringifyIdent(structUtils.parseLocator(resolutionOf(e)));
    } catch {
      continue;
    }
    if (seed(name)) {
      reached.add(e);
      queue.push(e);
    }
  }
  while (queue.length > 0) {
    const e = queue.pop()!;
    for (const [name, range] of Object.entries(e.dependencies)) {
      const dep = byDescriptor.get(`${name}@${range}`);
      if (dep !== undefined && !reached.has(dep)) {
        reached.add(dep);
        queue.push(dep);
      }
    }
  }
  return [...entries.values()].filter(e => reached.has(e));
}

/**
 * (a focused tree A) The names the changed manifests of workspaces tree A installs depend on at B: a dependency a
 * workspace of the product adds is a package its install fetches (only the head start's choice of work). A `full`
 * workspace's dependencies of every kind, a `runtime` one's without devDependencies (focus-recursive's classes); a
 * manifest that does not read is left out
 */
export async function focusNamesOf(focusA: StateFocus, changes: Array<{path: string, to: string | null}>, bodyOf: (id: string) => Promise<Buffer | undefined> | undefined): Promise<Set<string>> {
  const names = new Set<string>();
  for (const {path: file, to} of changes) {
    const kind = focusA.classes[file === `package.json` ? `` : file.slice(0, -`/package.json`.length)];
    const body = to !== null && kind !== undefined && kind !== `cleared` ? await bodyOf(to) : undefined;
    if (body === undefined)
      continue;
    let manifest: any;
    try {
      manifest = JSON.parse(body.toString());
    } catch {
      continue;
    }
    for (const field of kind === `full` ? [`dependencies`, `devDependencies`, `optionalDependencies`] : [`dependencies`, `optionalDependencies`]) {
      for (const name of Object.keys(manifest?.[field] ?? {})) {
        names.add(name);
      }
    }
  }
  return names;
}

/**
 * Queues the fetches once the lockfile delta is known: the npm resolutions B's changed entries hold that A's do not (no
 * folder of tree A holds them, so apply.ts fetches those it places), whose archive is in neither the cache nor its
 * mirror. A focused tree A holds only what its product installs: there, only those its install likely reaches
 * (reachedFrom): entries of a name tree A holds (a version that moves), queued as soon as the delta is known, then those
 * of a name a changed manifest of a workspace tree A installs depends on at B (`focusNamesP`, once the manifest walk is
 * done: seconds, on a cold git), and what those depend on; this leaves out most of a lockfile's changes, the other
 * products'. Entries with conditions (a package for some platforms) are left to apply.ts. The expected size of an
 * archive is that of the archive in the cache of A's version of the name (a version bump keeps most of a package; the
 * median when there is none)
 */
export function startHeadStart({cwd, plugins, t, timings, counts, focusA, gateP, lockChangedP, lockDeltaP, stateBufP, stateFile, focusNamesP = Promise.resolve(null), deps = {}}: {
  cwd: string;
  plugins: any;
  t: Record<string, number>;
  timings: Record<string, number>;
  counts: Record<string, number>;
  focusA: StateFocus | null;
  /** the guards a run checks first: nothing starts when one stops it */
  gateP: Promise<unknown>;
  /** whether yarn.lock changed between A and B (git's file diff, known before the lockfile delta) */
  lockChangedP: Promise<boolean>;
  lockDeltaP: Promise<{changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}>;
  stateBufP: Promise<Buffer | null>;
  stateFile: string;
  /** (a focused tree A) the names that changed manifests of workspaces tree A installs depend on at B */
  focusNamesP?: Promise<Set<string> | null>;
  /** (tests) */
  deps?: {makeFetchContext?: typeof makeFetchContext, namesOf?: (stateFile: string, buf: Buffer) => {mayHave: (name: string) => boolean}, cores?: number};
}): HeadStart {
  const npmModule = npmModuleOf(plugins);
  if (npmModule === null)
    return NO_HEAD_START;

  let queue: FetchQueue | null = null;
  let stopped = false;
  // the candidates in rounds: the first once the delta is known, then (a focused tree A) those of the names the
  // changed manifests add
  const roundsP = (async () => {
    await gateP;
    const {changedEntriesA, changedEntriesB} = await lockDeltaP;
    const atA = new Set([...changedEntriesA.values()].map(resolutionOf));
    const isNew = (e: LockEntry) => !atA.has(resolutionOf(e)) && sourceKindOf(resolutionOf(e)) === `npm` && !e.other.some(o => o.startsWith(`conditions:`));
    if (!focusA) {
      const first = [...changedEntriesB.values()].filter(isNew);
      counts.headStartCandidates = first.length;
      return {changedEntriesA, first, moreP: Promise.resolve([] as Array<LockEntry>)};
    }
    const buf = await stateBufP;
    if (buf === null)
      return {changedEntriesA, first: [] as Array<LockEntry>, moreP: Promise.resolve([] as Array<LockEntry>)};
    const state = (deps.namesOf ?? ((file, whole) => new StateReader(file, whole)))(stateFile, buf);
    const first = reachedFrom(changedEntriesB, name => state.mayHave(name)).filter(isNew);
    counts.headStartCandidates = first.length;
    const moreP = focusNamesP.catch(() => null).then(names => {
      if (names === null || names.size === 0)
        return [];
      const queued = new Set(first);
      const more = reachedFrom(changedEntriesB, name => names.has(name)).filter(e => isNew(e) && !queued.has(e));
      counts.headStartCandidates += more.length;
      return more;
    });
    moreP.catch(() => {});
    return {changedEntriesA, first, moreP};
  })();
  roundsP.catch(() => {});
  // made while the lockfile delta is worked out, not after it (a few turns of reads, which the stages after the delta
  // leave few of): when yarn.lock changed, apply.ts likely fetches with it too
  const contextP = (async () => {
    await gateP;
    if (!await lockChangedP || stopped)
      return null;
    return await (deps.makeFetchContext ?? makeFetchContext)(cwd, plugins);
  })().catch(() => null);

  (async () => {
    const {changedEntriesA, first, moreP} = await roundsP;
    const ctx = await contextP;
    if (ctx === null || ctx.cache.immutable)
      return;
    // the archives in the cache of A's versions of a name, the largest (stat only for the names queued)
    const atA = new Map<string, Array<LockEntry>>();
    for (const ea of changedEntriesA.values())
      miscUtils.getArrayWithDefault(atA, nameOf(resolutionOf(ea))).push(ea);
    const sizes = new Map<string, number | null>();
    const sizeAtA = (name: string) => miscUtils.getFactoryWithDefault(sizes, name, () => {
      let size: number | null = null;
      for (const ea of atA.get(name) ?? []) {
        try {
          const file = ctx.cache.getLocatorPath(structUtils.parseLocator(resolutionOf(ea)), ea.checksum ?? null);
          const stat = file !== null ? fs.statSync(npath.fromPortablePath(file), {throwIfNoEntry: false}) : undefined;
          if (stat !== undefined) {
            size = Math.max(size ?? 0, stat.size);
          }
        } catch {}
      }
      return size;
    });
    let room = MAX_DOWNLOADS;
    let median = 0;
    const add = (list: Array<LockEntry>) => {
      const sized: Array<{e: LockEntry, pkg: any, size: number | null}> = [];
      for (const e of list) {
        try {
          sized.push({e, pkg: npmPackageOf(resolutionOf(e)), size: sizeAtA(nameOf(resolutionOf(e)))});
        } catch {}
      }
      const known = sized.map(x => x.size).filter((x): x is number => x !== null).sort((x, y) => x - y);
      if (known.length > 0)
        median = known[Math.floor(known.length / 2)];
      // (a stable sort: lockfile order among equal sizes)
      const order = sized.map(x => ({...x, size: x.size ?? median})).sort((x, y) => y.size - x.size).slice(0, room);
      if (order.length === 0)
        return;
      if (queue === null) {
        timings.headStartAtMs = Date.now() - t.start;
        // as many fetches at once as leave the planner's thread a core, within Yarn's pool
        const pool = Math.max(1, Number(ctx.configuration.get(`taskPoolConcurrency`)) || 1);
        queue = new FetchQueue(ctx, npmModule, Math.max(1, Math.min(pool, (deps.cores ?? nodeUtils.availableParallelism()) - 1)), {fetchEarly: true});
      }
      if (!deps.makeFetchContext && order.some(({e}) => e.integrity)) {
        try {
          queue.offload(cwd, order.filter(({e}) => e.integrity).map(({e, size}) => ({resolution: resolutionOf(e), checksum: e.checksum ?? null, integrity: e.integrity!, size})), counts, timings);
        } catch {
          counts.workerStartFailed = 1;
        }
      }
      room -= order.length;
      // one with a lockfile integrity is checked and read into a stored archive instead of Yarn's fetch: apply.ts
      // writes it straight from the tarball (fetchQueue.ts, Item kind)
      for (const {e, pkg, size} of order) {
        queue.add(resolutionOf(e), pkg, e.checksum ?? null, size, {integrity: e.integrity ?? null});
      }
    };
    if (stopped)
      return;
    add(first);
    const more = await moreP;
    if (stopped)
      return;
    add(more);
  })().catch(() => {});

  return {
    contextP,
    queue: () => queue,
    busy: () => queue?.busy === true,
    stop: () => {
      stopped = true;
      queue?.stop();
      // (counts) the downloads started before apply.ts narrowed the queue, those that failed, the last one's end
      counts.headStartStarted = queue?.earlyDownloads ?? 0;
      counts.headStartFailed = queue?.earlyDownloadsFailed ?? 0;
      // the fetches started before apply.ts narrowed the queue, those it did not write, those that failed
      counts.headStartFetches = queue?.earlyFetches ?? 0;
      counts.headStartFetchesUnused = queue?.earlyUnused ?? 0;
      counts.headStartFetchesFailed = queue?.earlyFailed ?? 0;
      // the stored archives started before apply.ts narrowed the queue, and those of them apply.ts took
      counts.headStartStores = queue?.earlyStores ?? 0;
      counts.headStartStoresTaken = queue?.earlyStoresTaken ?? 0;
      if (queue !== null && queue.lastDownloadAt > 0) {
        timings.headStartLastAtMs = queue.lastDownloadAt - t.start;
      }
    },
  };
}
