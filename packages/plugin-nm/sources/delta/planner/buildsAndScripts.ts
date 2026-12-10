import {updateWorkspaceEntries}                                               from '../yarnState';
import {buildConcurrencyOf, makeLimit, runPackageBuilds, runWorkspaceScripts} from './scripts';
import {ScriptedWorkspace}                                                    from '../state';
import type {openState}                                                       from './stateFile';
import type {seedChanges}                                                     from './seeds';
import type {readManifestChanges}                                             from './manifestChanges';
import type {workingUses}                                                     from './uses';
import type {treeDelta}                                                       from './treeDelta';
import type {applyPlan}                                                       from './applyPlan';
import type {Base, From}                                                      from './context';

export type BuildsAndScriptsInput =
  Base<`apply` | `counts` | `cwd` | `plugins` | `result` | `timings` | `yarnEnv`>
  & From<typeof openState, `nodeChanged` | `state`>
  & From<typeof seedChanges, `addedScripted` | `wsRemoved`>
  & From<typeof readManifestChanges, `scriptsB`>
  & From<typeof workingUses, `changedUsers`>
  & From<typeof treeDelta, `builds`>
  & From<typeof applyPlan, `scripted` | `wsEntryChanges`>;

// 9b-10. Close the state file, then run package builds and workspace install scripts
export async function buildsAndScripts(input: BuildsAndScriptsInput) {
  const {
    addedScripted, apply, builds, changedUsers, counts, cwd, nodeChanged, plugins, result, scripted, scriptsB, state,
    timings, wsEntryChanges, wsRemoved, yarnEnv,
  } = input;
  counts.recordsRead = state.recordsRead;
  counts.stateBytesRead = state.bytesRead;
  state.close();

  if (apply && wsEntryChanges.size > 0 && !result.guard)
    counts.yarnStateWorkspaceEntries = updateWorkspaceEntries(cwd, wsEntryChanges);

  // Yarn's build step runs package builds and workspace scripts under one buildConcurrency limit
  counts.buildConcurrency = buildConcurrencyOf(cwd);
  const buildLimit = makeLimit(counts.buildConcurrency);

  // 9b. Builds of `built: true` packages (Yarn's build step, before the workspaces that use them), in the
  // `yarn run` fast path's runner (runFolderScript)
  if (apply && builds.size > 0)
    await runPackageBuilds({cwd, jobs: [...builds].map(([ident, locs]) => ({ident, locs})), buildLimit, yarnEnv, plugins, timings});

  // 10. Workspace install scripts Yarn would run again (G): their build hash covers the whole
  // dependency tree, so any package reached whose dependencies changed reruns them
  for (const w of scripted) {
    // a removed workspace has nothing left to run
    if (wsRemoved.some(r => r.path === w.cwd))
      continue;
    const edited = scriptsB.get(w.cwd);
    if (edited)
      w.scripts = edited.after;
    if (w.scripts.length === 0)
      continue;
    if (nodeChanged || changedUsers.has(w.ident) || w.reach.some(i => changedUsers.has(i)))
      result.scripts.push({workspace: w.cwd || `.`, scripts: w.scripts, ran: false});
  }
  // a workspace with install scripts at B and none at A (no build state at A): Yarn builds it
  for (const [wsPath, {name, before, after}] of scriptsB) {
    if (before.length > 0 || after.length === 0 || scripted.some(w => w.cwd === wsPath))
      continue;
    const w: ScriptedWorkspace = {name, cwd: wsPath, ident: `${name}@workspace:${wsPath || `.`}`, scripts: after, reach: []};
    scripted.push(w);
    result.scripts.push({workspace: wsPath || `.`, scripts: after, ran: false});
  }
  for (const w of addedScripted) {
    scripted.push(w);
    result.scripts.push({workspace: w.cwd || `.`, scripts: w.scripts, ran: false});
  }
  counts.changedUsers = changedUsers.size;
  if (apply && result.scripts.length > 0)
    await runWorkspaceScripts({cwd, scripts: result.scripts, scripted, buildLimit, yarnEnv, plugins, timings});
}
