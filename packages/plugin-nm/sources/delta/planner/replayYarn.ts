import type {Project, InstallOptions}                      from '@yarnpkg/core';
import {buildPackageTree, hoist}                           from '@yarnpkg/nm';
import path                                                from 'path';
import {PassThrough}                                       from 'stream';

import {buildPnpApi}                                       from '../graph';
import {replayLayout}                                      from '../hoistReplay';
import {patchPrePeer, diffPrePeer, PrePeerRecord}          from '../prepeer';
import {focusProductsWanted, StateReader}                  from '../state';
import {Guard}                                             from './common';
import {replayOf, ReplayB}                                 from './replayB';

// The replay path's tree B where the walk record's rebuild has no input: a stop the planner went past
// (common.ts deferToReplay), tree B's walk stopping, or a bake that did not verify the rebuild. Yarn resolves B
// itself (AFM's root install command stopped after its resolution step: runRootResolution), then
// buildPackageTree and hoist() as the node-modules linker runs them; the layout is read off the hoister's result
// the way the bake reads tree A's (hoistReplay.ts replayLayout). Nothing is written
export async function yarnReplayB({cli, cwd, statePath, timings, counts}: {cli: any, cwd: string, statePath?: string, timings: Record<string, number>, counts: Record<string, number>}): Promise<ReplayB> {
  if (!cli)
    throw new Guard(`replay path: no command line to run the root install command in`, `replay-no-cli`);
  const t0 = Date.now();
  let got: {layout: Array<[string, string]>} | {error: string} | null = null;
  const hook = async (project: Project, opts: InstallOptions) => {
    const t = Date.now();
    const {pnpApi, hoistingLimitsByCwd, selfReferencesByCwd} = await buildPnpApi(project, {cache: (opts as any).cache ?? null, report: opts.report});
    const {packageTree, hoistingLimits, errors} = buildPackageTree(pnpApi, {pnpifyFs: false, validateExternalSoftLinks: true, hoistingLimitsByCwd, project, selfReferencesByCwd});
    timings.replayYarnTreeMs = Date.now() - t;
    if (errors.length > 0) {
      got = {error: errors.map(e => e.text).join(`; `)};
      return;
    }
    const th = Date.now();
    got = {layout: replayLayout(hoist(packageTree, {hoistingLimits}))};
    timings.replayHoistMs = Date.now() - th;
  };
  const {exitCode, output} = await runRootResolution({cli, statePath: statePath ?? process.env.NM_DELTA_STATE ?? path.join(cwd, `node_modules/.yarn-delta-state`), focusProducts: focusProductsWanted(), counts, timings, hook});
  const res = got as {layout: Array<[string, string]>} | {error: string} | null;
  if (res === null)
    throw new Guard(`replay path: the root install command stopped before its resolution step was done (exit code ${exitCode}: ${output().split(`\n`).filter(l => l.trim()).slice(-3).join(` | `)})`, `replay-resolution-stopped`);
  if (`error` in res)
    throw new Guard(`replay path: Yarn's package tree has errors: ${res.error}`, `replay-tree-errors`);
  timings.replayYarnMs = Date.now() - t0;
  counts.replayYarn = 1;
  return replayOf(res.layout);
}

/**
 * AFM's root install command (`workspaces focus-recursive --mode trust-lockfile`), stopped by `hook` right after its
 * resolution step (Project.install calls it while it is set; nothing is written), with the bake's prepared graph
 * standing in for Yarn's resolver where it can (format 8). The replay path's tree B where the walk record's rebuild has none
 */
export async function runRootResolution({cli, statePath, focusProducts, counts, timings, hook}: {cli: any, statePath?: string, focusProducts: Array<string>, counts: Record<string, number>, timings: Record<string, number>, hook: (project: Project, opts: InstallOptions) => Promise<void>}): Promise<{exitCode: number, output: () => string}> {
  const out = new PassThrough();
  const chunks: Array<Buffer> = [];
  out.on(`data`, (c: Buffer) => chunks.push(c));
  // Project.install calls this hook after resolution while it is set (in-process: no nested install sees it)
  const prevHook = (globalThis as any).__yarnNmDeltaAfterResolution;
  (globalThis as any).__yarnNmDeltaAfterResolution = hook;
  // the bake's prepared graph (format 8): Yarn's resolver and preparePackage run only for what it cannot vouch for
  let prePeer: PrePeerRecord | null = null;
  if (statePath && process.env.NM_DELTA_REPLAY_PREPEER !== `0`) {
    const tr = Date.now();
    try {
      const state = new StateReader(statePath);
      prePeer = state.get<PrePeerRecord>(`\u0000prepeer`);
      state.close();
    } catch {}
    timings.replayPrePeerReadMs = Date.now() - tr;
  }
  const verify = process.env.NM_DELTA_REPLAY_PREPEER === `verify`;
  let patched: any = null;
  if (prePeer !== null) {
    (globalThis as any).__yarnNmDeltaPrePeer = async ({project, resolver, resolveOptions}: any) => {
      const tp = Date.now();
      patched = await patchPrePeer(project, resolver, resolveOptions, prePeer!, counts);
      timings.replayPrePeerPatchMs = Date.now() - tp;
      // verify: Yarn's loop runs as well and the two graphs are compared before the peer pass
      return verify ? null : patched;
    };
    if (verify) {
      (globalThis as any).__yarnNmDeltaPrePeerCapture = async (maps: any) => {
        counts.prePeerVerifyDiffs = patched ? diffPrePeer(maps, patched) : -1;
      };
    }
  }
  let exitCode: number;
  try {
    exitCode = await cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`, ...focusProducts], {stdout: out, stderr: out});
  } finally {
    delete (globalThis as any).__yarnNmDeltaPrePeer;
    delete (globalThis as any).__yarnNmDeltaPrePeerCapture;
    if (typeof prevHook === `undefined`)
      delete (globalThis as any).__yarnNmDeltaAfterResolution;
    else
      (globalThis as any).__yarnNmDeltaAfterResolution = prevHook;
  }
  return {exitCode, output: () => Buffer.concat(chunks).toString(`utf8`)};
}
