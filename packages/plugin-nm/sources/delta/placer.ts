// Per-name placer for `install --delta`.
//
// Pure data in, pure data out: no Yarn imports, so it runs on the CI path and,
// for development, standalone under Node's type stripping.
//
// Model (see RULES.md): the folders of everything except name N are fixed.
// N's uses are (user folder, target ident). Containers are processed top-down
// from the project root, as hoist.ts processes hoisting roots. At container A:
//   - A never holds its own name;
//   - if A uses N itself, its own dependency stays in A;
//   - otherwise, if a use below A already resolves N above A, A holds nothing
//     (hoist.ts "usedDependencies");
//   - otherwise A holds the most preferred ident among the unresolved uses
//     below it (hoist priority, then number of distinct users, then first
//     appearance), skipping idents none of whose uses can reach A, where a use
//     cannot reach A when a folder between it and A holds another ident of N
//     (hoist.ts "filled by") or the user is the same ident (self-reference).

import {ruleHit, rulesEnabled} from './rules';

/** a rule the placer does not model: what it is, and a code for the branch that found it (the stop's sub-case) */
export type PlacerLimit = {why: string, subcase: string};

export type PlacerUse = {
  /** containers from the user's folder up to the root (`` last) */
  chain: Array<string>;
  /** user ident */
  u: string;
  /** target ident */
  i: string;
  /** hoist priority */
  p: number;
  peer?: boolean;
  /** peer names of the target */
  pn?: Array<string>;
  /** self-reference: holds the user's own slot */
  self?: boolean;
  /** self-reference that still makes a folder (merged references) */
  selfFolder?: boolean;
  /** peer name -> ident the user sees; the target may only sit where it sees the same */
  peers?: Record<string, string>;
  /** dependencies tree A hoisted out of the target, with the ident needed (see graph.ts `dm`) */
  dm?: Array<[string, string]>;
  /** containers Yarn refused to move this use's package to in its last round (recorded at bake) */
  mmb?: Array<string>;
  /** where tree A placed this peer-bearing use: Yarn's peer check passed up to there */
  ph?: string;
  /**
   * hoist priority not known (a virtual target whose instance may or may not be shared with a workspace's):
   * `p` is a guess, the real one is 0 or 1
   */
  pu?: boolean;
  /** why the recorded refusals (`mmb`) may not hold at B (the history of the user's folder changes) */
  mmbUnsure?: string;
  /**
   * shadow refusals the CI path derives for a use whose user is new below an existing folder (see planner/placementInputs.ts derivedShadows): kept in
   * `mmb`, and holding only while a folder between still holds another ident of the name after placement
   */
  mms?: Array<string>;
  /**
   * the container below which `mms` was derived: when the container, or a folder above it below a refused one, takes
   * the use's own ident, it took it from the refused uses in its own pass, after Yarn's first round, and whether a
   * later round merges that copy into the refused folder's turns on hoist.ts's previously hoisted dependency check:
   * the placer stops (confluence 0908-0804+6h-c145: Yarn keeps @atlassian/vindicated 1.5.1 at cc-ai/placement-v2 and
   * its pino-pretty 10.3.1 at post-office, both the root's idents; platform fx-dm-01: Yarn merges rrweb-cssom's copy)
   */
  mmsc?: string;
  /** a use by a node Yarn merged away (GhostUse): it never makes a folder of its own */
  ghost?: boolean;
  /**
   * every first-round path from the user's host (a folder at the root) down to the user passes a package that
   * holds another ident of the name (planner/placement.ts roundOneRoute): a refusal at the root is round 1's own
   */
  r1Shut?: boolean;
  /** the root refusal is placement.ts's `round-one-path-closed` alone (a first-round refusal, not the last round's) */
  r1Closed?: boolean;
  /** the root refusal is placement.ts's `root-other-path-shut` or `root-freed-path-shut` (a first-round refusal) */
  r1Other?: boolean;
  /**
   * refusals tree A's last round made for the use's old ident that the dependency-mismatch check still explains
   * at B (planner/placement.ts carriedOf): they hold as they stand
   */
  mmd?: Array<string>;
};

/**
 * A use the final tree no longer shows: hoist.ts merged the user (a copy of `u` at folder `c`) at hoisting root `r`
 * into the node already there, after the copy had hoisted the name (ident `i`) out of itself. Yarn's
 * usedDependencies at `r` and above, and the folder the copy hoisted it to, still came from that use (a Storybook
 * package under a workspace merged into the workspace's own: react-dom-shim at dev-agents; or an orphan folder at
 * the root: blocks). The placer sees it as a use at `c` right below `r`: the copy was gone when Yarn reached the
 * containers between.
 */
export type GhostUse = {c: string, r: string, u: string, i: string};

export function ghostPlacerUses(ghosts: Array<GhostUse>, chainOfContainer: (c: string) => Array<string>, prioOf: (ident: string) => number): Array<PlacerUse> {
  return ghosts.map(g => ({chain: [g.c, ...chainOfContainer(g.r)], u: g.u, i: g.i, p: prioOf(g.i), ghost: true}));
}

export type PlacerInput = {
  name: string;
  uses: Array<PlacerUse>;
  /** hoister locators per container (for the same-locator rule) */
  locs: (container: string) => Array<string> | undefined;
  /** ident held in `<container>/node_modules/<name>` (other names, fixed), or null */
  holder: (container: string, name: string) => string | null;
  trace?: (msg: string) => void;
  /** root-level first appearance per ident (ties), from the bake */
  first: Record<string, number>;
  /**
   * below the root: container -> idents in the order Yarn's walk from there first met them (bake); newer
   * states give [ident, first, end], the walk's indices across every name, end being where the key's own walk ends
   */
  nested?: Record<string, Array<string | [string, number, number]>>;
  /** another name's [first, end] in Yarn's walk from a container (newer states), or null */
  posOf?: (container: string, name: string, ident: string) => [number, number] | null;
  /** the root's walk records where each key's walk ends (newer states): new idents at the root can be placed */
  rootWindows?: boolean;
  /**
   * set when the walk the bake recorded at a nested container is not this container's walk at B (the
   * folder holds another package now): the reason, and the recorded order there is not used
   */
  walkChanged?: (container: string) => string | null;
  /** for a container whose walk changed: whether a recorded ident there keeps its recorded order at B */
  walkKeeps?: (container: string, ident: string) => boolean;
  /**
   * for a workspace container: why the walk tree A recorded there no longer orders this ident at B (the root's
   * pass leaves other packages inside the workspace), or null
   */
  walkStale?: (container: string, ident: string) => string | null;
  /**
   * Yarn's first-round walk from a container below the root at B, simulated from the plan (walk.ts walkNested):
   * this name's idents -> [first, end], or null when the simulation is not sure. Read only for a tie the
   * recorded walk cannot order (a folder new at B or holding another package, idents A's walk never met there)
   */
  walkB?: (container: string) => Map<string, [number, number]> | null;
  /**
   * tree A's folders of this name (container -> ident), on the CI path: a recorded refusal that was a shadow in
   * tree A (`mmb`) holds only while a folder between still holds another ident of the name
   */
  hostsA?: Map<string, string>;
  /**
   * peer names of the package in a container, whether a parent provides them or not (hoist.ts "cannot
   * shadow peer" reads the hoisting root's peerNames; an unprovided peer has no peer use to show it)
   */
  peerNamesOf?: (container: string) => Array<string> | undefined;
  /**
   * containers whose `locs` are only the devirtualised ident (folders new at B): for a package with peers the
   * virtual instance, and so the same-locator rule, is not known there
   */
  locsUnknown?: (container: string) => boolean;
  /** an alias folder's self copy -> the alias folder: the same locator (the alias node's own self-dependency) */
  selfCopyHost?: (container: string) => string | undefined;
  /**
   * another name's hoisting pass at a container (see PlacerResult `passes`), or undefined when not known:
   * hoist.ts tries candidate k of every name in pass k, so a peer placed at A in a later pass than the
   * candidate is not there yet when the candidate is tried
   */
  passOf?: (container: string, name: string) => number | undefined;
  /**
   * where another name's regular use from a user folder was placed (PlacerResult `resolved`), or undefined when not
   * known: a peer the user lists itself rises with the target (hoist.ts DEPENDS on the direct parent's dependency),
   * so what counts is where the user's own node of the peer went, which a folder of the same ident further down
   * can hide in the tree
   */
  resolvedOf?: (name: string, userFolder: string) => string | undefined;
  /**
   * the idents the users of a package give it for its peer `name` as their own dependency (Yarn's input tree), or
   * null when a user passes the peer on or none is known
   */
  peerGivers?: (userIdent: string, name: string) => Set<string> | null;
  /**
   * the root's users of each ident of the name as Yarn's preference map counts them at B (dependents plus peer
   * dependents, from walk.ts walkFirst on B's walk graph, checked against Yarn's at the bake), or null when not known
   */
  rootUsers?: () => Map<string, number> | null;
  /**
   * the idents of this name every instance of a package gets as its peer in Yarn's input tree (its users' own
   * dependency, or what a user that passes the peer on gets), or null when not known: the root's preference map
   * counts those (hoist.ts buildPreferenceMap walks the input tree), whatever folder the instances land in
   */
  peerIdentsOfUser?: (userIdent: string) => Set<string> | null;
  /**
   * the packages whose use of a user resolves to the user's folder (its parents in Yarn's input tree), with their
   * folders, or null when not known
   */
  userParents?: (userIdent: string, userFolder: string) => Array<{u: string, c: string}> | null;
  /** whether the package in a container has the name as a regular dependency (it provides it as a peer) */
  provides?: (container: string, name: string) => boolean;
  /** the root's `first` comes from the walk simulated at B (rules.ts register only) */
  firstAtB?: boolean;
  /**
   * set when tree A's walk record is not usable and the walk's inputs change (planner/walkAtB.ts firstB): the root's order of
   * two idents is known only when one of them comes before this position in A's root walk
   */
  rootKnownBefore?: number;
  /**
   * whether a later round of Yarn's hoister merges the copy of `ident` at container F (taken in F's own pass) into
   * container T above it: true merges, false keeps the copy at F, null not known (planner/placement.ts
   * laterRoundMerge; `hosts` are this name's)
   */
  laterRoundMerge?: (ident: string, F: string, T: string, hosts: Map<string, string>) => boolean | null;
  /**
   * container -> ident: in the container's first-round pass a user's copy that a later round merges above it still
   * hung below it, the name hoisted out of it to that ident above (planner/placement.ts roundOneShutOf)
   */
  roundOneShut?: Map<string, string>;
};

