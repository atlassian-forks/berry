import {Guard}            from './common';
import {walkAtB}          from './walkAtB';
import {replayAtB}        from './replayB';
import {treeDelta}        from './treeDelta';
import {applyPlan}        from './applyPlan';
import {buildsAndScripts} from './buildsAndScripts';
import {devirt}           from './lockfile';
import type {FolderChange} from '../apply';

// The replay path: where the planner stops and the exact path would run, tree B comes from Yarn's own hoist() of
// B's rebuilt input instead (planner/replayB.ts), its difference from tree A is the plan, and the fast path's
// tree delta, writer, bins, state files and scripts carry it out. `ctx` is the last context the stages built
// (ci.ts); the stages up to peerIdents must have run. A Guard thrown here leaves nothing written (the exact path
// runs); an error once applyPlan writes is the fast path's own
export async function replayRoute(ctx: any, progress: {applying: boolean}, appliedLine: (applied: Record<string, number> | null) => string): Promise<void> {
  const t0 = Date.now();
  const {apply, report, state, result, timings, counts, S, placed} = ctx;
  if (ctx.wsBins === undefined)
    throw new Guard(`replay path: the planner stopped before its inputs were read`);
  let c16: any = ctx;
  if (!ctx.graphAtB) {
    try {
      c16 = {...ctx, ...walkAtB(ctx)};
    } catch (error) {
      // no walk at B: the walk record's rebuild has no input
      if (error instanceof Guard)
        throw new Guard(`replay path: ${error.message}`);
      throw error;
    }
  }
  const cR = c16.replayB ? c16 : {...c16, ...replayAtB(c16)};
  const r = cR.replayB();
  if (r === null)
    throw new Guard(`replay path: ${cR.replayWhyB() ?? `no replay`}`);
  const bo = state.get(`\u0000binorder`) as {layout: Array<[string, string]>} | null;
  if (!bo)
    throw new Guard(`replay path: the state has no tree A layout`);
  // the names whose folders differ between tree A and the replayed tree B, and every name the planner touched
  const nameOf = (f: string) => f.slice(f.lastIndexOf(`node_modules/`) + `node_modules/`.length);
  const a = new Map(bo.layout.map(([f, l]) => [f, devirt(l)] as const));
  const names = new Set<string>(S);
  const replayFolders: Array<FolderChange> = [];
  for (const [f, l] of r.layout) {
    const from = a.get(f) ?? null;
    if (from !== devirt(l)) {
      names.add(nameOf(f));
      replayFolders.push({folder: f, from, to: devirt(l)});
    }
    a.delete(f);
  }
  for (const [f, from] of a) {
    names.add(nameOf(f));
    replayFolders.push({folder: f, from, to: null});
  }
  for (const name of names) {
    S.add(name);
    placed.set(name, r.hostsOf(name));
  }
  counts.replayNames = names.size;
  result.folders = [];
  result.builds = [];
  timings.replayPlanMs = Date.now() - t0;
  const c19 = {...cR, replayPlaced: names, ...await treeDelta({...cR, replayFolders})};
  report.info(`replay path: Yarn's hoist of tree B rebuilt from the walk record; ${result.folders.length} folders change`);
  progress.applying = true;
  const c20 = apply
    ? await report.step(`Fetch and link step`, async () => {
      const c = {...c19, ...await applyPlan(c19)};
      report.info(appliedLine(result.applied));
      return c;
    })
    : {...c19, ...await applyPlan(c19)};
  await buildsAndScripts(c20);
}
