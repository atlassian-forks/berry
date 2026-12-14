import {FetchContext, makeFetchContext} from '../apply';
import {Prefetch, startPrefetch}        from '../prefetch';

import type {Base, From}                from './context';
import type {checkEntries}              from './entryChecks';
import type {readSourceDelta}           from './sourceDelta';

export type PrefetchArchivesInput =
  Base<`apply` | `counts` | `cwd` | `plugins` | `t`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `fetchContext`>
  & From<typeof checkEntries, `configuration`>;

// 5b. The fetches apply.ts makes, started while the planner works (prefetch.ts), and apply.ts's fetch context (with
// checkEntries' configuration): both made beside the stages that follow; applyPlan awaits them. cancelPrefetch (a stop,
// or the end of the run) holds back every fetch not started yet, also before the context is made
export function prefetchArchives(input: PrefetchArchivesInput): {prefetch: Promise<Prefetch | null>, applyFetchContext: Promise<FetchContext | null>, cancelPrefetch: () => void} {
  const {apply, changedEntriesA, changedEntriesB, configuration, counts, cwd, fetchContext, plugins, t} = input;
  if (!apply || changedEntriesB.size === 0)
    return {prefetch: Promise.resolve(null), applyFetchContext: Promise.resolve(fetchContext), cancelPrefetch: () => {}};
  // a context that cannot be made here is left to apply.ts, which makes one only when it fetches
  const applyFetchContext = fetchContext !== null ? Promise.resolve(fetchContext) : makeFetchContext(cwd, plugins, configuration).catch(() => null);
  let cancelled = false;
  const prefetch = applyFetchContext.then(ctx => {
    if (ctx === null || cancelled)
      return null;
    const started = startPrefetch({ctx, t0: t.start, changedEntriesA, changedEntriesB});
    counts.prefetchStarted = started.size;
    return started;
  });
  prefetch.catch(() => {});
  const cancelPrefetch = () => {
    cancelled = true;
    void prefetch.then(p => p?.cancel(), () => {});
  };
  return {prefetch, applyFetchContext, cancelPrefetch};
}