export type PlacerResult = {
  /** container -> ident placed in `<container>/node_modules/<name>` */
  hosts: Map<string, string>;
  /**
   * container -> hoistTo pass that put the name there: -1 for the container's own dependency, k for the k-th
   * candidate of hoist.ts's ident list (later when the last candidate had to wait for a peer)
   */
  passes: Map<string, number>;
  /** candidates skipped because their peers reach the container only in a later pass */
  passSkips: number;
  /** user folder -> container its regular use of the name was placed at (where Yarn moved that user's node) */
  resolved: Map<string, string>;
  /** containers that hold the name through a self-reference (no folder) */
  selfHosts: Set<string>;
  /** use index -> container whose folder the use's package lands in (hoist.ts merges the instances there) */
  landed: Map<number, string>;
  /** set when the answer leans on a rule the placer does not model */
  unsupported: PlacerLimit | null;
  /** copies placeName found a later round merges: ident, the folder that took it, the topmost folder it merges into */
  mergedCopies?: Array<{i: string, F: string, T: string}>;
  /** roundOneShut containers that refused a candidate (shutKept: those a later round leaves without the name) */
  shutSkipped?: Array<string>;
  shutKept?: Array<string>;
};

/** hoist.ts makeIdent: the reference after its first `#` (devirtualised; a plain patch cut to its selector) */
export const hoisterIdentOf = (locator: string) => {
  const at = locator.indexOf(`@`, 1);
  const ref = locator.slice(at + 1);
  const hash = ref.indexOf(`#`);
  return hash >= 0 ? `${locator.slice(0, at)}@${ref.slice(hash + 1)}` : locator;
};

export const folderOf = (container: string, name: string) => container === `` ? `node_modules/${name}` : `${container}/node_modules/${name}`;

export const aliasOfContainer = (container: string) => {
  const idx = container.lastIndexOf(`node_modules/`);
  return idx < 0 ? null : container.slice(idx + `node_modules/`.length);
};

// The bake records the moves Yarn's last round refused (`mmb`) by the dependency-mismatch check and by the
// shadow check (a folder on the path holds another ident of the name). A shadow refusal outlives its cause
// once that folder goes or takes the same ident (a workspace drops its direct dependency, say): hoist.ts
// would then make the move. So a refusal tree A explains by a shadow, and that no folder between still
// explains after placement, is dropped and the name placed again. A refusal tree A cannot explain by a
// shadow is the dependency-mismatch check and stays.
export function placeName(input: PlacerInput): PlacerResult {
  const merged: Array<{i: string, F: string, T: string}> = [];
  const res = placeNameWith(input, merged);
  return merged.length > 0 ? {...res, mergedCopies: merged} : res;
}

