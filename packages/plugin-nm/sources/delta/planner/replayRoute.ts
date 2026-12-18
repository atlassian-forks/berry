import {Guard}            from './common';
import {walkAtB}          from './walkAtB';
import {replayAtB}        from './replayB';
import {treeDelta}        from './treeDelta';
import {applyPlan}        from './applyPlan';
import {buildsAndScripts} from './buildsAndScripts';
import {yarnReplayB}      from './replayYarn';
import {lockGraphB}       from './lockGraph';
import {devirt}           from './lockfile';
import type {FolderChange} from '../apply';
import {ruleHit}          from '../rules';
import type {ReplayB}     from './replayB';

// The replay path: where the planner stops, tree B comes from Yarn's own hoist() of B's rebuilt input instead
// (planner/replayB.ts), its difference from tree A is the plan, and the fast path's tree delta, writer, bins, state
// files and scripts carry it out. Where the rebuild has no input (a stop the planner went past, `ctx.replayYarn`;
// tree B's walk stops; the bake did not verify it), Yarn's own resolution of B gives the input
// (planner/replayYarn.ts). `ctx` is the last context the stages built (ci.ts); the stages up to peerIdents must have
// run. A Guard thrown here leaves nothing written (a normal install runs); an error once applyPlan writes is the fast
// path's own
export async function replayRoute(ctx: any, progress: {applying: boolean}, appliedLine: (applied: Record<string, number> | null) => string): Promise<void> {
  const t0 = Date.now();
  const {apply, report, state, result, timings, counts, S, placed} = ctx;
  if (ctx.wsBins === undefined)
    throw new Guard(`replay path: the planner stopped before its inputs were read`, `replay-no-inputs`);
  let c16: any = ctx;
  let cR: any = null;
  let r: ReplayB | null = null;
  // why the walk record's rebuild gave no tree B
  let whyWalk: string | null = ctx.replayYarn ? `the planner went past ${ctx.replayYarn.length} stop(s)` : null;
  if (whyWalk === null && !ctx.graphAtB) {
    try {
      c16 = {...ctx, ...walkAtB(ctx)};
    } catch (error) {
      if (!(error instanceof Guard))
        throw error;
      whyWalk = error.message;
      c16 = {...ctx, innerWsOrderB: null};
    }
  }
  if (whyWalk === null) {
    cR = c16.replayB ? c16 : {...c16, ...replayAtB(c16)};
    r = cR.replayB();
    if (r === null)
      whyWalk = cR.replayWhyB() ?? `no replay`;
  }
  // tree B's input straight from B's lockfile and workspaces (lockGraph.ts), before Yarn's own resolution
  let fromLock = false;
  if (r === null && process.env.NM_DELTA_REPLAY_LOCK !== `0`) {
    const tl = Date.now();
    try {
      const lg = await lockGraphB(c16);
      const cL = {...c16, ...replayAtB({...c16, graphAtB: () => lg})};
      r = cL.replayB();
      if (r !== null) {
        cR = cL;
        fromLock = true;
        ruleHit(`replay-from-lockfile`, whyWalk ?? ``);
      } else {
        whyWalk = `${whyWalk}; from the lockfile: ${cL.replayWhyB()}`;
      }
    } catch (error) {
      // nothing is written yet: any failure leaves tree B to Yarn's own resolution
      whyWalk = `${whyWalk}; from the lockfile: ${error instanceof Error ? error.message : String(error)}`;
    }
    timings.replayLockRouteMs = Date.now() - tl;
  }
  if (r === null) {
    const ty = Date.now();
    const y: ReplayB = await yarnReplayB({cli: ctx.cli, cwd: ctx.cwd, statePath: ctx.statePath, timings, counts});
    timings.replayYarnRouteMs = Date.now() - ty;
    r = y;
    cR = {...c16, replayB: () => y, replayWhyB: () => null};
    ruleHit(`replay-from-yarn`, whyWalk ?? ``);
  }
  const bo = state.get(`\u0000binorder`) as {layout: Array<[string, string]>} | null;
  if (!bo)
    throw new Guard(`replay path: the state has no tree A layout`, `replay-no-layout`);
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
  report.info(whyWalk === null
    ? `replay path: Yarn's hoist of tree B rebuilt from the walk record; ${result.folders.length} folders change`
    : fromLock
      ? `replay path: Yarn's hoist of tree B built from B's lockfile and workspaces (${whyWalk}); ${result.folders.length} folders change`
      : `replay path: Yarn's resolution and hoist of tree B (${whyWalk}); ${result.folders.length} folders change`);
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
