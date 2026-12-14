import {makeFetchContext}     from '../apply';
import {startPrefetch}        from '../prefetch';

import type {Base, From}      from './context';
import type {readSourceDelta} from './sourceDelta';

export type PrefetchArchivesInput =
  Base<`apply` | `counts` | `cwd` | `plugins` | `t`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `fetchContext`>;

// 2b. The downloads apply.ts makes, started while the planner works (prefetch.ts); and apply.ts's fetch context
export async function prefetchArchives(input: PrefetchArchivesInput) {
  const {apply, changedEntriesA, changedEntriesB, counts, cwd, fetchContext, plugins, t} = input;
  if (!apply || changedEntriesB.size === 0)
    return {prefetch: null, applyFetchContext: fetchContext};
  const ctx = fetchContext ?? await makeFetchContext(cwd, plugins);
  const prefetch = startPrefetch({ctx, plugins, t0: t.start, changedEntriesA, changedEntriesB});
  counts.prefetchStarted = prefetch?.size ?? 0;
  return {prefetch, applyFetchContext: ctx};
}
