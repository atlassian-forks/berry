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
import type {Writable}                                                                 from 'stream';
import {YarnVersion}                                                                   from '@yarnpkg/core';
import {DeltaResult, Guard, exactPathFor, INTERRUPTED, TREE_CHANGED}                   from './planner/common';
import {rulesInit, newSink, setSink, rulesEnabled, stopRuleOf, mergeSink, rulesReport} from './rules';
import {StateFileError, focusProductsWanted}                                           from './state';
import {lastWrittenBins}                                                               from './apply';
import {yarnStateHash, isApplying, applyingOwner, markApplying, clearApplying, forgetTree, stopBake, keptTree} from './treeState';
import {patchLayout}                                                                   from './yarnState';
import {runExactPath, ExactGuard}                                                      from './exact';
import {makeLimit, buildConcurrencyOf, runPackageBuilds, runWorkspaceScripts}          from './planner/scripts';
import {withDeltaReport}                                                               from './report';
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
import {buildsAndScripts, buildStep}                                                   from './planner/buildsAndScripts';
import type {BaseContext}                                                              from './planner/context';

export type {DeltaResult} from './planner/common';

const emptyResult = (rev: string | undefined): DeltaResult => ({yarnVersion: YarnVersion, rev: rev ?? null, commits: {a: ``, b: ``}, guard: null, stop: null, stopSubcase: null, exactStopSubcase: null, deltaVersion: null, source: {changedFiles: [], manifests: [], lockfile: []}, folders: [], builds: [], applied: null, scripts: [], timings: {}, counts: {}});

/** How long a turn between the planner's stages lasts at most while the head start has work under way */
const TURN_MS = 2;

