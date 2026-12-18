// Types and small helpers every planner stage shares

import {PlacerResult}               from '../placer';
import {DELTA_VERSION, CORE_CHANGE} from '../tooling';
import {ruleHit}                    from '../rules';

export const sameHosts = (a: PlacerResult, b: PlacerResult) => {
  if (a.hosts.size !== b.hosts.size || a.selfHosts.size !== b.selfHosts.size)
    return false;
  for (const [c, i] of a.hosts)
    if (b.hosts.get(c) !== i)
      return false;
  for (const c of a.selfHosts)
    if (!b.selfHosts.has(c))
      return false;
  return true;
};

export const DEP_FIELDS = [`dependencies`, `devDependencies`, `optionalDependencies`] as const;

/** A workspace's dependencies as Yarn reads them: Manifest.load puts optionalDependencies over dependencies, and
 * WorkspaceResolver builds `new Map([...dependencies, ...devDependencies])`, so devDependencies win */
export function workspaceDeps(m: any) {
  const out = new Map<string, string>();
  for (const field of [`dependencies`, `optionalDependencies`, `devDependencies`] as const)
    for (const [n, r] of Object.entries<string>(m?.[field] ?? {}))
      out.set(n, r);
  return out;
}
export const MAX_ROUNDS = 50;

/** a stop; `subcase` names the branch of the check that fired (reported as `stopSubcase`) */
export class Guard extends Error {
  constructor(message: string, readonly subcase: string | null = null) {
    super(message);
  }
}

/** whether tree A's state has a record of `name` for a sub-case code; null when the read fails, so the stop stays */
export function recordedInTreeA(state: {get: (key: string) => unknown}, name: string): boolean | null {
  try {
    return state.get(name) !== null;
  } catch {
    return null;
  }
}

// Stops the planner records and goes past (`deferToReplay`): tree B then comes from Yarn's own resolution and hoist
// (planner/replayYarn.ts), and the stages after the stop only feed the writer (bins, builds, scripts, state files)
let deferred: Array<string> = [];
let deferredCodes: Array<string | null> = [];
// a deferred stop where Yarn reads a package from disk, not from B's lockfile (lockGraph.ts cannot build tree B)
let staleLock: string | null = null;
// only the stages up to peerIdents go past a stop: after them a stop throws (the replay path stands in for it)
let deferring = false;
export const deferredStops = (): ReadonlyArray<string> => deferred;
export const deferredSubcases = (): ReadonlyArray<string | null> => deferredCodes;
export const lockfileStaleStop = () => staleLock;
export function resetDeferredStops() {
  deferred = [];
  deferredCodes = [];
  staleLock = null;
  deferring = true;
}
export function closeDeferrals() {
  deferring = false;
}
/** true: the stop is recorded and the caller goes on as if the case it stops on were absent; false: throw it */
export function deferToReplay(reason: string, {lockfileStale = false, subcase = null}: {lockfileStale?: boolean, subcase?: string | null} = {}): boolean {
  if (!deferring || process.env.NM_DELTA_REPLAY === `0` || process.env.NM_DELTA_REPLAY_YARN === `0`)
    return false;
  deferred.push(reason);
  deferredCodes.push(subcase);
  if (lockfileStale)
    staleLock ??= reason;
  ruleHit(`replay-deferred-stop`, reason);
  return true;
}

/** a case the planner does not model: the stop goes to the replay path, which takes tree B from Yarn (deferToReplay) */
export function stopOrDefer(why: string, subcase: string | null = null) {
  if (!deferToReplay(why, {subcase}))
    throw new Guard(why, subcase);
}

export type LockEntry = {
  keys: Array<string>;
  /** the hoister's ident (hoisterIdent of the lockfile resolution) */
  resolution: string;
  /** the lockfile resolution as written */
  rawResolution?: string;
  version?: string;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  peerMeta: Array<string>;
  checksum?: string;
  /** the integrity of the package's archive (`sha512-<base64>`), when the lockfile records it */
  integrity?: string;
  other: Array<string>;
};

export type Use = {c: string, u: string, i: string, p: number, pu?: 1, soft?: 1, peer?: 1, pn?: Array<string>, self?: 1 | 2, pr?: Record<string, string>, r?: string, root?: 1, dm?: Array<[string, string]>, mmb?: Array<string>, ph?: string, alts?: Array<string>, rm?: {i: string, mmb: Array<string>}};

/** A use with every field present in one order (absent ones undefined): all uses share one hidden class, and
 * clearing a field (`= undefined`, never `delete`) keeps it, where mixed shapes and deletes made each
 * property read slow */