function placeNameWith(input: PlacerInput, merged: Array<{i: string, F: string, T: string}>): PlacerResult {
  const hostsA = input.hostsA;
  if (!hostsA || !input.uses.some(u => u.mmb && u.mmb.length > 0))
    return placeOnce(input);
  const shadowed = (chain: Array<string>, from: number, to: number, ident: string, hosts: Map<string, string>) => {
    for (let j = from + 1; j < to; j++) {
      const h = hosts.get(chain[j]);
      if (h !== undefined && h !== ident)
        return true;
    }
    return false;
  };
  let uses = input.uses;
  // Yarn's first round meets the user below each parent in the input tree: when every parent holds another ident of
  // the name as its own dependency, resolving at T or below at B (so not hoisted above T before T's pass), each path
  // from the user to T is shadowed and the refusal at T holds, wherever the user's folder ends up (cssstyle 4.2.1's
  // rrweb-cssom 0.8.0 at volt on g1005-16: jsdom 25's own 0.7.1 takes volt)
  const parentShadow = (use: PlacerUse, T: string, hosts: Map<string, string>) => {
    const parents = input.userParents?.(use.u, use.chain[0]) ?? null;
    if (parents === null || parents.length === 0)
      return false;
    for (const p of parents) {
      const pu = uses.find(x => !x.peer && !x.self && x.u === p.u && x.chain[0] === p.c);
      if (!pu || pu.i === use.i)
        return false;
      const tt = pu.chain.indexOf(T);
      if (tt < 0)
        return false;
      let h = -1;
      for (let j = 0; j <= tt; j++) {
        if (hosts.has(pu.chain[j])) {
          h = j;
          break;
        }
      }
      if (h < 0 || hosts.get(pu.chain[h]) !== pu.i)
        return false;
    }
    return true;
  };
  let stop: PlacerLimit | null = null;
  // per use, the folders whose derived refusal was dropped while they held another ident of the name
  const droppedOther = new Map<string, Set<string>>();
  for (let pass = 0; ; pass++) {
    const res = placeOnce({...input, uses});
    if (res.unsupported !== null)
      return res;
    let tookIdent: PlacerLimit | null = null;
    let changed = false;
    const next = uses.map(use => {
      if (use.peer || !use.mmb || use.mmb.length === 0)
        return use;
      const chain = use.chain;
      // where the use resolves in tree A and now
      const atA = chain.findIndex(c => hostsA.has(c));
      const atB = chain.findIndex(c => res.hosts.has(c) || res.selfHosts.has(c));
      // the use's own ident at a folder from the container up to T: that folder took it from the refused uses in its own
      // pass, after Yarn's first round. A later round moves that copy into T's only when what it hoisted out of itself
      // matches what T offers (hoist.ts getNodeHoistInfo, the previously hoisted dependency mismatch check): the
      // planner reads that from the other names' folders (laterRoundMerge). Hoisting roots run top-down, so a copy that
      // merges into a folder above T is gone before T's turn; the placer stops only when the topmost answer is not known
      const c = use.mmsc !== undefined ? chain.indexOf(use.mmsc) : -1;
      const took = c >= 0 && atB >= c && res.hosts.get(chain[atB]) === use.i;
      const mergesAt = new Map<number, boolean | null>();
      // a copy in a folder whose derived refusal was dropped while it held another ident is not one that folder took
      // in its own pass: its pass picked the other ident because the use was refused there, and what later rounds do
      // with the copy is not known (volt's rrweb-cssom 0.8.0 on g1005-16, refused there in Yarn's first round through
      // jsdom's 0.7.1)
      const useKey = `${use.u}\u0000${chain[0]}`;
      if (took && use.mms && !droppedOther.get(useKey)?.has(chain[atB])) {
        for (const T of use.mms) {
          const t = chain.indexOf(T);
          if (t <= atB || shadowed(chain, atB, t, use.i, res.hosts))
            continue;
          let m = input.laterRoundMerge?.(use.i, chain[atB], T, res.hosts) ?? null;
          // T holds none: a later round makes T's folder from the copy when T's pass would pick its ident (hoist.ts
          // hoistIdents), which the placement without the refusal at T shows
          if (m === null && !res.hosts.has(T) && input.laterRoundMerge?.(use.i, chain[atB], T, new Map([...res.hosts, [T, use.i]])) === true) {
            const trial = placeOnce({...input, uses: uses.map(x => x === use ? {...x, mmb: x.mmb!.filter(y => y !== T)} : x)});
            if (trial.unsupported === null && trial.hosts.get(T) === use.i)
              m = true;
          }
          mergesAt.set(t, m);
        }
      }
      const mergedAbove = (t: number) => [...mergesAt].some(([t2, m]) => t2 > t && m === true);
      const keep = use.mmb.filter(T => {
        const t = chain.indexOf(T);
        if (use.mms && use.mms.includes(T)) {
          if (t < 0 || atB < 0 || atB > t)
            return false;
          if (atB < t && shadowed(chain, atB, t, use.i, res.hosts))
            return true;
          if (took) {
            const merges = mergedAbove(t) ? true : mergesAt.get(t) ?? null;
            if (merges === false) {
              ruleHit(`derived-refusal-copy-kept`, input.name);
              if (input.trace)
                input.trace(`${use.u} at ${chain[0] || '<root>'}: ${chain[atB] || '<root>'} keeps its copy of ${use.i}: a dependency it hoisted resolves to another ident from ${T || '<root>'}`);
              return true;
            }
            if (merges === true) {
              const top = mergedAbove(t) ? chain[Math.max(...[...mergesAt].filter(([, m]) => m === true).map(([t2]) => t2))] : T;
              if (!merged.some(x => x.i === use.i && x.F === chain[atB] && x.T === top))
                merged.push({i: use.i, F: chain[atB], T: top});
              ruleHit(`derived-refusal-copy-merged`, input.name);
              if (input.trace)
                input.trace(`${use.u} at ${chain[0] || '<root>'}: ${chain[atB] || '<root>'}'s copy of ${use.i} merges into ${mergedAbove(t) ? 'a folder above ' : ''}${T || '<root>'}'s in a later round`);
              return false;
            }
            if (tookIdent === null)
              tookIdent = {why: `derived shadow refusal of ${use.u}'s ${input.name} at ${T || '<root>'}: ${chain[atB] || '<root>'} takes ${use.i} in its own pass, and whether a later round merges it depends on what it hoisted`, subcase: `placer-derived-refusal-took-ident`};
          } else if (parentShadow(use, T, res.hosts)) {
            // refused in the first round, the use's copy lands at the folder it resolves to now; T holding the same
            // ident, a later round merges that copy into T's when what it hoisted matches (laterRoundMerge: g1022-14's
            // @typescript-eslint/tsconfig-utils 8.69.0 under eslint-plugin merges into the root's)
            const held = res.hosts.get(T);
            let merges: boolean | null = held !== undefined && held !== use.i ? false : null;
            if (held === use.i && atB >= 0 && atB < t && res.hosts.get(chain[atB]) === use.i)
              merges = input.laterRoundMerge?.(use.i, chain[atB], T, res.hosts) ?? null;
            if (merges === true) {
              ruleHit(`derived-refusal-parent-shadow-merged`, input.name);
              if (input.trace)
                input.trace(`${use.u} at ${chain[0] || '<root>'}: refused at ${T || '<root>'} through its parents' own ${input.name}; ${chain[atB] || '<root>'}'s copy merges into ${T || '<root>'}'s in a later round`);
              return false;
            }
            if (merges === null) {
              if (tookIdent === null)
                tookIdent = {why: `derived shadow refusal of ${use.u}'s ${input.name} at ${T || '<root>'} holds through its parents' own ${input.name}, and whether a later round merges the copy into ${T || '<root>'} is not known`, subcase: `placer-derived-refusal-parent-shadow`};
              return true;
            }
            ruleHit(`derived-refusal-parent-shadow`, input.name);
            if (input.trace)
              input.trace(`${use.u} at ${chain[0] || '<root>'}: refused at ${T || '<root>'} through its parents' own ${input.name}${held === use.i ? `; ${chain[atB] || '<root>'} keeps its copy` : ``}`);
            return true;
          } else {
            const other = res.hosts.get(T);
            if (other !== undefined && other !== use.i) {
              const k = `${use.u}\u0000${chain[0]}`;
              (droppedOther.get(k) ?? droppedOther.set(k, new Set()).get(k)!).add(T);
            }
          }
          return false;
        }
        if (t < 0 || atA < 0 || atA >= t || hostsA.get(chain[atA]) !== use.i)
          return true;
        if (!shadowed(chain, atA, t, use.i, hostsA))
          return true;
        return atB >= 0 && atB < t && shadowed(chain, atB, t, use.i, res.hosts);
      });
      if (keep.length === use.mmb.length)
        return use;
      changed = true;
      ruleHit(`stale-shadow-refusal-dropped`, input.name);
      if (input.trace)
        input.trace(`${use.u} at ${chain[0] || '<root>'}: shadow refusals no longer hold: ${use.mmb.filter(T => !keep.includes(T)).map(T => T || '<root>').join(', ')}`);
      return {...use, mmb: keep};
    });
    // the stop still places the drops: the caller keeps the hosts it returns, and the name's next placement reads them
    // (derivedShadows' container check: 0902-12+c189's lowercase-keys under update-notifier)
    stop ??= tookIdent;
    if (!changed)
      return stop !== null ? {...res, unsupported: stop} : res;
    // each drop can let another move happen: a chain that has not settled is not one to guess the end of
    if (pass >= 8)
      return {...res, unsupported: {why: `stale shadow refusals still dropping after ${pass + 1} placements`, subcase: `placer-refusals-still-dropping`}};
    uses = next;
  }
}

// A use's peer decisions parsed once per decision object (never changed in place; shared by every placement
// that sees the use): [peer name, chain index, ident, kind (`n` the user lists it, `t` it passes it on)] each
const NO_PEERS: Record<string, string> = {};
const peerInfoCache = new WeakMap<Record<string, string>, {js: Array<[string, number, string | undefined, string]>}>();
function peerInfoOf(peers: Record<string, string>) {
  let r = peerInfoCache.get(peers);
  if (!r) {
    r = {js: []};
    for (const [pname, spec] of Object.entries(peers)) {
      const [kind, js, want] = spec.split(`|`);
      const j = Number(js);
      r.js.push([pname, j, want, kind]);
    }
    peerInfoCache.set(peers, r);
  }
  return r;
}

// Yarn's first round refuses a shut container every other ident (getZeroRoundUsedDependencies counts the copy's
// hoisted dependency). A later round lets one in unless a use below resolves two or more folders above its own and
// below the container: getUsedDependencies hides only the parent's names, so it counts the folder above as used
function placeOnce(input: PlacerInput): PlacerResult {
  if (!input.roundOneShut || input.roundOneShut.size === 0)
    return placeOnceWith(input, null);
  const open = new Map(input.roundOneShut);
  for (;;) {
    const res = placeOnceWith(input, open);
    const skipped = res.shutSkipped ?? [];
    if (res.unsupported !== null || skipped.length === 0)
      return res;
    const holds = (A: string) => input.uses.some((use, k) => {
      if (use.peer || use.ghost || use.self || use.u === use.i)
        return false;
      const h = use.chain.indexOf(A);
      const at = res.landed.get(k);
      const r = at === undefined ? -1 : use.chain.indexOf(at);
      return h > 0 && r >= 2 && r < h;
    });
    const freed = skipped.filter(A => !holds(A));
    if (freed.length === 0)
      return {...res, shutKept: skipped};
    for (const A of freed)
      open.delete(A);
  }
}