async function runInstallDeltaCore({cwd, rev, stdout, jsonOut, statePath, apply = false, plugins, cli, beforeWrite}: RunOptions & {beforeWrite?: () => void}): Promise<DeltaResult> {
  const t = {start: Date.now()} as Record<string, number>;
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const lap = (name: string) => {
    const now = Date.now();
    timings[name] = now - (t.last ?? t.start);
    t.last = now;
  };

  const result: DeltaResult = {...emptyResult(rev), timings, counts};
  // NM_DELTA_RULES_OUT=<file>: the hand-written rules taken (rules.ts); each name's last placement counts
  rulesInit();
  const placementHits = new Map<string, ReturnType<typeof newSink>>();
  let rulesStop: {id: string, reason: string, exactEligible: boolean} | null = null;

  // Yarn's configuration.env: the environment a normal install starts with, so without the delta's own inputs
  const yarnEnv: Record<string, string | undefined> = {...process.env};
  delete yarnEnv.NM_DELTA_JSON;
  delete yarnEnv.NM_DELTA_STATE;
  delete yarnEnv.NM_DELTA_FOCUS;

  // the line a stop ends its step with
  const stopLine = (error: unknown) => {
    if (error instanceof Guard && exactPathFor(error.message, apply))
      return `the fast path stopped: ${error.message}`;
    if (error instanceof Guard || error instanceof StateFileError)
      return `falling back to a normal install: ${error.message}`;
    if (error instanceof ExactGuard)
      return `the exact path cannot stand in: ${error.message}`;
    return null;
  };

  await withDeltaReport({cwd, stdout, stopLine}, async report => {
    const cleanups: Array<Promise<void>> = [];
    const stops: Array<() => void> = [];
    let cleanupError: string | null = null;
    try {
      // the planner's stages (planner/*.ts) in order: each one reads what the ones before it returned
      const base: BaseContext = {cwd, rev, stdout, jsonOut, statePath, apply, plugins, cli, t, timings, counts, lap, report, result, placementHits, yarnEnv, cleanups, stops, beforeWrite};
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
      const focus = focusProductsWanted();
      report.info(`install --delta${rev !== undefined ? ` ${rev}` : ``}: A ${result.commits.a.slice(0, 12)} -> B ${result.commits.b.slice(0, 12)}${focus.length > 0 ? ` (${focus.join(`, `)})` : ``}`);
      const c19 = await report.step(`Planning step`, async () => {
        const c2 = {...c1, ...await readSourceDelta(c1)};
        const c3 = {...c2, ...await openState(c2)};
        await turn();
        const c4 = {...c3, ...followExtensions(c3)};
        const c5 = {...c4, ...await checkEntries(c4)};
        await turn();
        const c6 = {...c5, ...seedChanges(c5)};
        const c7 = {...c6, ...await readManifestChanges(c6)};
        await turn();
        // counts only: a dependency bump changes hundreds of entries; NM_DELTA_JSON=<file> writes them all
        report.info(`${result.source.manifests.length} package.json fields and ${result.source.lockfile.length} yarn.lock entries changed`);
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
        const c18 = {...c17, ...await treeDelta(c17)};
        report.info(`${result.folders.length} folders change`);
        return c18;
      });
      const c20 = apply
        ? await report.step(`Fetch and link step`, async () => {
          const c = {...c19, ...await applyPlan(c19)};
          report.info(appliedLine(result.applied));
          return c;
        })
        : {...c19, ...await applyPlan(c19)};
      await buildsAndScripts(c20);
    } catch (error) {
      // (the exact path and a normal install fetch what they need themselves)
      for (const stop of stops)
        stop();
      setSink(null);
      // the time the stage that stopped spent before the stop (a kept tree's report only)
      if (keptTree())
        lap(`stoppedMs`);
      // a stop before the first step (readChanges) has no step to print it in
      const line = stopLine(error);
      if (line !== null && !report.printedStop(error))
        report.info(line);
      if (error instanceof Guard || error instanceof StateFileError) {
        result.stop = stopRuleOf(error.message);
        result.stopSubcase = error.subcase;
      }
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
          if (apply)
            beforeWrite?.();
          // one run, two steps: Yarn's resolution and hoist until B's tree is known (onPlanned), then the writes
          let planned = () => {};
          const plannedNow = new Promise<void>(resolve => {
            planned = resolve;
          });
          const fetches = report.counter();
          const running = runExactPath({cwd, cli, apply, timings, counts, plugins, statePath: statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`), focusProducts: focusProductsWanted(), onPlanned: () => planned(), onFetched: fetches.set});
          await report.step(`Resolution step (exact path)`, () => Promise.race([plannedNow, running.then(() => {})]));
          const exact = !apply ? await running : await report.step(`Fetch and link step`, async () => {
            try {
              const e = await running;
              report.info(appliedLine(e.applied));
              return e;
            } finally {
              fetches.stop();
            }
          });
          result.exact = error.message;
          result.folders = exact.folders;
          result.applied = exact.applied;
          result.scripts = exact.scripts.scripts;
          if (apply) {
            const buildLimit = makeLimit(buildConcurrencyOf(cwd));
            await buildStep(report, exact.builds.map(b => b.ident), result.scripts, async () => {
              if (exact.builds.length > 0)
                await runPackageBuilds({cwd, jobs: exact.builds, buildLimit, yarnEnv, plugins, timings});
              if (result.scripts.length > 0) {
                await runWorkspaceScripts({cwd, scripts: result.scripts, scripted: exact.scripts.scripted, buildLimit, yarnEnv, plugins, timings});
              }
            });
            // validateProjectAfterInstall and afterAllInstalled: B's plugins, as a normal install runs them
            await report.step(`Post-install step`, () => exact.finish());
          }
          timings.exactTotalMs = Date.now() - te;
        } catch (exactError) {
          if (exactError instanceof ExactGuard) {
            result.guard = `falling back to a normal install: ${error.message}; the exact path cannot stand in: ${exactError.message}`;
            result.exactStopSubcase = exactError.subcase;
          } else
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
      if (cleanups.length > 0) {
        await report.step(`Cleanup step`, async () => {
          const tw = Date.now();
          for (const r of await Promise.allSettled(cleanups)) {
            if (r.status === `rejected`) {
              cleanupError = String(r.reason?.message ?? r.reason);
              counts.cleanupFailed = 1;
            }
          }
          timings.cleanupWaitMs = Date.now() - tw;
          if (cleanupError !== null) {
            report.warn(`the folders that went are not all removed from node_modules/.cache (${cleanupError})`);
          }
        });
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

    // for whoever reads a CI log; a developer gets them with NM_DELTA_VERBOSE=1 (NM_DELTA_JSON=<file> has them all)
    if (process.env.CI || process.env.NM_DELTA_VERBOSE === `1`) {
      report.info(`timings ${JSON.stringify(timings)}`);
      report.info(`counts ${JSON.stringify(counts)}`);
    }
    const total = report.duration(timings.totalMs);
    if (result.guard) {
      report.info(`Stopped after ${total}; nothing was written (exit 3)`);
    } else {
      report.info(`Done with the ${result.exact ? `exact` : `fast`} path in ${total}${apply ? `` : ` (dry run)`}`);
    }
  });
  if (jsonOut)
    fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function appliedLine(applied: Record<string, number> | null) {
  if (applied === null)
    return `nothing to apply`;
  return `fetched ${applied.fetched ?? 0} packages, wrote ${applied.written ?? 0} folders, linked ${applied.linked ?? 0}, removed ${applied.removed ?? 0}, ${applied.binLinks ?? 0} bin links`;
}

type RunOptions = {cwd: string, rev?: string, stdout: Writable, jsonOut?: string, statePath?: string, apply?: boolean, plugins?: any, cli?: any};

/**
 * `yarn install --delta`. node_modules is tree A, which the state file describes (CI restores both from the image;
 * elsewhere the bake after the last install writes it: treeState.ts). A run that writes marks the tree while it does
 * and lists what it wrote in node_modules/.yarn-state.yml; the state file then goes when .yarn-state.yml changed (it
 * describes the tree before the run). A stop comes before any write and leaves the tree as it was. CI's restored
 * tree (keptTree false) runs as before: none of this
 */
export async function runInstallDelta(opts: RunOptions): Promise<DeltaResult> {
  if (!opts.apply || !keptTree())
    return runInstallDeltaCore(opts);
  const {cwd, stdout, jsonOut} = opts;
  const statePath = opts.statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`);

  // a run that stopped part way left the tree between two installs: without .yarn-state.yml the normal install
  // writes every folder again
  // another run still writing it: this one leaves the tree to it
  const owner = applyingOwner(cwd);
  if (owner !== null) {
    const why = `${TREE_CHANGED}another --delta run (pid ${owner}) is writing node_modules`;
    const result: DeltaResult = {...emptyResult(opts.rev), guard: `falling back to a normal install: ${why}`, stop: stopRuleOf(why), stopSubcase: `delta-running`};
    stdout.write(`install --delta: falling back to a normal install: ${why}\n`);
    if (jsonOut)
      fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  if (isApplying(cwd)) {
    forgetTree(cwd, statePath);
    const why = `${INTERRUPTED}node_modules/.yarn-state.yml removed: the normal install writes every folder`;
    const result: DeltaResult = {...emptyResult(opts.rev), guard: `falling back to a normal install: ${why}`, stop: stopRuleOf(why), stopSubcase: `delta-interrupted`};
    stdout.write(`install --delta: falling back to a normal install: ${why}\n`);
    if (jsonOut)
      fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  // a bake still running describes the tree before this run
  const stopped = stopBake(cwd);
  if (stopped !== null)
    stdout.write(`install --delta: stopped the bake still running (pid ${stopped})\n`);

  const yarnStateBefore = yarnStateHash(cwd);
  let wrote = false;
  const beforeWrite = () => {
    if (!wrote) {
      wrote = true;
      markApplying(cwd);
    }
  };
  let result: DeltaResult;
  try {
    result = await runInstallDeltaCore({...opts, statePath, beforeWrite});
  } catch (error) {
    if (wrote)
      forgetTree(cwd, statePath);
    throw error;
  }
  if (result.guard) {
    clearApplying(cwd);
    return result;
  }
  // node_modules/.yarn-state.yml as the tree is (the exact path wrote Yarn's own)
  const tl = Date.now();
  if (!result.exact) {
    try {
      const rootName = JSON.parse(fs.readFileSync(path.join(cwd, `package.json`), `utf8`)).name;
      patchLayout(cwd, result.folders.map(f => ({folder: f.folder, to: f.to})), lastWrittenBins(), `${rootName}@workspace:.`);
    } catch (error) {
      forgetTree(cwd, statePath);
      throw error;
    }
  }
  if (yarnStateHash(cwd) !== yarnStateBefore)
    fs.rmSync(statePath, {force: true});
  clearApplying(cwd);
  result.timings.yarnStateMs = Date.now() - tl;
  if (jsonOut)
    fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