export const mkUse = (x: Use): Use => ({c: x.c, u: x.u, i: x.i, p: x.p, pu: x.pu, soft: x.soft, peer: x.peer, pn: x.pn, self: x.self, pr: x.pr, r: x.r, root: x.root, dm: x.dm, mmb: x.mmb, ph: x.ph, alts: x.alts, rm: x.rm});

/** The ident a use's peer decision (graph.ts) gives its target, `-` for none, undefined when not known.
 * `n|j|ident`: the user lists the peer and resolves ident. `t|j|ident`: the user passes the peer on, and chain[j]
 * (the first folder up that does not) holds ident. `t|j|-`: chain[j] holds none, so the first folder at or above it
 * that holds the name; not known when none does, or a folder holding it through its package's self reference comes
 * first. `held` and `selfAt` are the peer name's holders and self-reference folders in the tree the use belongs to.
 * `depAt(c)`: the ident the package in folder c depends on under the name (its own use there), when it lists it.
 * hoist.ts keeps every dependency resolving to what it was resolved to, so the user's own dependency (`n`), or
 * chain[j]'s (`t`), is what the target's peer resolves to, whatever the folders hold while the name is placed */
export const identOfPeerSpec = (spec: string | undefined, chain: () => Array<string>, held: ReadonlyMap<string, string>, selfAt: (c: string) => boolean, depAt?: (c: string) => string | undefined): string | undefined => {
  const [kind, js, id] = spec?.split(`|`) ?? [];
  if (kind === `n`)
    return id !== `-` && depAt ? depAt(chain()[0]) ?? id : id;
  if (kind !== `t` || !(Number(js) > 0))
    return undefined;
  const own = depAt?.(chain()[Number(js)]);
  if (own !== undefined)
    return own;
  if (id !== `-`)
    return id;
  const cs = chain();
  for (let j = Number(js); j < cs.length; j++) {
    const i = held.get(cs[j]);
    if (i !== undefined)
      return i;
    if (selfAt(cs[j]))
      return undefined;
  }
  return undefined;
};

export type DeltaResult = {
  /** the Yarn build that ran (@yarnpkg/core YarnVersion) */
  yarnVersion: string | null;
  /** the revision given on the command line (null when none: A is the state file's bake commit) */
  rev: string | null;
  commits: {a: string, b: string};
  guard: string | null;
  /** the stop that ended the planner (rules.ts stopRuleOf), whether the replay path or a normal install followed */
  stop?: string | null;
  /** which branch of that stop's check fired */
  stopSubcase?: string | null;
  /** the fast path's stop the replay path stood in for (planner/replayRoute.ts) */
  replay?: string | null;
  /** why the replay path could not stand in (a normal install runs) */
  replayStop?: string | null;
  /** the code of the check that stopped the replay path */
  replayStopSubcase?: string | null;
  /** the deltaVersion the bake recorded and the one B's .yarnrc.yml holds (tooling.ts) */
  deltaVersion: {a: string | null, b: string | null} | null;
  source: {
    changedFiles: Array<string>;
    manifests: Array<{workspace: string, name: string, field: string, from: string | null, to: string | null}>;
    lockfile: Array<{key: string, from: string | null, to: string | null}>;
  };
  folders: Array<{folder: string, from: string | null, to: string | null}>;
  /** built packages Yarn's build step runs (their folders at B, Yarn's location and the bins on PATH) */
  builds: Array<{ident: string, folders: Array<string>, packageLocation: string, binaries: Array<string>}>;
  applied: Record<string, number> | null;
  /** workspaces whose install scripts Yarn would run again (their dependency tree changed) */
  scripts: Array<{workspace: string, scripts: Array<string>, ran: boolean}>;
  timings: Record<string, number>;
  counts: Record<string, number>;
};

/** a reason that starts with it: macOS clones package folders, which the writer does not (a normal install runs) */
export const DIR_CLONE = `nmDirClone: `;

/** a stop the replay path stands in for (also in a dry run): every one but the input guards */
export function standInFor(reason: string) {
  // another deltaVersion than the bake's, or a .yarnrc.yml change the delta cannot follow (tooling.ts), runs a normal
  // install too, and so does macOS's nmDirClone (the replay path writes with the same writer)
  if (reason.startsWith(DELTA_VERSION) || reason.startsWith(CORE_CHANGE) || reason.startsWith(DIR_CLONE))
    return false;
  // Yarn keeps a failed download for its URL for the rest of the process (httpUtils.get), so the replay path, which
  // fetches in this process, would fail on it too: a normal install (another process) downloads again
  if (reason.startsWith(`cannot apply: could not fetch `))
    return false;
  return !/^(the working tree's |state file has bake format|state file has no bake commit|state file was baked at|state file was baked for|state file lockfile does not match|state file root manifest does not match|cannot read |\.env\.yarn exists)/.test(reason);
}
