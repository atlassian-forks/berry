// `yarn install --delta [rev]`: the CI path.
//
// No project load, no resolution, no whole-graph hoist. Reads the files git
// says changed between A (the tree's install: the commit in the state file's
// header; <rev>, when given, must be that commit) and HEAD (B), the state
// file records of the names that change reaches, and places only those names.
// Prints the source delta and the node_modules folder delta; writes nothing to
// node_modules.

import path                                                                            from 'path';
import fs                                                                              from 'fs';
import {performance}                                                                   from 'perf_hooks';
import {DeltaResult, Guard, exactPathFor}                                              from './planner/common';
import {rulesInit, newSink, setSink, rulesEnabled, stopRuleOf, mergeSink, rulesReport} from './rules';
import {StateFileError, focusProductsWanted}                                           from './state';
import {runExactPath, ExactGuard}                                                      from './exact';
import {makeLimit, buildConcurrencyOf, runPackageBuilds, runWorkspaceScripts}          from './planner/scripts';
import {readChanges}                                                                   from './planner/changedFiles';
import {readSourceDelta}                                                               from './planner/sourceDelta';
import {openState}                                                                     from './planner/stateFile';
import {followExtensions}                                                              from './planner/extensions';
import {checkEntries}                                                                  from './planner/entryChecks';
import {seedChanges}                                                                   from './planner/seeds';
import {readManifestChanges}                                                           from './planner/manifestChanges';
import {workingUses}                                                                   from './planner/uses';
import {walkWindows}                                                                   from './planner/walkWindows';
import {peerDecisions}                                                                 from './planner/peerDecisions';
import {editWorkspaces}                                                                from './planner/workspaceEdits';
import {retargetUses}                                                                  from './planner/retargets';
import {changePackages}                                                                from './planner/changedPackages';
import {aliasSelfCopies}                                                               from './planner/aliases';
import {peerIdents}                                                                    from './planner/peerIdents';
import {walkAtB}                                                                       from './planner/walkAtB';
import {placementInputs}                                                               from './planner/placementInputs';
import {place}                                                                         from './planner/placement';
import {treeDelta}                                                                     from './planner/treeDelta';
import {applyPlan}                                                                     from './planner/applyPlan';
import {buildsAndScripts}                                                              from './planner/buildsAndScripts';
import type {BaseContext}                                                              from './planner/context';

export type {DeltaResult} from './planner/common';

/** How long a turn between the planner's stages lasts at most while the head start has work under way */
const TURN_MS = 2;