function placeOnceWith(input: PlacerInput, shut: Map<string, string> | null): PlacerResult {
  const shutSkipped = new Set<string>();
  const nestedIdx = new Map<string, {m: Map<string, number>, global: boolean}>();
  const nestedOf = (A: string) => {
    let r = nestedIdx.get(A);
    if (!r) {
      const all = input.nested?.[A] ?? [];
      // a changed walk keeps only the idents whose recorded order still holds at B
      const l = A !== `` && input.walkChanged?.(A) ? (input.walkKeeps ? all.filter(x => input.walkKeeps!(A, Array.isArray(x) ? x[0] : x)) : []) : all;
      const global = l.length > 0 && Array.isArray(l[0]);
      r = {m: new Map(l.map((x, k) => Array.isArray(x) ? [x[0], x[1]] : [x, k])), global};
      nestedIdx.set(A, r);
    }
    return r;
  };
  // An ident A's walk never met (new at B) is first met while its first user's dependencies are walked:
  // within that user's (first, end] window. A direct dependency of A comes before everything.
  const windowCache = new Map<string, [number, number] | null>();
  const windowAt = (A: string, ident: string): [number, number] | null => {
    const key = `${A}\0${ident}`;
    if (windowCache.has(key))
      return windowCache.get(key)!;
    let best: [number, number] | null = null;
    let unknown = (A === `` ? !input.rootWindows : !nestedOf(A).global) || !input.posOf;
    for (const use of input.uses) {
      if (unknown)
        break;
      if (use.peer || use.i !== ident || !use.chain.includes(A))
        continue;
      if (use.chain[0] === A) {
        best = [-1, -1];
        break;
      }
      // a workspace user is its `$wsroot$` node in the walk
      const alias = use.u.includes(`$wsroot$@`) ? use.u.slice(0, use.u.indexOf(`@`, 1)) : aliasOfContainer(use.chain[0]);
      const p = alias === null ? null : input.posOf!(A, alias, use.u);
      if (p === null || p[1] < 0) {
        unknown = true;
        break;
      }
      if (best === null || p[0] < best[0])
        best = p;
    }
    const out = unknown ? null : best;
    windowCache.set(key, out);
    return out;
  };
  // tie-break: the root's first-seen order, or Yarn's recorded walk order at a nested container
  // containers whose ties are ordered by the walk at B (walkB) instead of the recorded one
  const simRank = new Map<string, Map<string, [number, number]>>();
  const rankAt = (A: string, ident: string) => {
    const sim = simRank.get(A);
    if (sim)
      return sim.get(ident)?.[0] ?? Number.MAX_SAFE_INTEGER;
    if (A === `` && ident in input.first)
      return input.first[ident];
    if (A === ``) {
      const w = windowAt(A, ident);
      return w === null ? Number.MAX_SAFE_INTEGER : w[0] + 0.5;
    }
    const {m} = nestedOf(A);
    if (m.has(ident))
      return m.get(ident)!;
    const w = windowAt(A, ident);
    return w === null ? Number.MAX_SAFE_INTEGER : w[0] + 0.5;
  };
  // where Yarn's walk from A first meets an ident: a point (first - 0.5, first] or a (lo, hi] window
  const spanAt = (A: string, i: string): [number, number] | null => {
    const sim = simRank.get(A);
    if (sim) {
      const p = sim.get(i);
      return p === undefined ? null : [p[0] - 0.5, p[0]];
    }
    if (A === `` && i in input.first)
      return [input.first[i] - 0.5, input.first[i]];
    const {m} = nestedOf(A);
    if (A !== `` && m.has(i))
      return [m.get(i)! - 0.5, m.get(i)!];
    const w = windowAt(A, i);
    return w === null ? null : (w[0] === -1 ? [-2, -1.5] : [w[0], w[1]]);
  };
  // whether the walk order between two idents at A is certain
  const orderKnown = (A: string, a: string, b: string) => {
    if (A === `` && input.rootKnownBefore !== undefined) {
      const sa = spanAt(A, a);
      const sb = spanAt(A, b);
      if (sa === null || sb === null || (sa[1] >= input.rootKnownBefore && sb[1] >= input.rootKnownBefore))
        return false;
    }
    if (A === `` && a in input.first && b in input.first)
      return true;
    const sa = spanAt(A, a);
    const sb = spanAt(A, b);
    if (sa === null || sb === null)
      return false;
    // disjoint (lo, hi] intervals
    return sa[1] <= sb[0] || sb[1] <= sa[0];
  };
  // (rules.ts register only) what ordered a tie the walk order settled: the walk simulated at B, a window for an
  // ident new at B, a changed walk's kept keys, or tree A's record (the generic case)
  const tieRule = (A: string, a: string, b: string): string | null => {
    if (simRank.has(A))
      return `nested-walk-at-b`;
    if (A === ``)
      return a in input.first && b in input.first ? (input.firstAtB ? `root-walk-at-b` : null) : `tie-window-new-ident`;
    const {m} = nestedOf(A);
    if (!m.has(a) || !m.has(b))
      return `tie-window-new-ident`;
    return input.walkChanged?.(A) ? `nested-walk-changed-keeps` : null;
  };
  const {name, uses, first, locs} = input;
  const sameLocator = (a: string, b: string) => {
    const la = locs(a);
    const lb = locs(b);
    if (!la || !lb)
      return false;
    for (const x of la)
      if (lb.includes(x))
        return true;
    return false;
  };
  const hosts = new Map<string, string>();
  const passes = new Map<string, number>();
  let passSkips = 0;
  const selfHosts = new Set<string>();
  let unsupported: PlacerLimit | null = null;
  const identOfContainer = (c: string) => {
    const l = locs(c);
    return l && l.length > 0 ? hoisterIdentOf(l[0]) : null;
  };
  // A folder new at B records only its package's ident: a package without peers has one locator per ident,
  // one with peers has a virtual instance per peer context that the delta does not know
  const sameLoc = (a: string, b: string): boolean | null => {
    if (input.selfCopyHost && (input.selfCopyHost(a) === b || input.selfCopyHost(b) === a)) {
      if (rulesEnabled() && !sameLocator(a, b))
        ruleHit(`alias-self-copy-locator`, name);
      return true;
    }
    if (!input.locsUnknown || (!input.locsUnknown(a) && !input.locsUnknown(b)))
      return sameLocator(a, b);
    const ia = identOfContainer(a);
    if (ia === null || ia !== identOfContainer(b))
      return false;
    const pn = input.peerNamesOf?.(a) ?? input.peerNamesOf?.(b);
    if ((!pn || pn.length === 0) && rulesEnabled() && !sameLocator(a, b))
      ruleHit(`new-folder-locator-by-ident`, name);
    return !pn || pn.length === 0 ? true : null;
  };
  const sameLocOrGuard = (a: string, b: string) => {
    const r = sameLoc(a, b);
    if (r !== null)
      return r;
    if (unsupported === null)
      unsupported = {why: `same-locator rule between ${a} and ${b}: the virtual instance of a new folder is not known`, subcase: `placer-same-locator-new-pair`};
    return true;
  };
  // hoist.ts compares aliased locators (`name@locator`) on the walk path
  const sameAliasedLoc = (a: string, b: string): boolean | null => {
    const na = aliasOfContainer(a);
    if (na === null || na !== aliasOfContainer(b))
      return false;
    return sameLoc(a, b);
  };
  // per use: the lowest chain index whose folder repeats an aliased locator above it (walk stops there), and the
  // lowest one where that is not known
  const peerInfo = (k: number) => peerInfoOf(uses[k].peers ?? NO_PEERS);
  const repeatAt = new Map<number, [number, number]>();
  const repeatOf = (k: number) => {
    let r = repeatAt.get(k);
    if (!r) {
      const chain = uses[k].chain;
      let rep = Number.MAX_SAFE_INTEGER;
      let unk = Number.MAX_SAFE_INTEGER;
      for (let j = 0; j < chain.length && rep === Number.MAX_SAFE_INTEGER; j++) {
        for (let m = j + 1; m < chain.length; m++) {
          const s = sameAliasedLoc(chain[j], chain[m]);
          if (s === true) {
            rep = j;
            break;
          }
          if (s === null && unk === Number.MAX_SAFE_INTEGER)
            unk = j;
        }
      }
      r = [rep, unk];
      repeatAt.set(k, r);
    }
    return r;
  };

  const regular: Array<number> = [];
  for (let k = 0; k < uses.length; k++) {
    if (!uses[k].peer) {
      regular.push(k);

    }
  }

  // Container tree restricted to the chains of the uses (a container has one parent: once it is known, so is
  // its edge, and every container above it)
  const children = new Map<string, Set<string>>();
  const subtree = new Map<string, Array<number>>();
  const directUse = new Map<string, Array<number>>();
  const peerHere = new Set<string>();
  for (let k = 0; k < uses.length; k++) {
    if (uses[k].peer)
      peerHere.add(uses[k].chain[0]);
    const chain = uses[k].chain;
    for (let j = 0; j < chain.length; j++) {
      const c = chain[j];
      let s = subtree.get(c);
      const known = s !== undefined;
      if (!s) {
        s = [];
        subtree.set(c, s);
      }
      s.push(k);
      if (!known && j + 1 < chain.length) {
        let ch = children.get(chain[j + 1]);
        if (!ch) {
          ch = new Set();
          children.set(chain[j + 1], ch);
        }
        ch.add(c);
      }
    }
    if (!uses[k].peer) {
      let d = directUse.get(chain[0]);
      if (!d) {
        d = [];
        directUse.set(chain[0], d);
      }
      d.push(k);
    }
  }

  const resolvedAt = new Map<number, string>();
  // containers whose locator already appears above them: hoist.ts skips hoistTo for them
  const pathLocs = new Set<string>();
  const belowPathLoc = new Set<string>();
  // the same, where it depends on the virtual instance of a folder new at B (decided only where it matters)
  const maybePathLocs = new Set<string>();
  const belowMaybePathLoc = new Set<string>();
  {
    const seenC = new Set<string>();
    for (const use of uses) {
      for (let j = 0; j < use.chain.length; j++) {
        const c = use.chain[j];
        // (the folders above a seen one are seen)
        if (seenC.has(c))
          break;
        seenC.add(c);
        let unknown = false;
        for (let k = j + 1; k < use.chain.length; k++) {
          const same = sameLoc(c, use.chain[k]);
          if (same === true) {
            pathLocs.add(c);
            unknown = false;
            break;
          }
          if (same === null)
            unknown = true;
        }
        if (unknown)
          maybePathLocs.add(c);
      }
    }
    for (const use of pathLocs.size > 0 ? uses : []) {
      let below = false;
      let maybe = false;
      for (let j = use.chain.length - 1; j >= 0; j--) {
        if (pathLocs.has(use.chain[j]))
          below = true;
        if (maybePathLocs.has(use.chain[j]))
          maybe = true;
        if (below)
          belowPathLoc.add(use.chain[j]);
        else if (maybe)
          belowMaybePathLoc.add(use.chain[j]);
      }
    }
  }
  const depthOf = new Map<string, number>();
  // (root only) peer users counted from the input tree (peerIdentsOfUser)
  const graphPeers = new Map<string, Set<string>>();

  // The bake records the moves Yarn's last round refused, and a shadow refusal can be younger than the decision
  // at A: in round 1 hoist.ts decides A before the folders below it are filled by hoisting, so a folder between
  // that tree A filled by hoisting did not stand in the way then. Round 1 refused the move for another reason: A
  // held another ident, or a peer stayed below (a use whose peers were decided again at B, which has no record of
  // where tree A's peer check passed). Those the rules here check afresh; a folder between that holds the name as
  // its own dependency (there from the start) keeps the refusal. (Dropping every such refusal is wrong: tree A
  // also has later-round moves the refusal stopped.)
  const roundOneMove = (use: PlacerUse, A: string, cand: string) => {
    const hostsA = input.hostsA;
    if (!hostsA || cand !== use.i)
      return false;
    const atA = hostsA.get(A);
    const filledAtA = atA !== undefined && atA !== use.i;
    const peersAgain = use.peers !== undefined && use.ph === undefined;
    if (!filledAtA && !peersAgain)
      return false;
    const idxA = use.chain.indexOf(A);
    let shadow = false;
    for (let j = 1; j < idxA; j++) {
      const c = use.chain[j];
      const h = hostsA.get(c);
      if (h === undefined || h === use.i)
        continue;
      shadow = true;
      if ((directUse.get(c) ?? []).some(o => uses[o].i === h))
        return false;
    }
    // the chain is tree A's final one: in round 1 the user still hung below the packages it was hoisted out of,
    // and one of those holding another ident of the name on every such path refused the move then too
    if (shadow && A === `` && use.r1Shut) {
      ruleHit(`round-one-shut`, name);
      if (input.trace)
        input.trace(`${use.u} at ${use.chain[0] || '<root>'}: refused at <root> in round 1 too (every path inside its host is shadowed)`);
      return false;
    }
    if (shadow && input.trace)
      input.trace(`${use.u} at ${use.chain[0] || '<root>'}: refused at ${A || '<root>'} by a later round's shadow, moves in round 1`);
    if (shadow)
      ruleHit(`round-one-move`, name);
    return shadow;
  };

  const blocked = (k: number, A: string, cand: string) => {
    const use = uses[k];
    // a self use has u === i, and blocked() is only asked for cand === i
    if (use.u === cand)
      return true;
    const chain = use.chain;
    // hoist.ts "previously hoisted dependency mismatch": the target may not move to A when a
    // dependency it already gave up would resolve to another ident from A
    let uncertain: PlacerLimit | null = null;
    if (use.mmd && use.mmd.includes(A))
      return true;
    if (use.mmb && use.mmb.includes(A) && !roundOneMove(use, A, cand)) {
      if (!use.mmbUnsure) {
        ruleHit(use.mms && use.mms.includes(A) ? `derived-shadow-refusal` : `recorded-refusal`, name);
        return true;
      }
      uncertain = {why: `${use.u} at ${chain[0] || '<root>'} was refused ${A || '<root>'} in tree A's last round, and ${use.mmbUnsure}`, subcase: `placer-refusal-unsure`};
    }
    if (use.peers) {
      const idxA = chain.indexOf(A);
      for (const [peerName, j0, want, kind] of peerInfo(k).js) {
        let j = j0;
        if (j < 0)
          continue;
        // (rules.ts register only) which hand-written peer rule moved the deciding folder
        let via: string | null = null;
        if (want === `-`) {
          // The first folder up that does not pass the peer on holds none of it in the tree: if its package
          // provides the peer, the peer was hoisted out of it to the first folder further up that holds the name.
          // hoist.ts runs hoisting roots top-down, so at any root above that folder the peer was still a
          // dependency of chain[j] (not the root's) and the target was refused there.
          if (kind !== `t` || !input.provides?.(chain[j], peerName))
            continue;
          let k = -1;
          for (let m = j + 1; m < chain.length; m++) {
            if (input.holder(chain[m], peerName) !== null) {
              k = m;
              break;
            }
          }
          if (k < 0)
            continue;
          j = k;
          via = `peer-provider-hoisted`;
        } else if (kind === `n` && j > 0 && input.resolvedOf) {
          // the user lists the peer: Yarn moves the user's own node of it, which may sit above the folder the
          // tree resolves it at (a folder between holds the same ident): the target may rise as far as that node
          const r = input.resolvedOf(peerName, chain[0]);
          const jr = r === undefined ? -1 : chain.indexOf(r);
          if (jr > j) {
            if (idxA > j && idxA <= jr)
              ruleHit(`peer-user-node-rises`, name);
            j = jr;
          }
        }
        // The target may not rise above the folder that decides its peer (hoist.ts DEPENDS on
        // the peer rising with it; once the peer has gone, later rounds find the target held
        // next to it). Yarn sometimes does let it through when the user holds the very same
        // package as the folder above; that case is left to the bake self-check (flagged).
        if (idxA > j) {
          // Yarn compares peer packages by node identity (shared or cloned), which only tree A shows
          if (use.ph !== undefined && idxA <= chain.indexOf(use.ph)) {
            ruleHit(`peer-check-tree-a`, name);
            continue;
          }
          if (via !== null)
            ruleHit(via, name);
          return true;
        }
      }
    }
    // hoist.ts never descends from a hoisting root into a dependency with the root's own locator (hoistGraph),
    // nor, deeper down, into a node whose aliased locator is already on the path from the top of the tree
    // (hoistNodeDependencies): A's own path and the folders walked between
    const iA = chain.indexOf(A);
    if (iA >= 1 && sameLocOrGuard(chain[iA - 1], A))
      return true;
    if (iA >= 2) {
      const [rep, unk] = repeatOf(k);
      if (rep <= iA - 2)
        return true;
      if (unk <= iA - 2) {
        if (unsupported === null)
          unsupported = {why: `same-locator rule below ${chain[unk]}: the virtual instance of a new folder is not known`, subcase: `placer-same-locator-below`};
        return true;
      }
    }
    for (let j = 1; j < chain.length; j++) {
      const B = chain[j];
      if (B === A)
        break;
      const own = directUse.get(B);
      if (own) {
        for (const o of own) {
          if (!resolvedAt.has(o) && uses[o].i !== cand) {
            return true;
          }
        }
      }
    }
    if (uncertain !== null) {
      heldUnknown.set(k, uncertain);
      return true;
    }
    return false;
  };
  // uses at the container being processed that only what --delta cannot know at B holds back (see blocked)
  const heldUnknown = new Map<number, PlacerLimit>();
  // idents of the name whose package lists the name itself (another version, a peer): NodeModulesLinker's
  // dependency of that name replaces the package's self-reference (see the user counts below)
  const selfReplaced = new Set<string>();
  for (const use of uses)
    if (use.u !== use.i || use.peer)
      selfReplaced.add(use.u);

  const process = (A: string, depth: number) => {
    depthOf.set(A, depth);
    heldUnknown.clear();
    const inSub = subtree.get(A) ?? [];
    const aliasA = aliasOfContainer(A);
    const own = directUse.get(A);

    let canHost = aliasA !== name;
    // hoist.ts runs no hoistTo for a folder whose locator is already on the path, nor for anything below it:
    // only their own dependencies stay
    const ownOnly = belowPathLoc.has(A);
    let forced: string | null = null;
    if (canHost && own) {
      for (const o of own) {
        if (!resolvedAt.has(o)) {
          if (forced !== null && forced !== uses[o].i && unsupported === null)
            unsupported = {why: `container uses two idents of the name`, subcase: `placer-container-two-idents`};
          forced = uses[o].i;
        }
      }
    }

    if (canHost && forced === null && ownOnly)
      canHost = false;

    // hoist.ts "cannot shadow peer": nothing is hoisted into a folder whose package has the name as a peer
    if (canHost && forced === null && (peerHere.has(A) || (A !== `` && input.peerNamesOf?.(A)?.includes(name))))
      canHost = false;

    // A use below already resolved higher up is shadowed by a folder here, unless the folder holds the
    // same ident (hoist.ts compares idents, so another instance of the same version passes)
    const above = new Set<string>();
    if (canHost && forced === null)
      for (const k of inSub)
        if (!uses[k].peer && resolvedAt.has(k))
          above.add(uses[k].i);
    if (above.size > 1)
      canHost = false;

    // the shut ident still sits above A
    let shutAt: string | undefined;
    const sx = shut?.get(A);
    if (sx !== undefined && A !== `` && inSub.length > 0) {
      const ch = uses[inSub[0]].chain;
      for (let m = ch.indexOf(A) + 1; m > 0 && m < ch.length; m++) {
        const h = hosts.get(ch[m]);
        if (h !== undefined) {
          if (h === sx)
            shutAt = sx;
          break;
        }
      }
    }

    if (canHost) {
      let order: Array<string>;
      let statsOf: Map<string, {prio: number, lo: number, hi: number, dependents: Set<string>, peerDependents: Set<string>}> | null = null;
      // the root's users per ident as Yarn's preference map counts them (walk.ts walkFirst at B), when known for
      // every ident: a peer use counts the input tree's peer, not the folder the delta's pick gives it
      let yarnUsers: Map<string, number> | null = null;
      const usersOf = (i: string, st: {dependents: Set<string>, peerDependents: Set<string>}) => yarnUsers?.get(i) ?? st.dependents.size + st.peerDependents.size;
      if (forced !== null) {
        order = [forced];
      } else {
        // lo/hi: the priority's bounds when some use's priority is not known (`pu`)
        const stats = new Map<string, {prio: number, lo: number, hi: number, dependents: Set<string>, peerDependents: Set<string>}>();
        graphPeers.clear();
        for (const k of inSub) {
          const use = uses[k];
          if (!use.peer && resolvedAt.has(k))
            continue;
          let s = stats.get(use.i);
          if (!s) {
            s = {prio: 0, lo: 0, hi: 0, dependents: new Set(), peerDependents: new Set()};
            stats.set(use.i, s);
          }
          s.prio = Math.max(s.prio, use.p);
          s.lo = Math.max(s.lo, use.pu ? 0 : use.p);
          s.hi = Math.max(s.hi, use.pu ? Math.max(use.p, 1) : use.p);
          if (use.peer)
            s.peerDependents.add(use.u);
          else
            s.dependents.add(use.u);
        }
        if (A === `` && input.peerIdentsOfUser && stats.size > 1) {
          for (const k of inSub) {
            const u = uses[k].u;
            if (!uses[k].peer || graphPeers.has(u))
              continue;
            const all = input.peerIdentsOfUser(u);
            if (all !== null)
              graphPeers.set(u, all);
          }
          for (const s of stats.values())
            for (const u of graphPeers.keys())
              s.peerDependents.delete(u);
        }
        // at the root, a peer use counts for the idents the package's instances get in the input tree, not for the
        // folder it resolves through (whose ident follows the pick: the root's @typescript-eslint/parser 8.69.0 or
        // 8.44.1 decides which instance of eslint-module-utils sits at the root, and the count went with it)
        let byFolder: Set<string> | null = null;
        for (const [u, all] of graphPeers) {
          for (const i of all)
            stats.get(i)?.peerDependents.add(u);
          if (rulesEnabled()) {
            byFolder ??= new Set(inSub.filter(k => uses[k].peer).map(k => `${uses[k].u}\u0000${uses[k].i}`));
            if ([...stats].some(([i, s]) => s.peerDependents.has(u) !== byFolder!.has(`${u}\u0000${i}`)))
              ruleHit(`root-peer-count-input-tree`, name);
          }
        }
        // hoist.ts buildPreferenceMap walks every node below A and counts its self-reference (NodeModulesLinker
        // gives each package its own name; buildPackageTree keeps it for a hard package), so an ident with a
        // regular use below A is one of its own users. graph.ts records no use for that plain self-reference, only
        // an alias folder's (wrap-ansi-cjs -> wrap-ansi), so the alias's ident alone had it: 1027-00+6h-c428,
        // wrap-ansi 6.2.0 and 7.0.0 tie at 5 at the root (6.2.0 met first at B) but read 4 and 5 here. A soft
        // package (workspace, portal, link) is a leaf of the input tree, with no self-reference
        for (const [i, s] of stats)
          if (s.dependents.size > 0 && !selfReplaced.has(i) && !/@(?:workspace|portal|link):/.test(i))
            s.dependents.add(i);
        order = [...stats.keys()];
        statsOf = stats;
        if (A === `` && stats.size > 1 && input.rootUsers) {
          const m = input.rootUsers();
          if (m !== null && order.every(i => m.has(i))) {
            yarnUsers = m;
            if (order.some(i => m.get(i) !== stats.get(i)!.dependents.size + stats.get(i)!.peerDependents.size))
              ruleHit(`root-users-at-b`, name);
            if (input.trace) {
              input.trace(`<root>: Yarn's users at B ${order.map(i => `${i} ${m.get(i)}`).join(`; `)}`);
            }
          }
        }
        // a tie the recorded walk at A cannot order: Yarn's walk from A at B, when it meets every tied ident
        if (A !== `` && input.walkB) {
          const keys = [...stats.keys()];
          const tied = new Set<string>();
          for (let x = 0; x < keys.length; x++) {
            for (let y = x + 1; y < keys.length; y++) {
              const sa = stats.get(keys[x])!;
              const sb = stats.get(keys[y])!;
              // also a tie the recorded walk orders where what the root's pass leaves in the workspace changed
              if (sa.prio === sb.prio && sa.dependents.size + sa.peerDependents.size === sb.dependents.size + sb.peerDependents.size && (!orderKnown(A, keys[x], keys[y]) || (input.walkStale && (input.walkStale(A, keys[x]) ?? input.walkStale(A, keys[y])) !== null))) {
                tied.add(keys[x]);
                tied.add(keys[y]);
              }
            }
          }
          if (tied.size > 0) {
            const w = input.walkB(A);
            if (w !== null && [...tied].every(i => w.has(i))) {
              simRank.set(A, w);
              ruleHit(`nested-walk-at-b`, name);
              if (input.trace)
                input.trace(`${A}: ties ordered by the walk at B (${[...tied].map(i => `${i} ${w.get(i)![0]}`).join(', ')})`);
            } else if (input.trace) {
              input.trace(`${A}: the walk at B ${w === null ? 'is not sure' : `misses ${[...tied].filter(i => !w.has(i)).join(', ')}`}`);
            }
          }
        }
        if (input.trace)
          input.trace(`${A || '<root>'}: stats ${[...stats].map(([i, st]) => `${i} prio ${st.prio} users ${st.dependents.size}+${st.peerDependents.size} first ${first[i]}`).join('; ')}`);
        order.sort((a, b) => {
          const sa = stats.get(a)!;
          const sb = stats.get(b)!;
          if (sa.prio !== sb.prio)
            return sb.prio - sa.prio;
          const ua = usersOf(a, sa);
          const ub = usersOf(b, sb);
          if (ua !== ub)
            return ub - ua;
          const fa = rankAt(A, a);
          const fb = rankAt(A, b);
          return fa - fb;
        });
      }

      if (input.trace)
        input.trace(`${A || '<root>'}: order ${order.map(o => o).join(', ')}${forced ? ' (forced)' : ''}`);
      let chosen: string | null = null;
      for (let ci = 0; ci < order.length; ci++) {
        const cand = order[ci];
        if (above.size > 0 && !above.has(cand))
          continue;
        const hoistable: Array<number> = [];
        for (const k of inSub) {
          const use = uses[k];
          if (use.peer || resolvedAt.has(k) || use.i !== cand)
            continue;
          if (use.chain[0] === A || (!ownOnly && !blocked(k, A, cand)))
            hoistable.push(k);
        }
        if (hoistable.length === 0)
          continue;
        if (shutAt !== undefined && forced === null && cand !== shutAt) {
          shutSkipped.add(A);
          continue;
        }
        // whether hoist.ts runs hoistTo for A at all is not known: it matters only when something rises into A
        if (!ownOnly && belowMaybePathLoc.has(A) && unsupported === null && hoistable.some(k => uses[k].chain[0] !== A))
          unsupported = {why: `same-locator rule at ${A || '<root>'}: whether hoist.ts walks from it depends on the virtual instance of a new folder above`, subcase: `placer-same-locator-walk-from`};
        // hoist.ts tries the ci-th candidate of every name in pass ci, then moves each name not yet at A on to
        // its next candidate (the last one stays and is tried again). A use whose peer sits at A only from a
        // later pass fails its peer check in pass ci; if every use of the candidate does, the name moves on
        let pass = forced !== null ? -1 : ci;
        if (forced === null && input.passOf) {
          let best = Number.MAX_SAFE_INTEGER;
          for (const k of hoistable) {
            const use = uses[k];
            let need = ci;
            if (use.peers) {
              const iA = use.chain.indexOf(A);
              for (const [pname, j] of peerInfo(k).js) {
                if (j !== iA)
                  continue;
                const q = input.passOf(A, pname);
                if (q !== undefined && q > need) {
                  need = q;
                }
              }
            }
            if (need < best)
              best = need;
          }
          if (best > ci && ci < order.length - 1) {
            passSkips++;
            ruleHit(`peer-pass-wait`, name);
            if (input.trace)
              input.trace(`${A || '<root>'}: ${cand} (candidate ${ci}) waits for a peer placed there in pass ${best}: skipped`);
            continue;
          }
          pass = best;
        }
        // hoist.ts drops a node hoisted into a folder of its own package under another name (and keeps a
        // folder's own dependency on itself as a self-reference): not modelled
        if (aliasA !== null && aliasA !== name && unsupported === null && cand === identOfContainer(A)) {
          if (forced === null ? hoistable.some(k => uses[k].chain[0] !== A) : hoistable.some(k => !uses[k].self))
            unsupported = {why: `${name} -> ${cand} would go into ${A}, a folder of the same package under another name`, subcase: `placer-alias-own-package`};
        }
        // A tie below the root is broken by hoist.ts's traversal order from A, which the bake does not record
        if (forced === null && unsupported === null && statsOf !== null) {
          const sc = statsOf.get(cand)!;
          const uc = usersOf(cand, sc);
          for (const other of order) {
            if (other === cand)
              continue;
            const so = statsOf.get(other)!;
            const uo = usersOf(other, so);
            const tied = so.prio === sc.prio && uo === uc;
            const prioUnknown = above.size === 0 && (sc.lo !== sc.hi || so.lo !== so.hi);
            if (!tied && !prioUnknown)
              continue;
            let reachable = false;
            for (const k of inSub) {
              const use = uses[k];
              if (!use.peer && !resolvedAt.has(k) && use.i === other && (use.chain[0] === A || (!ownOnly && !blocked(k, A, other)))) {
                reachable = true;
                break;
              }
            }
            if (!reachable)
              continue;
            // a tie the recorded walk orders, where what the root's pass leaves in the workspace changed: only the
            // walk at B can order it
            const stale = tied && A !== `` && input.walkStale ? input.walkStale(A, cand) ?? input.walkStale(A, other) : null;
            if (stale !== null) {
              const w = input.walkB?.(A) ?? null;
              const wc = w?.get(cand);
              const wo = w?.get(other);
              if (wc === undefined || wo === undefined || wc[0] > wo[0]) {
                unsupported = {why: `tie at ${A} between ${cand} and ${other}: ${stale}, a walk tree A never had${w === null ? '' : ' (the walk at B orders it otherwise or misses one)'}`, subcase: `placer-ws-walk-stale-tie`};
                break;
              }
              ruleHit(`workspace-walk-stale`, name);
            }
            // the winner is only certain when Yarn's walk order at A is known for both
            if (tied && rulesEnabled() && orderKnown(A, cand, other)) {
              const how = tieRule(A, cand, other);
              if (how !== null)
                ruleHit(how, name);
            }
            if (tied && !orderKnown(A, cand, other)) {
              const fmt = (x: [number, number] | null) => x === null ? `unknown` : `(${x[0]}, ${x[1]}]`;
              const changed = A !== `` ? input.walkChanged?.(A) ?? null : null;
              unsupported = {why: `tie at ${A || '<root>'} between ${cand} and ${other} without Yarn's walk order there (${fmt(spanAt(A, cand))} and ${fmt(spanAt(A, other))})${changed ? `: ${changed}, a walk tree A never had` : ``}${A === `` && input.rootKnownBefore !== undefined ? `, and tree A's walk record is not usable` : ``}`, subcase: `placer-tie-no-walk-order`};
              break;
            }
            // a virtual target's priority (1 when its instance is shared with a workspace's) not known: the
            // candidate must win whatever it is
            if (prioUnknown) {
              const wins = sc.lo > so.hi || (sc.lo === so.hi && (uc > uo || (uc === uo && orderKnown(A, cand, other) && rankAt(A, cand) < rankAt(A, other))));
              if (!wins) {
                unsupported = {why: `hoist priority at ${A || '<root>'} between ${cand} (${sc.lo}..${sc.hi}) and ${other} (${so.lo}..${so.hi}) not known (virtual instance shared with a workspace or not)`, subcase: `placer-prio-unknown`};
                break;
              }
            }
          }
        }
        // A changes its ident of the name at the same priority, and a peer use counted for the new one resolves
        // through A itself (no folder between has its own use of the name): its ident follows A's pick, where Yarn
        // counts the peer its parent gives the instance in the input tree. Unless every user of the package gives it
        // that ident, the pick stands only if it still wins with such users counted for tree A's ident instead
        const atA = input.hostsA?.get(A);
        const sA = atA === undefined ? undefined : statsOf?.get(atA);
        if (statsOf !== null && yarnUsers === null && unsupported === null && sA !== undefined && atA !== cand && sA.prio === statsOf.get(cand)!.prio) {
          const through = (k: number) => {
            const ch = uses[k].chain;
            for (let j = 1; j < ch.length && ch[j] !== A; j++)
              if (directUse.has(ch[j]))
                return false;
            return ch.includes(A);
          };
          const sc = statsOf.get(cand)!;
          const candPeers = new Set<string>();
          const atAPeers = new Set(sA.peerDependents);
          let example: number | null = null;
          for (const k of inSub) {
            const use = uses[k];
            if (!use.peer || use.i !== cand || graphPeers.has(use.u))
              continue;
            // backed when every user of the package gives it this very ident as its own dependency
            const givers = through(k) ? input.peerGivers?.(use.u, name) ?? null : null;
            if (through(k) && !(givers !== null && givers.size === 1 && givers.has(cand))) {
              atAPeers.add(use.u);
              example ??= k;
            } else {
              candPeers.add(use.u);
            }
          }
          if (example !== null) {
            const uc = sc.dependents.size + candPeers.size;
            const ua = sA.dependents.size + atAPeers.size;
            if (!(uc > ua || (uc === ua && orderKnown(A, cand, atA!) && rankAt(A, cand) < rankAt(A, atA!))))
              unsupported = {why: `${A || '<root>'} goes from ${atA} to ${cand}, and the peer use of ${uses[example].u} at ${uses[example].chain[0]} resolves through ${A || '<root>'}: its ident follows the pick`, subcase: `placer-peer-count-follows-pick`};
          }
        }
        hosts.set(A, cand);
        chosen = cand;
        passes.set(A, pass);
        // a self reference makes no folder; neither does a workspace's own link kept at the workspace (its
        // `$wsroot$` node depends on the workspace: populateNodeModulesTree skips that self reference too)
        const ownLink = (k: number) => uses[k].chain[0] === A && uses[k].u.includes(`$wsroot$@`) && uses[k].u.replace(`$wsroot$@`, `@`) === uses[k].i;
        if (hoistable.some(ownLink))
          ruleHit(`ws-own-link-kept`, name);
        if (hoistable.some(ownLink) || hoistable.every(k => uses[k].self && !uses[k].selfFolder))
          selfHosts.add(A);
        for (const k of hoistable)
          resolvedAt.set(k, A);
        break;
      }
      // a use held back only by what --delta cannot know decides A when its ident comes no later than the winner
      if (unsupported === null && heldUnknown.size > 0) {
        const at = chosen === null ? order.length : order.indexOf(chosen);
        for (const [k, why] of heldUnknown) {
          const ci = order.indexOf(uses[k].i);
          if (ci >= 0 && ci <= at && !resolvedAt.has(k)) {
            unsupported = why;
            break;
          }
        }
      }
    }

    const ch = children.get(A);
    if (ch) {
      for (const c of ch) {
        // only descend where something is left to place
        const sub = subtree.get(c)!;
        let pending = false;
        for (const k of sub) {
          if (!uses[k].peer && !resolvedAt.has(k)) {
            pending = true;
            break;
          }
        }
        if (pending) {
          process(c, depth + 1);
        }
      }
    }
  };

  if (regular.length > 0)
    process(``, 0);

  for (const k of regular) {
    if (!resolvedAt.has(k) && unsupported === null)
      unsupported = {why: `use left unresolved (${uses[k].u} at ${uses[k].chain[0] || '<root>'} needs ${uses[k].i})`, subcase: `placer-use-unresolved`};
    // a merged-away node had hoisted the name out of itself: one that keeps it is not Yarn's history
    if (uses[k].ghost && resolvedAt.get(k) === uses[k].chain[0] && unsupported === null)
      unsupported = {why: `a node merged into ${uses[k].chain[1] || '<root>'} (${uses[k].u}) keeps ${uses[k].i} in its own folder`, subcase: `placer-merged-keeps-name`};
  }

  for (const c of selfHosts)
    hosts.delete(c);

  const resolved = new Map<string, string>();
  for (const k of regular)
    if (!uses[k].ghost && resolvedAt.has(k))
      resolved.set(uses[k].chain[0], resolvedAt.get(k)!);

  return {hosts, passes, passSkips, selfHosts, landed: resolvedAt, unsupported, resolved, shutSkipped: shutSkipped.size > 0 ? [...shutSkipped] : undefined};
}

// ---------------------------------------------------------------------------
// Self-check against the real hoister's layout (bake time)

export type GraphLike = {
  ghosts?: Map<string, Array<GhostUse>>;
  names: Map<string, {name: string, uses: Array<{c: string, u: string, i: string, p: number, peer?: 1, pn?: Array<string>, self?: 1, pr?: Record<string, string | null>, self?: 1 | 2}>, folders: Array<{f: string, i: string}>, pref: Record<string, [number, number, number, number]>}>;
  containers: Map<string, {parent: string | null, locs?: Array<string>}>;
};

export function chainOf(containers: GraphLike[`containers`], c: string, cache?: Map<string, Array<string>>) {
  const hit = cache?.get(c);
  if (hit)
    return hit;
  const chain: Array<string> = [];
  let cur: string | null = c;
  while (cur !== null) {
    chain.push(cur);
    const info = containers.get(cur);
    if (!info)
      throw new Error(`Unknown container ${cur}`);
    cur = info.parent;
  }
  cache?.set(c, chain);
  return chain;
}

export function placerInputFor(graph: GraphLike, name: string, cache?: Map<string, Array<string>>): PlacerInput {
  const rec = graph.names.get(name)!;
  const first: Record<string, number> = {};
  for (const [ident, [f]] of Object.entries(rec.pref))
    first[ident] = f;
  // development: NM_DELTA_SELFCHECK_HOSTS=1 gives the self-check tree A's folders, as the CI path has them
  const hostsA = process.env.NM_DELTA_SELFCHECK_HOSTS === `1` ? new Map(rec.folders.map(f => [f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``), f.i])) : undefined;
  return {
    name,
    first,
    hostsA,
    nested: (rec as any).nested,
    locs: c => graph.containers.get(c)?.locs,
    peerNamesOf: c => peerNamesFromGraph(graph, c),
    passOf: (c, n) => passesFromGraph(graph, n, cache)?.get(c),
    resolvedOf: (n, f) => resolvedFromGraph(graph, n, cache)?.get(f),
    holder: (c, n) => holderFromGraph(graph, c, n),
    provides: (c, n) => providesFromGraph(graph, c, n),
    uses: rec.uses.map(u => toPlacerUse(u, chainOf(graph.containers, u.c, cache))),
  };
}

