import type {HoisterTree}                                                 from '@yarnpkg/nm';
import fs                                                                 from 'fs';

import {creationOrder}                                                    from '../binOrder';
import {ReplayRecord, ReplayUnsupported, buildReplayTree, replayHoist}  from '../hoistReplay';
import {ruleHit}                                                          from '../rules';
import {hoisterIdentOf}                                                   from '../placer';
import {DEP_FIELDS}                                                       from './common';
import type {readSourceDelta}                                             from './sourceDelta';
import type {openState}                                                   from './stateFile';
import type {walkAtB}                                                     from './walkAtB';
import type {Base, From}                                                  from './context';

export type ReplayAtBInput =
  Base<`timings`>
  & From<typeof readSourceDelta, `manifests`>
  & From<typeof openState, `state`>
  & From<typeof walkAtB, `graphAtB`>;

// a workspace's peers the hoister sees: the ones it does not also depend on (buildPackageTree peerCandidates)
const wsPeers = (m: any) => {
  const deps = new Set(DEP_FIELDS.flatMap(f => Object.keys(m?.[f] ?? {})));
  return [...new Set([...Object.keys(m?.peerDependencies ?? {}), ...Object.keys(m?.peerDependenciesMeta ?? {})])].filter(p => !deps.has(p)).sort().join(`,`);
};

/** Tree B's hoister input: B's walk graph rebuilt with the bake's `\0replay` peers and fallbacks, or why there is none */
const rebuildFromWalk = ({graphAtB, manifests}: ReplayAtBInput, rr: ReplayRecord): HoisterTree | string => {
  const wg = graphAtB();
  if (wg === null)
    return `no walk graph at B`;
  for (const [f, {a, b}] of manifests)
    if (!rr.wsPeersCleared && b && f.endsWith(`package.json`) && wsPeers(a) !== wsPeers(b))
      return `${f} changes the peers its workspace does not depend on`;
  try {
    return buildReplayTree(wg.g, wg.innerKeys, {
      peersOf: i => wg.fbB.has(i) ? undefined : rr.peers[i],
      fbOf: i => {
        const b = wg.fbB.get(i);
        if (b)
          return b;
        const a = rr.fb[i];
        const edits = wg.edgeEditsB.get(i);
        if (a && edits && Object.keys(a).some(n => edits.has(n)))
          throw new ReplayUnsupported(`${i}: a dependency a peer falls back to changes`);
        return a;
      },
    }, wg.order).tree;
  } catch (e) {
    if (e instanceof ReplayUnsupported)
      return e.message;
    throw e;
  }
};

export type ReplayB = {
  /** tree B's folders in populateNodeModulesTree's order, with their hoister locators */
  layout: Array<[string, string]>;
  /** buildLocationTree's creation order of tree B's directories (binOrder.ts) */
  created: Map<string, number>;
  /** a name's folders at B: container -> ident (devirtualised), as the placer keeps them */
  hostsOf: (name: string) => Map<string, string>;
};

/** A replayed tree B from its layout (populateNodeModulesTree's order) */
export function replayOf(layout: Array<[string, string]>): ReplayB {
  let byName: Map<string, Map<string, string>> | null = null;
  return {
    layout,
    created: creationOrder(layout),
    hostsOf: name => {
      if (byName === null) {
        byName = new Map();
        for (const [f, l] of layout) {
          const at = f.lastIndexOf(`node_modules/`);
          const n = f.slice(at + `node_modules/`.length);
          let m = byName.get(n);
          if (!m)
            byName.set(n, m = new Map());
          m.set(f.slice(0, at).replace(/\/$/, ``), hoisterIdentOf(l));
        }
      }
      return new Map(byName.get(name) ?? []);
    },
  };
}

// 4c. Tree B from Yarn's own hoister (hoistReplay.ts), on demand: B's walk graph rebuilt into the hoister input and
// hoisted again, from a bake whose replay gave tree A. The .bin picks and the stops it answers check the whole plan
// against it before anything is written (applyPlan.ts)
export function replayAtB(input: ReplayAtBInput) {
  const {state, timings} = input;
  let out: ReplayB | null | undefined;
  let why: string | null = null;
  const replayB = (): ReplayB | null => {
    if (out !== undefined)
      return out;
    out = null;
    const t0 = Date.now();
    why = (() => {
      const rr = state.get<ReplayRecord>(`\u0000replay`);
      if (!rr?.ok)
        return rr ? `not verified at the bake (${rr.why})` : `no replay record`;
      const tree = rebuildFromWalk(input, rr);
      if (typeof tree === `string`)
        return tree;
      timings.replayBuildMs = Date.now() - t0;
      const th = Date.now();
      const layout = replayHoist(tree);
      timings.replayHoistMs = Date.now() - th;
      out = replayOf(layout);
      return null;
    })();
    timings.replayMs = Date.now() - t0;
    if (why !== null)
      ruleHit(`replay-b-unused`, why);
    return out;
  };
  // development only (never set in production): NM_DELTA_REPLAY_OUT=<file> writes the replayed tree B before placement
  if (process.env.NM_DELTA_REPLAY_OUT) {
    const r = replayB();
    fs.writeFileSync(process.env.NM_DELTA_REPLAY_OUT, JSON.stringify({ms: timings.replayMs, buildMs: timings.replayBuildMs, hoistMs: timings.replayHoistMs, why, layout: r?.layout ?? null}));
  }
  return {replayB, replayWhyB: () => why};
}
