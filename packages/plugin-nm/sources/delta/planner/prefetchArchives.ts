import {FetchContext, makeFetchContext} from '../apply';
import {Prefetch, startPrefetch}        from '../prefetch';

import type {Base, From}                from './context';
import type {checkEntries}              from './entryChecks';
import type {readSourceDelta}           from './sourceDelta';

export type PrefetchArchivesInput =
  Base<`apply` | `counts` | `cwd` | `plugins` | `t`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `fetchContext`>
  & From<typeof checkEntries, `configuration`>;

// 5b. The downloads apply.ts makes, started while the planner works (prefetch.ts), and apply.ts's fetch context (with
// checkEntries' configuration): both made beside the stages that follow; applyPlan awaits them
export function prefetchArchives(input: PrefetchArchivesInput): {prefetch: Promise<Prefetch | null>, applyFetchContext: Promise<FetchContext | null>} {
  const {apply, changedEntriesA, changedEntriesB, configuration, counts, cwd, fetchContext, plugins, t} = input;
  if (!apply || changedEntriesB.size === 0)
    return {prefetch: Promise.resolve(null), applyFetchContext: Promise.resolve(fetchContext)};
  const applyFetchContext = fetchContext !== null ? Promise.resolve(fetchContext) : makeFetchContext(cwd, plugins, configuration);
  const prefetch = applyFetchContext.then(ctx => {
    const started = startPrefetch({ctx, plugins, t0: t.start, changedEntriesA, changedEntriesB});
    counts.prefetchStarted = started?.size ?? 0;
    return started;
  });
  // (an error making the context is thrown where it is awaited)
  applyFetchContext.catch(() => {});
  prefetch.catch(() => {});
  return {prefetch, applyFetchContext};
}