export function toPlacerUse(u: {c: string, u: string, i: string, p: number, peer?: 1, pn?: Array<string>, self?: 1 | 2, pr?: Record<string, string | null>}, chain: Array<string>): PlacerUse {
  const out: PlacerUse = {chain, u: u.u, i: u.i, p: u.p, peer: !!u.peer, pn: u.pn, self: !!u.self, selfFolder: u.self === 2};
  if (u.pr)
    out.peers = u.pr as Record<string, string>;
  if ((u as any).dm)
    out.dm = (u as any).dm;
  if ((u as any).mmb)
    out.mmb = (u as any).mmb;
  if ((u as any).ph !== undefined)
    out.ph = (u as any).ph;
  return out;
}

// Each name's hoisting passes, placed on demand (a placement reads its peers' passes); a name still being
// placed (a peer cycle) reads as not known
const passIndex = new WeakMap<object, Map<string, Map<string, number> | null>>();
export function passesFromGraph(graph: GraphLike, n: string, cache?: Map<string, Array<string>>): Map<string, number> | null {
  let idx = passIndex.get(graph);
  if (!idx) {
    idx = new Map();
    passIndex.set(graph, idx);
  }
  if (!idx.has(n)) {
    idx.set(n, null);
    const rec = graph.names.get(n);
    idx.set(n, !rec || rec.uses.length === 0 || n.endsWith(`$wsroot$`) ? new Map() : placeName(placerInputFor(graph, n, cache)).passes);
  }
  return idx.get(n)!;
}

