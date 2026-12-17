import crypto             from 'crypto';
import {StateReader}      from '../state';
import {deltaVersionOf}   from '../tooling';
import {Guard}            from './common';
import {ruleHit}          from '../rules';
import type {readChanges} from './changedFiles';
import type {Base, From}  from './context';

export type OpenStateInput =
  Base<`counts` | `lap`>
  & From<typeof readChanges, `a` | `lockARawP` | `rootManifestAP` | `stateBufP` | `stateFile` | `stateFormat` | `stateHeader`>;

// 3. State file: tree A's records, checked against the Node version, the lockfile and the root manifest
export async function openState(input: OpenStateInput) {
  const {a, counts, lap, lockARawP, rootManifestAP, stateBufP, stateFile, stateFormat, stateHeader} = input;
  const state = new StateReader(stateFile, (await stateBufP) ?? undefined);
  // the format, bake commit and deltaVersion were checked from the header above; the file must not have changed since
  if (state.header.format !== stateFormat || state.header.bakeCommit !== a || deltaVersionOf(state.header.deltaVersion) !== deltaVersionOf(stateHeader.deltaVersion))
    throw new Guard(`state file was baked at ${state.header.bakeCommit}, not ${a} (it changed while install --delta read it)`, `state-file-was-baked-not-2`);
  // Yarn's build hash starts from the Node version: another Node rebuilds every built package and workspace
  // Yarn's build hash starts from the Node version (Project.ts globalHash): under another Node than tree A's
  // install (the bake's), every built package and every workspace with install scripts builds again
  const nodeChanged = state.header.nodeVersion !== process.versions.node;
  if (nodeChanged) {
    counts.nodeChanged = 1;
    ruleHit(`node-version-changed`, `${state.header.nodeVersion} -> ${process.versions.node}`);
  }
  // the bake hashed the file as written (not the planner's full-format view of it)
  const lockAHash = crypto.createHash(`sha256`).update(await lockARawP).digest(`hex`);
  if (state.header.lockfileSha256 !== lockAHash)
    throw new Guard(`state file lockfile does not match ${a}`, `state-file-lockfile-does-not`);
  const rootManifestA = await rootManifestAP;
  if (rootManifestA === null || state.header.rootManifestSha256 !== crypto.createHash(`sha256`).update(rootManifestA).digest(`hex`))
    throw new Guard(`state file root manifest does not match ${a}`, `state-file-root-manifest-does`);
  lap(`stateOpenMs`);
  return {state, nodeChanged};
}