export async function runInstallDelta({cwd, rev, stdout, jsonOut, statePath, apply = false, plugins, cli}: {cwd: string, rev?: string, stdout: NodeJS.WritableStream, jsonOut?: string, statePath?: string, apply?: boolean, plugins?: any, cli?: any}): Promise<DeltaResult> {
  const t = {start: Date.now()} as Record<string, number>;
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const lap = (name: string) => {
    const now = Date.now();
    timings[name] = now - (t.last ?? t.start);
    t.last = now;
  };

  const result: DeltaResult = {rev: rev ?? null, commits: {a: ``, b: ``}, guard: null, deltaVersion: null, source: {changedFiles: [], manifests: [], lockfile: []}, folders: [], builds: [], applied: null, scripts: [], timings, counts};
  // NM_DELTA_RULES_OUT=<file>: the hand-written rules taken (rules.ts); each name's last placement counts
  rulesInit();
  const placementHits = new Map<string, ReturnType<typeof newSink>>();
  let rulesStop: {id: string, reason: string, exactEligible: boolean} | null = null;

  // Yarn's configuration.env: the environment a normal install starts with, so without the delta's own inputs
  const yarnEnv: Record<string, string | undefined> = {...process.env};
  delete yarnEnv.NM_DELTA_JSON;
  delete yarnEnv.NM_DELTA_STATE;
  delete yarnEnv.NM_DELTA_FOCUS;

  const cleanups: Array<Promise<void>> = [];
  const stops: Array<() => void> = [];
  let cleanupError: string | null = null;
  try {
    // the planner's stages (planner/*.ts) in order: each one reads what the ones before it returned
    const base: BaseContext = {cwd, rev, stdout, jsonOut, statePath, apply, plugins, cli, t, timings, counts, lap, result, placementHits, yarnEnv, cleanups, stops};
    // between stages, a turn of the event loop: the head start's downloads and fetches (planner/headStart.ts) go on
    // only when this thread is free, and most stages below run without a break. While one is under way, turns for up
    // to TURN_MS: a turn reads at most 2 MB from a socket (libuv's 32 reads of 64 KB), and a fetch takes a few turns
    // from its download to its conversion
    let busy = () => false;
    const turn = async () => {
      const until = performance.now() + TURN_MS;
      do {
        await new Promise<void>(resolve => setImmediate(resolve));
      } while (busy() && performance.now() < until);
    };
    const c1 = {...base, ...await readChanges(base)};
    busy = c1.headStart.busy;
    const c2 = {...c1, ...await readSourceDelta(c1)};
    const c3 = {...c2, ...await openState(c2)};
    await turn();
    const c4 = {...c3, ...followExtensions(c3)};
    const c5 = {...c4, ...await checkEntries(c4)};
    await turn();
    const c6 = {...c5, ...seedChanges(c5)};
    const c7 = {...c6, ...await readManifestChanges(c6)};
    await turn();
    const c8 = {...c7, ...workingUses(c7)};
    await turn();
    const c9 = {...c8, ...walkWindows(c8)};
    await turn();
    const c10 = {...c9, ...peerDecisions(c9)};
    await turn();
    const c11 = {...c10, ...editWorkspaces(c10)};
    retargetUses(c11);
    await turn();
    const c13 = {...c11, ...changePackages(c11)};
    await turn();
    const c14 = {...c13, ...aliasSelfCopies(c13)};
    const c15 = {...c14, ...peerIdents(c14)};
    await turn();
    const c16 = {...c15, ...walkAtB(c15)};
    await turn();
    const c17 = {...c16, ...placementInputs(c16)};
    await turn();
    place(c17);
    const c19 = {...c17, ...await treeDelta(c17)};
    const c20 = {...c19, ...await applyPlan(c19)};
    await buildsAndScripts(c20);
  } catch (error) {
    // (the exact path and a normal install fetch what they need themselves)
    for (const stop of stops)
      stop();
    setSink(null);
    if (rulesEnabled() && (error instanceof Guard || error instanceof StateFileError))
      rulesStop = {id: stopRuleOf(error.message), reason: error.message, exactEligible: error instanceof Guard && exactPathFor(error.message, true)};
    // the state file is read only before anything is written
    if (error instanceof Guard && exactPathFor(error.message, apply)) {
      // nothing is written yet: Yarn's own resolution and hoist decide B's tree instead (exact.ts)
      result.folders = [];
      result.scripts = [];
      result.applied = null;
      try {
        const te = Date.now();
        const exact = await runExactPath({cwd, cli, apply, timings, counts, plugins, statePath: statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`), focusProducts: focusProductsWanted()});
        result.exact = error.message;
        result.folders = exact.folders;
        result.applied = exact.applied;
        const buildLimit = makeLimit(buildConcurrencyOf(cwd));
        if (apply && exact.builds.length > 0)
          await runPackageBuilds({cwd, jobs: exact.builds, buildLimit, yarnEnv, plugins, timings});
        result.scripts = exact.scripts.scripts;
        if (apply && result.scripts.length > 0) {
          await runWorkspaceScripts({cwd, scripts: result.scripts, scripted: exact.scripts.scripted, buildLimit, yarnEnv, plugins, timings});
        }
        if (apply)
          await exact.finish();
        timings.exactTotalMs = Date.now() - te;
      } catch (exactError) {
        if (exactError instanceof ExactGuard)
          result.guard = `falling back to a normal install: ${error.message}; the exact path cannot stand in: ${exactError.message}`;
        else
          throw exactError;
      }
    } else if (error instanceof Guard || error instanceof StateFileError) {
      result.guard = `falling back to a normal install: ${error.message}`;
    } else {
      throw error;
    }
  } finally {
    for (const stop of stops)
      stop();
    // the removal of the folders that went (apply.ts) ran beside the scripts. The tree is complete without it: a
    // failure there is reported, not thrown
    const tw = Date.now();
    for (const r of await Promise.allSettled(cleanups)) {
      if (r.status === `rejected`) {
        cleanupError = String(r.reason?.message ?? r.reason);
        counts.cleanupFailed = 1;
      }
    }
    if (cleanups.length > 0) {
      timings.cleanupWaitMs = Date.now() - tw;
    }
  }

  timings.totalMs = Date.now() - t.start;

  if (rulesEnabled()) {
    for (const sk of placementHits.values())
      mergeSink(sk);
    const route = result.guard ? (rulesStop?.exactEligible ? `exact` : `full`) : result.exact ? `exact` : `fast`;
    // one line of JSON (a CI log prints it as `NM_DELTA_TRIAL RULES $(cat <file>)`; format in rules.ts)
    fs.writeFileSync(process.env.NM_DELTA_RULES_OUT!, `${JSON.stringify(rulesReport({v: 1, a: result.commits.a, b: result.commits.b, route, stop: rulesStop}))}\n`);
  }

  // Print
  const lines: Array<string> = [];
  const w = (s: string) => lines.push(s);
  w(`install --delta${rev !== undefined ? ` ${rev}` : ``}: A ${result.commits.a.slice(0, 12)} -> B ${result.commits.b.slice(0, 12)}`);
  // counts only: a dependency bump changes hundreds of entries; NM_DELTA_JSON=<file> writes them all
  w(`Source changes: ${result.source.manifests.length} package.json fields, ${result.source.lockfile.length} yarn.lock entries`);
  if (result.guard) {
    w(result.guard);
  } else {
    if (result.exact)
      w(`exact path (Yarn's own resolution, hoist and linker state; the fast path stopped at: ${result.exact})`);
    if (result.applied)
      w(`applied: ${JSON.stringify(result.applied)}`);
    else if (apply)
      w(`nothing to apply`);
    for (const sc of result.scripts)
      w(`workspace scripts ${sc.ran ? `ran` : `to run`}: ${sc.workspace} (${sc.scripts.join(`, `)})${typeof (sc as any).ms === `number` ? ` in ${(sc as any).ms} ms` : ``}`);
  }
  if (cleanupError !== null)
    w(`warning: the folders that went are not all removed from node_modules/.cache (${cleanupError})`);
  w(`timings ${JSON.stringify(timings)}`);
  w(`counts ${JSON.stringify(counts)}`);
  const seconds = `${(timings.totalMs / 1000).toFixed(1)}s`;
  if (result.guard)
    w(`Stopped after ${seconds}; nothing was written, the caller runs a full install (exit 3)`);
  else
    w(`Finished in ${seconds} using the ${result.exact ? `exact` : `fast`} path${apply ? `` : ` (dry run)`}`);
  stdout.write(`${lines.join(`\n`)}\n`);
  if (jsonOut)
    fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