const resolvedIndex = new WeakMap<object, Map<string, Map<string, string> | null>>();
export function resolvedFromGraph(graph: GraphLike, n: string, cache?: Map<string, Array<string>>): Map<string, string> | null {
  let idx = resolvedIndex.get(graph);
  if (!idx) {
    idx = new Map();
    resolvedIndex.set(graph, idx);
  }
  if (!idx.has(n)) {
    idx.set(n, null);
    const rec = graph.names.get(n);
    idx.set(n, !rec || rec.uses.length === 0 || n.endsWith(`$wsroot$`) ? new Map() : placeName(placerInputFor(graph, n, cache)).resolved);
  }
  return idx.get(n)!;
}

// The peer names of a folder's package: those of any use that resolves to its ident (graph.ts `pn` is the
// target node's peerNames, the same for every virtual instance of a package)
const peerIndex = new WeakMap<object, Map<string, Array<string> | undefined>>();
export function peerNamesFromGraph(graph: GraphLike, c: string): Array<string> | undefined {
  let idx = peerIndex.get(graph);
  if (!idx) {
    idx = new Map();
    peerIndex.set(graph, idx);
  }
  if (idx.has(c))
    return idx.get(c);
  const alias = aliasOfContainer(c);
  const ident = (graph.containers.get(c) as {ident?: string} | undefined)?.ident;
  const out = alias === null || ident === undefined ? undefined : graph.names.get(alias)?.uses.find(u => u.i === ident && u.pn)?.pn;
  idx.set(c, out);
  return out;
}

// containers whose package has a name as a regular dependency: `${container}\0${name}`
const providesIndex = new WeakMap<object, Set<string>>();
export function providesFromGraph(graph: GraphLike, c: string, n: string): boolean {
  let idx = providesIndex.get(graph);
  if (!idx) {
    idx = new Set();
    for (const r of graph.names.values())
      for (const u of r.uses)
        if (!u.peer)
          idx.add(`${u.c}\0${r.name}`);
    providesIndex.set(graph, idx);
  }
  return idx.has(`${c}\0${n}`);
}

const holderIndex = new WeakMap<object, Map<string, string>>();
export function holderFromGraph(graph: GraphLike, c: string, n: string): string | null {
  let idx = holderIndex.get(graph);
  if (!idx) {
    idx = new Map();
    for (const r of graph.names.values())
      for (const f of r.folders)
        idx.set(f.f, f.i);
    for (const r of graph.names.values())
      for (const u of r.uses)
        if (u.self && !idx.has(folderOf(u.c, r.name)))
          idx.set(folderOf(u.c, r.name), u.i);
    holderIndex.set(graph, idx);
  }
  return idx.get(folderOf(c, n)) ?? null;
}

export const inSubtree = (c: string, X: string) => X === `` || c === X || c.startsWith(`${X}/`);
export const hostOfFolder = (f: string) => f.slice(0, f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);

/**
 * The topmost containers where the placer and tree A disagree about a name. Below each, Yarn's multi-round
 * history decided (a node merged away after it hoisted the name, an orphan left at a hoisting root); the state
 * keeps tree A's folders there, and `--delta` reuses them only while nothing in that subtree changes.
 */
export function historyRegions(hosts: Map<string, string>, folders: Array<{f: string, i: string}>): Array<string> {
  const want = new Map(folders.map(f => [hostOfFolder(f.f), f.i]));
  const differ = new Set<string>();
  for (const [c, i] of want)
    if (hosts.get(c) !== i)
      differ.add(c);
  for (const c of hosts.keys())
    if (!want.has(c))
      differ.add(c);
  return [...differ].filter(c => ![...differ].some(x => x !== c && inSubtree(c, x))).sort();
}

export function compareHosts(name: string, hosts: Map<string, string>, folders: Array<{f: string, i: string}>) {
  const want = new Map(folders.map(f => [f.f, f.i]));
  const got = new Map([...hosts].map(([c, i]) => [folderOf(c, name), i]));
  const diffs: Array<string> = [];
  for (const [f, i] of want)
    if (got.get(f) !== i)
      diffs.push(`${f}: yarn ${i}, placer ${got.get(f) ?? `(none)`}`);
  for (const [f, i] of got)
    if (!want.has(f))
      diffs.push(`${f}: yarn (none), placer ${i}`);
  return diffs;
}

export function selfCheckGraph(graph: GraphLike) {
  const cache = new Map<string, Array<string>>();
  const failed: Array<{name: string, why: string, subcase: string, regions?: Array<string>}> = [];
  // names reproduced only with the uses of nodes Yarn merged away (recorded in the state as `gh`)
  const ghosted = new Map<string, Array<GhostUse>>();
  let ok = 0;
  let skipped = 0;
  for (const name of graph.names.keys()) {
    const rec = graph.names.get(name)!;
    // `$wsroot$` names are the hoister's workspace nodes: they never make a folder
    if (rec.uses.length === 0 || name.endsWith(`$wsroot$`)) {
      skipped++;
      continue;
    }
    const input = placerInputFor(graph, name, cache);
    const res = placeName(input);
    const diffs = compareHosts(name, res.hosts, rec.folders);
    const gl = graph.ghosts?.get(name);
    if (diffs.length > 0 && gl && gl.length > 0) {
      const prio = new Map(rec.uses.map(u => [u.i, u.p]));
      const resG = placeName({...input, uses: [...input.uses, ...ghostPlacerUses(gl, c => chainOf(graph.containers, c, cache), i => prio.get(i) ?? 0)]});
      if (resG.unsupported === null && compareHosts(name, resG.hosts, rec.folders).length === 0) {
        ghosted.set(name, gl);
        ok++;
        continue;
      }
    }
    if (diffs.length > 0) {
      const why = `${diffs.length} folders differ (${diffs.slice(0, 3).join(`; `)})${res.unsupported ? ` [${res.unsupported.why}]` : ``}`;
      // without another unsupported rule, the difference is Yarn's history: keep tree A's folders there
      failed.push(res.unsupported ? {name, why, subcase: `differ-${res.unsupported.subcase}`} : {name, why, subcase: `differ-history`, regions: historyRegions(res.hosts, rec.folders)});
    } else if (res.unsupported) {
      failed.push({name, why: `matched, but ${res.unsupported.why}`, subcase: `matched-${res.unsupported.subcase}`});
    } else {
      ok++;
    }
  }
  return {ok, failed, skipped, ghosted};
}
