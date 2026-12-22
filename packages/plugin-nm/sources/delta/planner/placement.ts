import {MAX_ROUNDS, Guard, Use, mkUse, LockEntry, sameHosts, identOfPeerSpec}                    from './common';
import {rulesEnabled, newSink, setSink, ruleHit}                                                 from '../rules';
import {aliasOfContainer, folderOf, PlacerUse, PlacerResult, placeName, inSubtree, hostOfFolder, PlacerLimit} from '../placer';
import {nameOfIdent, bakeHasRecords}                                                             from '../state';
import {InstanceData, InstanceUse, virtualPriorities}                                           from '../instances';
import type {WalkRecord}                                                                         from '../walk';
import {devirt}                                                                                  from './lockfile';
import type {readChanges}                                                                        from './changedFiles';
import type {readSourceDelta}                                                                    from './sourceDelta';
import type {openState}                                                                          from './stateFile';
import type {checkEntries}                                                                       from './entryChecks';
import type {seedChanges}                                                                        from './seeds';
import type {readManifestChanges}                                                                from './manifestChanges';
import type {workingUses}                                                                        from './uses';
import type {peerDecisions}                                                                      from './peerDecisions';
import type {aliasSelfCopies}                                                                    from './aliases';
import type {peerIdents}                                                                         from './peerIdents';
import type {walkAtB}                                                                            from './walkAtB';
import type {placementInputs}                                                                    from './placementInputs';
import type {Base, From}                                                                         from './context';

/** `[...m].sort().join('\n')` differs for the two maps (the placement loop's change test), without the sort when it can */
const resolvedKeyChanged = (x: Map<string, string> | null | undefined, y: Map<string, string> | null | undefined) => {
  const key = (m: Map<string, string> | null | undefined) => m ? [...m].sort().join(`\n`) : ``;
  const nx = x?.size ?? 0;
  const ny = y?.size ?? 0;
  if (nx === ny) {
    let same = true;
    if (x) {
      for (const [k, v] of x) {
        if (y!.get(k) !== v || (v === undefined && !y!.has(k))) {
          same = false;
          break;
        }
      }
    }
    if (same)
      return false;
  }
  // the keys hold one `k,v` line per entry: as multisets of lines, unless a line holds a newline
  const lines = (m: Map<string, string> | null | undefined) => m ? [...m].map(e => `${e}`) : [];
  const lx = lines(x);
  const ly = lines(y);
  if (lx.some(l => l.includes(`\n`)) || ly.some(l => l.includes(`\n`)))
    return key(x) !== key(y);
  if (lx.length !== ly.length)
    return true;
  const count = new Map<string, number>();
  for (const l of lx)
    count.set(l, (count.get(l) ?? 0) + 1);
  for (const l of ly) {
    const c = count.get(l);
    if (!c)
      return true;
    count.set(l, c - 1);
  }
  return false;
};

export type PlaceInput =
  Base<`counts` | `lap` | `placementHits`>
  & From<typeof readChanges, `focusA`>
  & From<typeof readSourceDelta, `changedEntriesA`>
  & From<typeof openState, `state`>
  & From<typeof checkEntries, `isExternalSoft`>
  & From<typeof seedChanges, `lookupB` | `userChanges`>
  & From<typeof readManifestChanges, `descriptorFor`>
  & From<typeof workingUses,
    `S` | `addSeed` | `chainInfoOf` | `chainOf` | `containersB` | `depTemplates` | `entryByResolutionB` |
    `foldersOfIdentA` | `getUses` | `hostOf` | `hostsAOf` | `newFolders` | `peerTemplates` | `placed` | `rec` |
    `usedAtA` | `usesB` | `usesA` | `usesAtB`>
  & From<typeof peerDecisions,
    `hasPeerUse` | `peerRefresh` | `peerSpecFor` | `peerUseWatch` | `peerUsers` | `peersOfIdent` |
    `stopIfPassedPastOther`>
  & From<typeof aliasSelfCopies,
    `aliasNamesOf` | `besideSeen` | `instancesAt` | `landedCtx` | `peerCtx` | `syncSelf`>
  & From<typeof peerIdents, `keyNames` | `landedUses` | `peerIdentsAt` | `peerIdentsByParent` | `userHostsOf`>
  & From<typeof walkAtB, `dmWatchers` | `nestedB` | `rootUsersB`>
  & From<typeof placementInputs,
    `awayByName` | `awayKey` | `awayUses` | `derivedShadows` | `folderIsNew` | `ghostPlaced` | `ghostUsesOf` |
    `goneIndex` | `histPlaced` | `mmsContainer` | `passesAOf` | `passesB` | `peerIdentsOfUser` | `peerJsons` | `peerSigs` | `pending` |
    `placerInputB` | `putAway` | `resolvedB` | `resolvedWatchers` | `templateUsers` | `traceNames` | `unsettled` |
    `userNameOf` | `virtualFromBake`>;

// 5-6. Patch and place, until nothing more moves: the rounds, each placing the names pending again
export function place(input: PlaceInput) {
  const {
    S, addSeed, aliasNamesOf, awayByName, awayKey, awayUses, besideSeen, chainInfoOf, chainOf, changedEntriesA,
    containersB, counts, depTemplates, derivedShadows, descriptorFor, dmWatchers, entryByResolutionB, focusA,
    folderIsNew, foldersOfIdentA, getUses, ghostPlaced, ghostUsesOf, goneIndex, hasPeerUse, histPlaced, hostOf,
    hostsAOf, instancesAt, isExternalSoft, keyNames, landedCtx, landedUses, lap, lookupB, mmsContainer, nestedB, newFolders,
    passesAOf, passesB, peerCtx, peerIdentsAt, peerIdentsByParent, peerIdentsOfUser, peerJsons, peerRefresh, peerSigs, peerSpecFor,
    peerTemplates, peerUseWatch, peerUsers, peersOfIdent, pending, placed, placementHits, placerInputB, putAway, rec,
    resolvedB, resolvedWatchers, rootUsersB, state, stopIfPassedPastOther, syncSelf, templateUsers, traceNames, unsettled, usedAtA,
    userChanges, userHostsOf, userNameOf, usesB, virtualFromBake,
    usesA, usesAtB,
  } = input;
  // The ident a peer decision gives the use's target on the folders now (identOfPeerSpec)
  const identOfSpec = (y: Use, spec: string | undefined, p: string): string | undefined => {
    const selfAt = (c: string) => usesAtB(p).atC(c).some(z => z.self && !z.peer);
    const i = identOfPeerSpec(spec, () => chainOf(y.c), hostOf(p), selfAt, c => depAtB(p, c));
    if (rulesEnabled() && i !== identOfPeerSpec(spec, () => chainOf(y.c), hostOf(p), selfAt))
      ruleHit(`peer-spec-own-dependency`, p);
    return i;
  };
  // the ident the package in folder c depends on under name p (its regular uses there agree), undefined when it lists
  // none (identOfPeerSpec). A folder whose uses are not made yet (new at B, its user still to be placed under p)
  // reads the package's own: a regular dependency resolves to one locator for every instance of the package
  const depAtB = (p: string, c: string): string | undefined => {
    let i: string | undefined;
    let any = false;
    for (const z of usesAtB(p).atC(c)) {
      if (z.peer || z.self)
        continue;
      any = true;
      if (i !== undefined && i !== z.i)
        return undefined;
      i = z.i;
    }
    if (any || !newFolders.has(c))
      return i;
    return depAtNewFolder(p, c);
  };
  const depAtNewFolder = (p: string, c: string): string | undefined => {
    const info = containersB.get(c);
    if (!info || info[2] || info[1].length !== 1)
      return undefined;
    const u = devirt(info[1][0]);
    const own = new Set<string>();
    for (const d of depTemplates.get(u) ?? [])
      if (d.name === p)
        own.add(d.ident);
    if (!userChanges.get(u))
      for (const z of usesAtB(p).byU(u))
        if (!z.peer && !z.self)
          own.add(z.i);
    if (own.size === 1)
      ruleHit(`peer-spec-own-dependency-new-folder`, p);
    return own.size === 1 ? [...own][0] : undefined;
  };
  // per name, folder host and user ident: tree A's users below the host (usersBelowChange)
  const usersBelowA = new Map<string, string>();
  // Once placement settles: the peer uses of a user in a folder new at B, or one whose resolving uses changed,
  // must be what those uses' peer decisions give now (made again on the final folders). Tree A's peer uses stay
  // where the instances that brought them have gone elsewhere (confluence's @atlassian/emcee 21.121.45 leaves
  // the root's folder for its own, and the root's keeps its peer use of @sentry/browser 6.19.7), and a decision
  // read before its peer's folders settled goes stale: when the uses give a known ident that differs, stop
  const checkPeerUsesFollow = () => {
    const resolving = (alias: string, list: Array<Use>, hosts: Map<string, string>) => {
      const by = new Map<string, Array<Use>>();
      for (const y of list) {
        if (y.peer || y.self)
          continue;
        let at: string | undefined;
        try {
          at = chainOf(y.c).find(c => hosts.has(c));
        } catch {
          continue;
        }
        if (at === undefined || hosts.get(at) !== y.i)
          continue;
        const k = `${folderOf(at, alias)}\u0000${y.i}`;
        let l = by.get(k);
        if (!l)
          by.set(k, l = []);
        l.push(y);
      }
      return by;
    };
    const memo = new Map<string, {now: Map<string, Array<Use>>, a: Map<string, Array<Use>>}>();
    const resolvingOf = (alias: string) => {
      let r = memo.get(alias);
      if (!r) {
        r = {now: resolving(alias, getUses(alias), hostOf(alias)), a: resolving(alias, (rec(alias)?.uses ?? []) as Array<Use>, hostsAOf(alias))};
        memo.set(alias, r);
      }
      return r;
    };
    // whether a folder of any name sits in the folder's own node_modules at B
    const nestsIn = (folder: string) => {
      const under = `${folder}/`;
      for (const n of usesB.keys())
        for (const host of hostOf(n).keys())
          if (host === folder || host.startsWith(under))
            return true;
      return false;
    };
    // whether a package nested in the folder's own node_modules takes the peer too (passed on from the folder's)
    let peerTakers: Map<string, Array<string>> | null = null;
    const nestsPeerOf = (folder: string, p: string) => {
      if (peerTakers === null) {
        peerTakers = new Map();
        for (const l of usesB.values()) {
          for (const x of l) {
            if (x.peer || !x.pn)
              continue;
            for (const pn of x.pn) {
              let cs = peerTakers.get(pn);
              if (!cs)
                peerTakers.set(pn, cs = []);
              cs.push(x.c);
            }
          }
        }
      }
      const under = `${folder}/`;
      return (peerTakers.get(p) ?? []).some(c => c.startsWith(under));
    };
    // (the lists resolvingOf keeps do not change: one signature each)
    const sigs = new WeakMap<Array<Use>, string>();
    const sig = (l: Array<Use> | undefined) => {
      if (!l)
        return ``;
      let r = sigs.get(l);
      if (r === undefined)
        sigs.set(l, r = l.map(y => `${y.c}\u0000${y.u}`).sort().join(`\u0001`));
      return r;
    };
    for (const p of usesB.keys()) {
      const groups = new Map<string, Set<string>>();
      for (const x of getUses(p)) {
        if (!x.peer)
          continue;
        const k = `${x.c}\u0000${x.u}`;
        let g = groups.get(k);
        if (!g)
          groups.set(k, g = new Set());
        g.add(x.i);
      }
      for (const [k, have] of groups) {
        const [folder, u] = k.split(`\u0000`);
        const alias = aliasOfContainer(folder);
        if (alias === null)
          continue;
        const {now, a} = resolvingOf(alias);
        const ys = now.get(`${folder}\u0000${u}`);
        if (!ys || (!newFolders.has(folder) && sig(ys) === sig(a.get(`${folder}\u0000${u}`))))
          continue;
        const want = new Set<string>();
        let unknown = false;
        for (const y of ys) {
          if (!y.pn?.includes(p))
            continue;
          // tree A's peer check passed this use's target above the folder (ph, kept at B), to a folder of the same
          // ident: its instance merges there, not here (jest-snapshot 29.7.0's babel-preset-current-node-syntax goes
          // to the root past store's, which keeps the peer use of @babel/core 7.24.9 only)
          if (y.ph !== undefined && alias !== null) {
            const ch = chainOf(y.c);
            const iph = ch.indexOf(y.ph);
            if (iph > ch.indexOf(hostOfFolder(folder)) && hostOf(alias).get(y.ph) === y.i) {
              ruleHit(`peer-use-lands-at-ph`, p);
              continue;
            }
          }
          const spec = peerSpecFor(y.c, y.u, [p])[p];
          // a use tree A had as it is, whose decision made again changes kind (`n|` against `t|`): the remade one
          // reads passing on differently from the graph (post-office's @apollo/client 3.14.1 recorded `n|-1|-`,
          // remade `t|1|graphql@npm:16.12.0`), so the uses give no answer
          const was = y.pr?.[p];
          // (also a use retargeted to a new folder that kept tree A's record with its peer check, rw-6cc422: post-office's
          // @apollo/client takes graphql-tag 2.12.7 at the root, recorded `n|-1|-` with ph "")
          const keptRecord = (z: Use) => !z.peer && z.c === y.c && z.u === y.u && z.pr?.[p] === was;
          if (was !== undefined && spec !== undefined && was[0] !== spec[0] && ((a.get(`${folder}\u0000${u}`) ?? []).some(z => keptRecord(z) && z.i === y.i) || (y.ph !== undefined && usesA(alias).atCU(y.c, y.u).some(z => keptRecord(z) && z.ph === y.ph) && (ruleHit(`peer-use-record-kept-kind`, p), true)))) {
            unknown = true;
            break;
          }
          const i = identOfSpec(y, spec, p);
          if (i === undefined) {
            unknown = true;
            break;
          }
          if (i !== `-`)
            want.add(i);
        }
        // (none from every use is no answer: an instance from a path the uses do not show can bring the peer, as
        // tree A has for jest-config's optional @types/node at the root)
        if (unknown || want.size === 0)
          continue;
        const w = [...want].sort();
        const h = [...have].sort();
        if (w.join(`,`) === h.join(`,`))
          continue;
        // Stale only in idents gone at B, in a folder tree A had with nothing nested in it: no candidate of the
        // name counts the use and no dependency of the user hoists by it (mermaid 11.14.0 -> 11.17.2 takes cytoscape
        // 3.35.1, and the root's cytoscape-cose-bilkent keeps tree A's peer use of 3.33.2, which goes)
        const gone = (i: string) => ![...hostOf(p).values()].includes(i) && !usesAtB(p).byI(i).some(z => !z.peer);
        if (w.length === 1 && !newFolders.has(folder) && h.every(i => want.has(i) || gone(i)) && !nestsIn(folder)) {
          ruleHit(`peer-use-stale-gone`, p);
          continue;
        }
        // A folder right below the root, which holds what its users give: the peer resolves to the root's folder, and
        // the only count its stale uses could sway is the root's, which took Yarn's users (root-users-at-b) (adminhub
        // rw-6cc422: the root's @swc/core goes 1.15.3 -> 1.16.2, and swc-loader keeps tree A's peer use of 1.15.3)
        if (w.length === 1 && containersB.get(folder)?.[0] === `` && hostOf(p).get(``) === w[0] && rootUsersB(p) !== null) {
          ruleHit(`peer-use-stale-root`, p);
          continue;
        }
        // Stale in an instance that moved out of a folder directly under the root, with nothing nested in it: the
        // folder's instances all take the peer the root's side resolves, which the uses resolving there give, so the
        // other ident's instance sits elsewhere. Only the root's count saw the use, and it counts the package's
        // instances from the input tree (placer peerIdentsOfUser) when they are known: the use goes (the root's
        // @typescript-eslint/parser goes 8.69.0 -> 8.44.1, and the root's eslint-plugin-import keeps tree A's peer use
        // of 8.69.0, whose instance moves to platform)
        const graph = peerIdentsOfUser(p, u, new Set());
        if (!newFolders.has(folder) && chainOf(folder).length === 2 && w.every(i => have.has(i)) && graph !== null && h.every(i => graph.has(i)) && !nestsPeerOf(folder, p)) {
          ruleHit(`peer-use-moved-out`, p);
          usesB.set(p, getUses(p).filter(x => !(x.peer && x.c === folder && x.u === u && !want.has(x.i))));
          continue;
        }
        throw new Guard(`${u} in ${folder}: its peer uses of ${p} (${h.join(`, `) || `none`}) do not follow the uses resolving there (${w.join(`, `) || `none`})`, `peer-uses-stale`);
      }
    }
  };
  // peer uses peer-use-follows-merge moved, and the folder each came from
  const mergedPeerFrom = new Map<Use, string>();
  // per dependency name, per user name: container -> ident a later-round-merged copy of the user held it to in the
  // container's first-round pass (placer roundOneShut)
  const roundOneShutOf = new Map<string, Map<string, Map<string, string>>>();
  const shutFor = (n: string): Map<string, string> | undefined => {
    const by = roundOneShutOf.get(n);
    if (!by || by.size === 0)
      return undefined;
    const out = new Map<string, string>();
    for (const m of by.values())
      for (const [c, i] of m)
        out.set(c, out.has(c) && out.get(c) !== i ? `` : i);
    for (const [c, i] of out)
      if (i === ``)
        out.delete(c);
    return out;
  };
  let rounds = 0;
  let placements = 0;
  let replacedUnsettled = false;
  const replacing = new Set<string>();
  // A merged-away instance's use of a name: the folder it resolved to as the name was last placed (`at`, null when
  // the first folder up holds another ident) and the packages holding the containers from there up
  type MergedAway = {name: string, u: string, c: string, i: string, at: string | null, holders: Array<[string, string | null]>, subcase: string};
  const mergedAway: Array<MergedAway> = [];
  // the package in folder c as last placed (null: none)
  const holderOf = (c: string): string | null => {
    const info = containersB.get(c);
    const alias = aliasOfContainer(c);
    if (!info || alias === null)
      return null;
    return hostOf(alias).get(info[0] ?? ``) ?? null;
  };
  const mergedAwayUse = (name: string, x: Use, subcase: string): MergedAway => {
    const hosts = hostOf(name);
    const chain = chainOf(x.c);
    const k = chain.findIndex(c => hosts.has(c));
    const at = k >= 0 && hosts.get(chain[k]) === x.i ? chain[k] : null;
    const holders: Array<[string, string | null]> = [];
    if (at !== null)
      for (const c of chain.slice(k))
        if (c !== `` && !containersB.get(c)?.[2] && aliasOfContainer(c) !== null)
          holders.push([c, holderOf(c)]);
    return {name, u: x.u, c: x.c, i: x.i, at, holders, subcase};
  };
  // A folder of an affected name held at B only by users no workspace reaches: a dependency cycle whose last user
  // from outside left (mlly and pkg-types use each other; mermaid's @iconify/utils was their user). The placer keeps
  // a user's uses wherever a folder still holds it, so each keeps the other's; Yarn, building the tree from the
  // workspaces, has neither. Once placement settles, such users go as a removed package's do, and the names they use
  // are placed again (true: something to place)
  const droppedUnreached = new Set<string>();
  const keyOf = (n: string, h: string) => `${n}\u0000${h}`;
  // the users sitting where their uses of the folder come from; null: one is a workspace or cannot be told
  const heldUsersOf = (n: string, h: string): Array<[string, string]> | null => {
    const out: Array<[string, string]> = [];
    const hosts = hostOf(n);
    for (const x of getUses(n)) {
      if (x.self)
        continue;
      let at: string | undefined;
      try {
        at = chainOf(x.c).find(c => hosts.has(c));
      } catch {
        return null;
      }
      if (at !== h)
        continue;
      const un = aliasOfContainer(x.c);
      if (un === null)
        return null;
      const uh = hostOfFolder(x.c);
      if (hostOf(un).get(uh) === x.u)
        out.push([un, uh]);
    }
    return out;
  };
  const dropUnreached = (): boolean => {
    const reached = new Set<string>();
    for (const m of [...S]) {
      for (const h of [...hostOf(m).keys()]) {
        const first = heldUsersOf(m, h);
        if (first === null || first.length === 0)
          continue;
        const seen = new Set<string>([keyOf(m, h)]);
        const queue = [...first];
        let ok = false;
        while (queue.length > 0) {
          const [n, uh] = queue.pop()!;
          const k = keyOf(n, uh);
          if (seen.has(k))
            continue;
          seen.add(k);
          // no held user: a folder Yarn's history left (merged-away users), which it keeps
          const next = reached.has(k) ? null : heldUsersOf(n, uh);
          if (next === null || next.length === 0) {
            ok = true;
            break;
          }
          queue.push(...next);
        }
        if (ok) {
          reached.add(keyOf(m, h));
          continue;
        }
        const why = `${folderOf(h, m)}: its users at B (${first.slice(0, 3).map(([n, uh]) => folderOf(uh, n)).join(`, `)}) are kept only by each other, with no workspace reaching them`;
        // the idents in the unreached folders go as a removed package's do: each must have no other folder
        const dead = new Map<string, string>(); // ident -> folder
        for (const k of seen) {
          const [n, uh] = k.split(`\u0000`);
          const u = hostOf(n).get(uh);
          if (u === undefined)
            continue;
          dead.set(u, folderOf(uh, n));
        }
        for (const [u, f] of dead) {
          if (droppedUnreached.has(u))
            throw new Guard(`${why} (${f} stays after its users went)`, `cycle-folder-stays`);
          for (const n of new Set([nameOfIdent(u), ...(keyNames.get(u) ?? [])]))
            for (const [c, i] of hostOf(n))
              if (i === u && !seen.has(keyOf(n, c)))
                throw new Guard(`${why} (${u} is also in ${folderOf(c, n)})`, `cycle-ident-elsewhere`);
          if (userChanges.has(u))
            throw new Guard(`${why} (${u} changes at B)`, `cycle-user-changes`);
        }
        for (const [u, f] of dead) {
          const e = entryByResolutionB(devirt(u));
          if (e === null)
            throw new Guard(`${why} (${u} is not in the lockfile at B)`, `cycle-not-in-lockfile-b`);
          droppedUnreached.add(u);
          userChanges.set(u, {from: e, to: null});
          goneIndex.set(u, goneIndex.size);
          for (const n of [nameOfIdent(u), ...Object.keys(e.dependencies), ...Object.keys(e.peerDependencies ?? {})]) {
            addSeed(n);
            pending.add(n);
          }
          for (const n of keyNames.get(u) ?? []) {
            addSeed(n);
            pending.add(n);
          }
          ruleHit(`cycle-unreached-dropped`, f);
        }
        return true;
      }
    }
    return false;
  };
  while (pending.size > 0 || dropUnreached()) {
    if (++rounds > MAX_ROUNDS)
      throw new Guard(`placement did not settle in ${MAX_ROUNDS} rounds`, `placement-rounds-cap`);
    const batch = [...pending];
    pending.clear();
    for (const name of batch) {
      if (rulesEnabled()) {
        const sk = newSink();
        placementHits.set(name, sk);
        setSink(sk);
      }
      const r = rec(name);
      // Regenerate uses of users whose folders or dependencies changed
      let uses = getUses(name);
      const regenerated: Array<Use> = [];
      const usersInS = new Set<string>();
      // the uses of each user, in order (one pass instead of a filter per user); whether the user's name is
      // affected is the same for all its uses, an alias folder's per use; it joins at its first such use
      const byUser = new Map<string, {list: Array<Use>, nameInS: boolean, added: boolean}>();
      const goneHere: Array<string> = [];
      for (const x of uses) {
        let g = byUser.get(x.u);
        if (!g) {
          g = {list: [], nameInS: S.has(userNameOf(x.u)), added: false};
          byUser.set(x.u, g);
          if (goneIndex.has(x.u))
            goneHere.push(x.u);
        }
        g.list.push(x);
        if (g.added)
          continue;
        // a user's folders are placed under its own name and every alias it is installed as (the folder test
        // after the cheaper name test: most users are not affected)
        if (!g.nameInS) {
          const alias = aliasOfContainer(x.c);
          if (alias === null || !S.has(alias))
            continue;
        }
        if (containersB.get(x.c)?.[2])
          continue;
        usersInS.add(x.u);
        g.added = true;
      }
      for (const ident of templateUsers.get(name) ?? [])
        usersInS.add(ident);
      // unchanged users with no use of the name left, which had one in a folder they left in an earlier round
      const awayHere = awayByName.get(name);
      if (awayHere)
        for (const u of awayHere.keys())
          if (!byUser.has(u) && !userChanges.has(u))
            usersInS.add(u);
      // gone users, in their order: one without uses of the name changes nothing here
      if (goneHere.length > 1)
        goneHere.sort((x, y) => goneIndex.get(x)! - goneIndex.get(y)!);
      for (const ident of goneHere)
        usersInS.add(ident);
      if (usersInS.size > 0) {
        const keep = uses.filter(x => !usersInS.has(x.u));
        for (const u of usersInS) {
          const uname = nameOfIdent(u);
          const change = userChanges.get(u);
          // the folders holding the user, under its own name and every alias the lockfile installs it as
          // (`string-width-cjs@npm:string-width@^4.2.0` puts string-width in node_modules/string-width-cjs)
          const userNames = new Set([uname, ...(keyNames.get(u) ?? [])]);
          let templates: Array<Use>;
          if (change && change.to !== null) {
            templates = depTemplates.get(u)!.filter(d => d.name === name).map(d => mkUse({c: ``, u, i: d.ident, p: 0, r: d.descriptor, pn: d.pn && d.pn.length > 0 ? d.pn : undefined}));
            // a peer use: what it resolves to is decided per folder
            if (peerTemplates.get(u)?.includes(name))
              templates.push({c: ``, u, i: ``, p: 0, peer: 1});
          } else if (change && change.to === null) {
            templates = [];
          } else {
            // an unchanged user: its uses stay wherever one of its folders (under any alias) still
            // holds it; only folders it newly occupies get uses, built from its ordinary ones
            // (no use of the name left: the ones it had where it left, kept where it is back, templates elsewhere)
            const one = byUser.get(u)?.list ?? [...(awayHere?.get(u)?.values() ?? [])];
            if (!byUser.has(u))
              awayHere?.delete(u);
            const stillHeld = (c: string) => {
              const alias = aliasOfContainer(c);
              const info = containersB.get(c);
              if (alias === null || !info || info[2])
                return true;
              return hostOf(alias).get(info[0] ?? ``) === u;
            };
            // a provider of the peer changed (providerChanged): the user's peer uses of the name in every folder
            // that holds it come from the peer decisions of the uses resolving there, as a changed package's do
            // (a user that also depends on the name has no peer edge of it: nothing to rebuild)
            if (peerRefresh.get(u)?.has(name) && !one.some(x => !x.peer && !x.self)) {
              ruleHit(`peer-uses-rebuilt`, name);
              for (const x of one)
                if (!x.peer && stillHeld(x.c))
                  regenerated.push(x);
              for (const [host, hostName] of userHostsOf(u)) {
                const folder = folderOf(host, hostName);
                // (a folder new at B, as the templates below record it)
                const known = containersB.get(folder);
                if (!known || (!known[2] && devirt(known[1][0] ?? ``) !== u)) {
                  containersB.set(folder, [host, [u], 0]);
                  newFolders.add(folder);
                  const hostRec = rec(hostName);
                  if (hostRec)
                    state.mergeContainers(hostRec, containersB);
                }
                const idents = peerIdentsByParent(host, hostName, u, name);
                if (idents === null)
                  throw new Guard(`${u} in ${folder}: cannot tell what its peer ${name} resolves to after its provider changed`, `peer-ident-unknown-provider-changed`);
                for (const i of idents)
                  regenerated.push({c: folder, u, i, p: 0, peer: 1});
              }
              continue;
            }
            const droppedPeers: Array<Use> = [];
            let backAfterGap = false;
            for (const x of one) {
              // a peer use moved here from a folder that went (peer-use-follows-merge) goes once that folder holds
              // the user again: the folders were between moves when it was made, and its instances are back there
              const from = x.peer ? mergedPeerFrom.get(x) : undefined;
              if (from !== undefined && stillHeld(from)) {
                ruleHit(`peer-use-merge-undone`, name);
                continue;
              }
              if (stillHeld(x.c)) {
                regenerated.push(x);
                backAfterGap ||= !byUser.has(u);
              } else {
                if (!x.peer)
                  awayUses.set(awayKey(name, x.u, x.c, x.i), x);
                else
                  droppedPeers.push(x);
                putAway(name, x);
              }
            }
            if (backAfterGap)
              ruleHit(`use-back-after-gap`, name);
            const have = new Set(one.filter(x => stillHeld(x.c)).map(x => x.c));
            // A folder where tree A gave the user no use of the name, and which still holds it, stays without
            // one: a peer the user takes in one folder is not provided in another (debug@3's optional
            // supports-color comes only from parents that depend on it, nodemon@2's). A folder whose A uses
            // were dropped in an earlier round (the user moved away and back) gets them again from templates.
            const foldersA = new Set<string>();
            const usedA = usedAtA(name);
            for (const n of userNames) {
              const hosts = hostOf(n);
              for (const [f, host] of foldersOfIdentA(n, u)) {
                foldersA.add(f);
                if (hosts.get(host) === u && !usedA.has(`${u}\u0000${f}`))
                  have.add(f);
              }
            }
            // A folder that goes, whose instances now land in another folder of the user that stays (hoist.ts
            // merges them there): their peer goes along, as hoist.ts counts peer dependents from the dependency
            // graph and the bake records a peer use per distinct ident across a folder's instances (0723-00+c2:
            // @storybook/addon-webpack5-compiler-swc's swc-loader, which peers on @swc/core 1.11.22, merges into
            // node_modules/swc-loader once the root holds 1.11.22)
            for (const x of droppedPeers) {
              const alias = aliasOfContainer(x.c);
              const hostA = containersB.get(x.c)?.[0];
              if (alias === null || hostA === undefined || hostA === null)
                continue;
              const hA = hostsAOf(alias);
              const hB = hostOf(alias);
              for (const y of usesAtB(alias).byI(u)) {
                if (y.peer)
                  continue;
                const chain = chainOf(y.c);
                if (chain.find(c => hA.has(c)) !== hostA)
                  continue;
                const at = chain.find(c => hB.has(c));
                if (at === undefined || hB.get(at) !== u)
                  continue;
                const folder = folderOf(at, alias);
                if (folder === x.c || !have.has(folder) || regenerated.some(z => z.peer && z.u === u && z.c === folder && z.i === x.i))
                  continue;
                ruleHit(`peer-use-follows-merge`, name);
                // tree A's record of the folder, from the state; a folder no use sat in has none (its locators
                // are not known, as for a new one)
                if (!containersB.has(folder)) {
                  const info = state.containerAt(folder);
                  if (info) {
                    containersB.set(folder, info);
                  } else {
                    ruleHit(`peer-use-follows-merge-unrecorded`, name);
                    containersB.set(folder, [at, [u], 0]);
                    newFolders.add(folder);
                    const aliasRec = rec(alias);
                    if (aliasRec)
                      state.mergeContainers(aliasRec, containersB);
                  }
                }
                const moved = {...x, c: folder};
                mergedPeerFrom.set(moved, mergedPeerFrom.get(x) ?? x.c);
                regenerated.push(moved);
              }
            }
            // A folder that goes while every folder holding the user at B is one it keeps: its instances merge into
            // one of those (hoist.ts adds the node's references to the one of the same ident there and drops it),
            // but what the root's pass had hoisted out of the node stays where it went. That is the kept folder's own
            // when the user's dependency on the name resolves its peers alike there; where it does not (another
            // virtual instance), where the merged-away instance's dependency sat decides it, once placement settles
            // (mergedAway below)
            if (have.size > 0) {
              const goneRegular = one.filter(x => !x.peer && !x.self && !stillHeld(x.c));
              if (goneRegular.length > 0 && userHostsOf(u).every(([host, hostName]) => have.has(folderOf(host, hostName)))) {
                const peerIdents = (x: Use) => JSON.stringify(Object.entries(x.pr ?? {}).map(([pn, spec]) => [pn, spec.split(`|`)[2] ?? spec]).sort());
                for (const x of goneRegular) {
                  const want = peerIdents(x);
                  if (!regenerated.some(z => !z.peer && z.u === u && z.i === x.i && have.has(z.c) && peerIdents(z) === want)) {
                    const subcase = have.has(x.c)
                      ? `merged-folder-kept`
                      : regenerated.some(z => !z.peer && z.u === u && z.i === x.i && have.has(z.c))
                        ? `merged-other-peers`
                        : `merged-no-use-kept`;
                    mergedAway.push(mergedAwayUse(name, x, subcase));
                  }
                }
              }
            }
            const seen = new Set<string>();
            templates = [];
            let peerTpl: Use | null = null;
            for (const x of one) {
              if (x.self)
                continue;
              if (x.peer) {
                peerTpl ??= x;
                continue;
              }
              const k = `${x.i}\u0000${x.peer ?? 0}`;
              if (!seen.has(k)) {
                seen.add(k);
                templates.push({...x});
              }
            }
            if (peerTpl !== null) {
              // A new folder takes the peer only when tree A gives one answer for the user: every folder
              // of it took the same ident, or the uses that now resolve to the new folder agree on it
              const tpl = peerTpl;
              const peerAt = new Map<string, string>();
              for (const x of one)
                if (x.peer && foldersA.has(x.c))
                  peerAt.set(x.c, peerAt.has(x.c) && peerAt.get(x.c) !== x.i ? `\u0000` : x.i);
              const answers = new Set<string>();
              for (const f of foldersA)
                answers.add(peerAt.get(f) ?? `-`);
              const unanimous = answers.size === 1 ? [...answers][0] : null;
              templates.push({...tpl});
              // per alias: host -> what the uses resolving to the user's folder there say (null: unknown)
              const byHost = new Map<string, Map<string, Set<string> | null>>();
              (templates as any).peerFor = (host: string, hostName: string): string | Array<string> => {
                let m = byHost.get(hostName);
                if (!m) {
                  m = new Map();
                  const hosts = hostOf(hostName);
                  for (const y of usesAtB(hostName).byI(u)) {
                    if (y.peer)
                      continue;
                    let at: string | null = null;
                    for (const c of chainOf(y.c)) {
                      if (hosts.has(c)) {
                        at = c;
                        break;
                      }
                    }
                    if (at === null)
                      continue;
                    // `n|j|ident`: the user lists the peer, so the target takes what the user resolves (`-`:
                    // none). `t|j|ident`: the user passes the peer on, and the target takes what resolves from
                    // chain[j], the first folder up that does not pass it on (`-`: chain[j] holds none itself, so
                    // the first folder above it that holds the name; none: not known)
                    const spec = y.pr?.[name];
                    const known = m.has(at) ? m.get(at)! : new Set<string>();
                    const ident = identOfSpec(y, spec, name);
                    if (ident !== undefined && spec!.startsWith(`t|`))
                      ruleHit(`peer-new-folder-passed-on`, name);
                    if (known === null || ident === undefined) {
                      m.set(at, null);
                      continue;
                    }
                    known.add(ident);
                    m.set(at, known);
                  }
                  byHost.set(hostName, m);
                }
                const wants = m.get(host);
                if (wants && wants.size === 1)
                  return [...wants][0];
                // the instances of uses that give the user no peer merge into the folder with the one that does,
                // and the bake records a peer use per ident it has: that one's
                if (wants && wants.size === 2 && wants.has(`-`)) {
                  ruleHit(`peer-new-folder-union`, name);
                  return [...wants].find(i => i !== `-`)!;
                }
                if (unanimous !== null && unanimous !== `\u0000`)
                  return unanimous;
                // which instance lands in the new folder is not known: every answer tree A has for the user is
                // tried when the name is placed, and the placement must not depend on it
                if (answers.has(`\u0000`))
                  throw new Guard(`${u} takes two idents of peer ${name} in one folder`, `two-peer-idents`);
                return [...answers].sort();
              };
            }
            (templates as any).skip = have;
          }
          if (templates.length === 0)
            continue;
          const skip: Set<string> | undefined = (templates as any).skip;
          const peerFor: ((host: string, hostName: string) => string | Array<string>) | undefined = (templates as any).peerFor;
          const userHosts = userHostsOf(u);
          for (const [host, hostName] of userHosts) {
            const folder = folderOf(host, hostName);
            if (skip?.has(folder))
              continue;
            const known = containersB.get(folder);
            if (!known || (!known[2] && devirt(known[1][0] ?? ``) !== u)) {
              containersB.set(folder, [host, [u], 0]);
              newFolders.add(folder);
              const hostRec = rec(hostName);
              if (hostRec)
                state.mergeContainers(hostRec, containersB);
            }
            const peerIdent = peerFor ? peerFor(host, hostName) : null;
            for (const tpl of templates) {
              if (tpl.peer && tpl.i === ``) {
                for (const i of peerIdentsAt(host, hostName, u, name, folder))
                  regenerated.push({c: folder, u, i, p: 0, peer: 1});
                continue;
              }
              let alts: Array<string> | undefined;
              if (peerFor && tpl.peer) {
                if (Array.isArray(peerIdent)) {
                  alts = peerIdent;
                  tpl.i = peerIdent.find(x => x !== `-`)!;
                } else {
                  if (peerIdent === null || peerIdent === `-`)
                    continue;
                  tpl.i = peerIdent;
                }
                ruleHit(`peer-new-folder-from-tree-a`, name);
              }
              const use: Use = mkUse({...tpl, c: folder});
              use.alts = alts;
              // tree A's hoisting history belongs to the old folder
              use.dm = undefined;
              use.mmb = undefined;
              use.rm = undefined;
              use.ph = undefined;
              if (use.pn && use.pn.length > 0)
                use.pr = peerSpecFor(folder, u, use.pn, name);
              // the user is back in a folder it left in an earlier round: the use it had there, with tree A's
              // history, when nothing it was decided from differs
              const back = use.peer ? undefined : awayUses.get(awayKey(name, u, folder, use.i));
              if (back && back.r === use.r && back.p === use.p && JSON.stringify(back.pn ?? []) === JSON.stringify(use.pn ?? []) && JSON.stringify(back.pr ?? {}) === JSON.stringify(use.pr ?? {})) {
                use.dm = back.dm;
                use.mmb = back.mmb;
                use.rm = back.rm;
                use.ph = back.ph;
                if (back.mmb || back.dm || back.ph !== undefined)
                  ruleHit(`use-back-in-folder`, name);
              }
              regenerated.push(use);
            }
          }
        }
        // a changed package's peer uses come from the peer decisions of the uses resolving to it: when those
        // change here, its peer names are placed again (their peer uses are built from these)
        // (and an unchanged package's whose peer uses follow a changed provider)
        if (peerTemplates.size > 0 || peerRefresh.size > 0) {
          // (each list grouped by ident once)
          const byIdent = (l: Array<Use>) => {
            const m = new Map<string, Array<Use>>();
            for (const x of l) {
              if (x.peer)
                continue;
              const g = m.get(x.i);
              if (g)
                g.push(x);
              else
                m.set(x.i, [x]);
            }
            return m;
          };
          const sig = (m: Map<string, Array<Use>>, i: string) => JSON.stringify((m.get(i) ?? []).map(x => [x.c, x.pn ?? [], x.pr ?? {}]).sort((m, n) => (m[0] as string) < (n[0] as string) ? -1 : 1));
          const after = [...keep, ...regenerated];
          const before = byIdent(uses);
          const afterBy = byIdent(after);
          for (const i of new Set(after.filter(x => !x.peer && (peerTemplates.has(x.i) || peerRefresh.has(x.i))).map(x => x.i))) {
            if (sig(before, i) === sig(afterBy, i))
              continue;
            for (const pn of [...(peerTemplates.get(i) ?? []), ...(peerRefresh.get(i) ?? [])])
              if (pn !== name)
                pending.add(pn);
          }
        }
        uses = [...keep, ...regenerated];
        usesB.set(name, uses);
      }
      // a peer decision that read whether a user in a folder has a peer use of this name (unprovidedPeer)
      // is made again when that changed here, and the deciding name is placed again
      const watched = peerUseWatch.get(name);
      if (watched) {
        for (const w of watched.values()) {
          if (hasPeerUse(name, w.c, w.u) === w.had)
            continue;
          w.had = !w.had;
          for (const n of [...w.names]) {
            if (n === name)
              continue;
            let again = false;
            for (const x of getUses(n)) {
              if (x.peer || !x.pn?.includes(name) || !chainOf(x.c).includes(w.c))
                continue;
              const prA = x.pr?.[name];
              x.pr = peerSpecFor(x.c, x.u, x.pn, n);
              if (x.pr[name] === prA)
                continue;
              if (x.ph !== undefined) {
                stopIfPassedPastOther(x, n, name, [prA, x.pr?.[name]]);
                x.ph = undefined;
              }
              again = true;
            }
            if (again) {
              ruleHit(`focus-peer-use-back`, n);
              addSeed(n);
              pending.add(n);
            }
          }
        }
      }
      // self-references of the name's idents in alias folders
      if (syncSelf(name)) {
        ruleHit(`alias-self-sync`, name);
        uses = getUses(name);
      }

      // hoist priority: 1 when a workspace uses the ident
      // (one container lookup per use for this and the placer's chains)
      const infos = uses.map(x => chainInfoOf(x.c));
      // (uses grouped by ident: one lookup per use)
      const prio = new Map<string, {p: number, set: Array<Use>}>();
      for (let k = 0; k < uses.length; k++) {
        const x = uses[k];
        let g = prio.get(x.i);
        if (!g) {
          g = {p: 0, set: []};
          prio.set(x.i, g);
        }
        const v = isExternalSoft(x.i) ? 2 : infos[k].ws ? 1 : 0;
        if (v > g.p)
          g.p = v;
        // a peer use takes its target's priority too: buildPreferenceMap sets the entry's priority from the node
        // on peer edges as well, and a peer use moved to another ident keeps tree A's (townsquare
        // 0925-0340-rs-10bac6: the `*` users of @types/node move from 24.12.4 to 26.6.2, a peer use among them
        // kept 24.12.4's workspace priority 1, so 26.6.2 outranked it at the root; Yarn's 26.6.2 has 0)
        if (!(x.pn && x.pn.length > 0) && (!x.peer || x.i !== ``))
          g.set.push(x);
      }
      for (const g of prio.values()) {
        for (const x of g.set) {
          if (x.peer && x.p !== g.p)
            ruleHit(`peer-use-priority-at-b`, name);
          x.p = g.p;
        }
      }

      // A target with peers has its virtual instance's priority: 1 when the instance is shared with a
      // workspace's. Yarn deduplicates virtual instances with the same resolved dependencies, so an instance is
      // shared only with a workspace use of the ident whose peers resolve to the same idents: none at B gives 0;
      // one at B, while every peer target is a package without peers (one locator per ident), gives 1; tree A's
      // value stands while its sharing is unchanged. Else the priority is not known (`pu`)
      {
        const isWsB = (c: string) => !!containersB.get(c)?.[2];
        const isWsA = (c: string) => !!r?.containers?.[c]?.[2] || isWsB(c);
        const virtualUse = (x: Use) => !x.peer && !!x.pn && x.pn.length > 0;
        const peerSig = (x: Use) => {
          if (!x.pr)
            return ``;
          let sig = peerSigs.get(x.pr);
          if (sig === undefined) {
            sig = Object.entries(x.pr).map(([pname, v]) => `${pname}=${v.split(`|`)[2] ?? v}`).sort().join(`,`);
            peerSigs.set(x.pr, sig);
          }
          return sig;
        };
        const wsSigs = (list: Array<Use>, isWs: (c: string) => boolean) => {
          const m = new Map<string, Set<string>>();
          for (const x of list) {
            if (!virtualUse(x) || !isWs(x.c))
              continue;
            let l = m.get(x.i);
            if (!l) {
              l = new Set();
              m.set(x.i, l);
            }
            l.add(peerSig(x));
          }
          return m;
        };
        const prJson = (pr: Record<string, string> | undefined) => {
          if (!pr)
            return `{}`;
          let j = peerJsons.get(pr);
          if (j === undefined) {
            j = JSON.stringify(pr);
            peerJsons.set(pr, j);
          }
          return j;
        };
        const keyOf = (x: Use) => `${x.c}\u0000${x.u}\u0000${x.i}\u0000${prJson(x.pr)}`;
        const wsB = wsSigs(uses, isWsB);
        const setKey = (l: Set<string> | undefined) => [...(l ?? [])].sort().join(`\n`);
        // what tree A's record says (fixed for the name: read once however often it is placed)
        let fromBake = virtualFromBake.get(name);
        if (!fromBake) {
          const wsA = wsSigs((r?.uses ?? []) as Array<Use>, isWsA);
          const bakeP = new Map<string, number>();
          for (const x of (r?.uses ?? []) as Array<Use>)
            if (virtualUse(x) && !isWsA(x.c))
              bakeP.set(keyOf(x), x.p);
          fromBake = {wsA, bakeP};
          virtualFromBake.set(name, fromBake);
        }
        const {wsA, bakeP} = fromBake;
        // every peer resolves to nothing or to a package without peers: the same idents are the same locators
        const plainPeers = (x: Use) => Object.entries(x.pr ?? {}).every(([pname, v]) => {
          const h = v.split(`|`)[2] ?? `-`;
          return h === `-` || peersOfIdent(pname, h, entryByResolutionB(h)).length === 0;
        });
        // the instance model (instances.ts) where the bake found it right for the name: decides what the peer
        // idents cannot (a peer with peers of its own: two instances of the same idents)
        let deep: Map<InstanceUse, 0 | 1 | null> | null = null;
        const deepOf = (x: Use) => {
          if (deep === null) {
            const pc = state.get<WalkRecord>(`\u0000walk`)?.prioCheck;
            if (!pc || pc.wrongNames.includes(name)) {
              deep = new Map();
            } else {
              const atMemo = new Map<string, Map<string, Array<Use>>>();
              const inMemo = new Map<string, Map<string, Array<Use>>>();
              const resolveAt = (folder: string, n: string): [string, string] | null => {
                const h = hostOf(n);
                for (const c of chainOf(folder)) {
                  const i = h.get(c);
                  if (i !== undefined)
                    return [c, i];
                }
                return null;
              };
              const d: InstanceData = {
                resolve: resolveAt,
                usesIn: (n, c) => {
                  let m = inMemo.get(n);
                  if (!m) {
                    m = new Map();
                    for (const y of usesB.get(n) ?? (rec(n)?.uses as Array<Use> | undefined) ?? [])
                      if (!y.peer)
                        (m.get(y.c) ?? m.set(y.c, []).get(y.c)!).push(y);
                    inMemo.set(n, m);
                  }
                  return m.get(c) ?? [];
                },
                usesAt: (n, c) => {
                  let m = atMemo.get(n);
                  if (!m) {
                    m = new Map();
                    for (const y of usesB.get(n) ?? (rec(n)?.uses as Array<Use> | undefined) ?? []) {
                      const r = y.peer ? null : resolveAt(y.c, n);
                      if (r !== null)
                        (m.get(r[0]) ?? m.set(r[0], []).get(r[0])!).push(y);
                    }
                    atMemo.set(n, m);
                  }
                  return m.get(c) ?? [];
                },
                chainOf,
                hasPeers: (n, i) => peersOfIdent(n, i, entryByResolutionB(i)).length > 0,
              };
              deep = virtualPriorities(d, uses, isWsB, new Map());
            }
          }
          return deep.get(x) ?? null;
        };
        for (const x of uses) {
          if (!virtualUse(x) || isWsB(x.c))
            continue;
          delete x.pu;
          const p0 = x.p;
          const sig = peerSig(x);
          const bp = bakeP.get(keyOf(x));
          const inA = wsA.get(x.i)?.has(sig) ?? false;
          const inB = wsB.get(x.i)?.has(sig) ?? false;
          if (bp !== undefined && (bp === 1) !== inA) {
            // the peer resolutions do not explain tree A's value: it stands only while nothing changed
            if (setKey(wsA.get(x.i)) === setKey(wsB.get(x.i)))
              x.p = bp;
            else
              x.pu = 1;
          } else if (!inB) {
            x.p = 0;
          } else if (bp === 1 || plainPeers(x)) {
            // (an ident new at B takes its peer names from the lockfile with Yarn's implicit `@types` peers, W19)
            x.p = 1;
          } else {
            x.pu = 1;
          }
          if (x.pu) {
            const dp = deepOf(x);
            if (dp !== null) {
              delete x.pu;
              x.p = dp;
              ruleHit(`virtual-prio-instance`, name);
            }
          }
          if (x.pu) {
            counts.virtualPrioUnknown = (counts.virtualPrioUnknown ?? 0) + 1;
            ruleHit(`virtual-prio-unknown`, name);
          } else if (x.p !== p0) {
            counts.virtualPrioSet = (counts.virtualPrioSet ?? 0) + 1;
            ruleHit(`virtual-prio-set`, name);
          }
        }
      }

      // Yarn's last round refused some moves (`mmb`) for reasons rooted in how the user's folder came about.
      // When that folder gains or loses users of its package below its host (a new jest-runner under jira
      // also bringing jest-watcher there), the history differs at B and the refusals may not hold
      const usersBelowChange = (x: Use): string | undefined => {
        const alias = aliasOfContainer(x.c);
        if (alias === null || !S.has(alias))
          return undefined;
        const host = containersB.get(x.c)?.[0];
        if (host === undefined || host === null)
          return undefined;
        const below = (c: string) => host === `` || c === host || c.startsWith(`${host}/`);
        const usersOf = (l: ReadonlyArray<Use>) => l.filter(y => !y.peer && below(y.c)).map(y => `${y.c}\u0000${y.u}`).sort().join(`\n`);
        // (tree A's side never changes)
        const k = `${alias}\u0000${host}\u0000${x.u}`;
        let before = usersBelowA.get(k);
        if (before === undefined)
          usersBelowA.set(k, before = usersOf(usesA(alias).byI(x.u)));
        const after = usersOf(usesAtB(alias).byI(x.u));
        return before === after ? undefined : `the users of ${x.u} below ${host || '<root>'} change at B (its folder's hoisting history is not tree A's)`;
      };
      const historyChanged = (x: Use): string | undefined => !x.mmb || x.mmb.length === 0 ? undefined : usersBelowChange(x);
      // only a use the name's own folders above could serve, from a folder new at B
      const mmsOf = uses.map((x, k) => {
        const mms = !x.peer && !x.self && !infos[k].ws && infos[k].chain.length > 2 && folderIsNew(x.c) && [...hostOf(name).values()].includes(x.i)
          ? derivedShadows(name, uses, x)
          : null;
        if (mms && traceNames.has(name))
          process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: derived shadow refusals at ${mms.map(c => c || '<root>').join(', ')}\n`);
        return mms;
      });
      // Yarn's first round hoists to the root along every parent path of a package (hoist.ts clones a node per
      // parent, decoupleGraphNode), before the host's own pass: a dependency moves to the root from any path on
      // which no package between holds another ident of the name (the shadow check; round 1 has no mismatch
      // check). The host's pass then finds the name used (usedDependencies, "filled by") and takes no other
      // ident of it. A new folder below the host (jira/node_modules/jest-runner once the root takes jest-runner
      // 29.7.0) can open such a path to a package tree A's last round held back (jest-watcher's ansi-escapes
      // 4.3.2). Whether one exists: walk up from the user through users of each package inside the host, each
      // not held at the root (else its path runs from the root) and without another ident of the name.
      // `needNew`: only paths through a folder tree A did not have. `anyRoot`: whatever the root holds now (the
      // question is whether the root could take x.i in round 1). null: not decidable here.
      const roundOneRoute = (x: Use, atB: boolean, needNew: boolean, anyRoot = false): boolean | null => {
        const host = containersB.get(x.c)?.[0];
        if (host === undefined || host === null || host === `` || containersB.get(host)?.[0] !== ``)
          return null;
        if (x.peer || x.self || (x.pn && x.pn.length > 0))
          return null;
        // at B the answer reads other names' uses and root folders, which may still change while placement
        // settles: `name` is placed again when one of them moves (dmWatchers)
        const watch = (n: string) => {
          if (!atB || n === name)
            return;
          let w = dmWatchers.get(n);
          if (!w) {
            w = new Set();
            dmWatchers.set(n, w);
          }
          w.add(name);
        };
        const rootHolder = (n: string) => {
          watch(n);
          return (atB ? hostOf(n) : hostsAOf(n)).get(``);
        };
        if (!anyRoot && rootHolder(name) !== x.i)
          return null;
        const usesOf = (n: string): Array<Use> => {
          watch(n);
          return atB ? getUses(n) : (rec(n)?.uses as Array<Use> | undefined ?? []);
        };
        const below = (c: string) => c.startsWith(`${host}/`);
        const keptBelowRoot = (y: Use) => {
          const n = nameOfIdent(y.u);
          const c = containersB.get(y.c)?.[0];
          watch(n);
          if (c === undefined || c === null || c === `` || (atB ? hostOf(n) : hostsAOf(n)).get(c) !== y.u)
            return false;
          ruleHit(`round-one-path-peer-copy`, name);
          return true;
        };
        const nameUses = usesOf(name);
        // at B a peer counts as another ident (no path); in tree A it does not (a path): both lean to keeping
        // the recorded refusal
        const shadows = (ident: string, c?: string) => nameUses.some(z => z.u === ident && (c === undefined || z.c === c) && !z.self && z.i !== x.i && (atB || !z.peer));
        const seen = new Set<string>();
        let frontier: Array<[string, boolean]> = [[x.u, false]];
        let steps = 0;
        // development only: why every path is shut (NM_DELTA_TRACE)
        const tr: Array<string> | undefined = traceNames.has(name) ? [] : undefined;
        while (frontier.length > 0) {
          const next: Array<[string, boolean]> = [];
          for (const [v, sawNew] of frontier) {
            for (const y of usesOf(nameOfIdent(v))) {
              if (y.peer || y.i !== v)
                continue;
              if (++steps > 20000)
                return null;
              if (y.c === host) {
                if (!shadows(y.u, host) && (sawNew || !needNew))
                  return true;
                tr?.push(`${y.u} at host ${host}: ${shadows(y.u, host) ? `shadowed` : `not new`}`);
                continue;
              }
              if (!below(y.c)) {
                tr?.push(`${y.u} at ${y.c}: outside ${host}`);
                continue;
              }
              const isNew = atB && hostsAOf(aliasOfContainer(y.c) ?? ``).get(containersB.get(y.c)?.[0] ?? `\u0000`) !== y.u;
              const key = `${y.u}\u0000${sawNew || isNew}`;
              if (seen.has(key))
                continue;
              seen.add(key);
              // a copy that stays in its folder although the root holds its ident (another peer instance) is a path
              if (!y.u.includes(`@workspace:`) && rootHolder(nameOfIdent(y.u)) === y.u && !keptBelowRoot(y)) {
                tr?.push(`${y.u} at ${y.c}: the root holds it`);
                continue;
              }
              if (shadows(y.u)) {
                tr?.push(`${y.u} at ${y.c}: shadowed`);
                continue;
              }
              next.push([y.u, sawNew || isNew]);
            }
          }
          frontier = next;
        }
        if (tr)
          process.stderr.write(`[nm-delta trace ${name}] round-one paths of ${x.u} at ${x.c} (${atB ? `B` : `A`}): ${tr.join(`; `) || `no users`}\n`);
        return false;
      };
      // A use retargeted to another ident (an unchanged user's descriptor now resolving to a bumped package) drops
      // tree A's refusals of its old ident (`mmb`). One that hoist.ts's "previously hoisted dependency mismatch"
      // check (getNodeHoistInfo) explains outlives the bump: a dependency the old package gave up (tree A resolves
      // it outside the package's folder, between the folder and the refused one) that the new package still needs
      // with the same ident, still gives up at B, and that the refused folder still resolves to another ident
      // (@whatwg-node/fetch 0.10.8 -> 0.10.13 at post-office and store: its urlpattern-polyfill 10.1.0 sits in the
      // workspace, the root holds 5.0.9). Read at B, so `name` is placed again when such a dependency moves
      // (dmWatchers)
      const carriedOf = (x: Use): Array<string> | undefined => {
        const rm = x.rm;
        if (!rm || x.peer || x.self)
          return undefined;
        const chain = chainOf(x.c);
        const hostsName = hostsAOf(name);
        const h = chain.findIndex(c => hostsName.has(c));
        if (h < 0 || hostsName.get(chain[h]) !== rm.i)
          return undefined;
        const targetFolder = folderOf(chain[h], name);
        const entry = entryByResolutionB(x.i);
        if (!entry)
          return undefined;
        const resolveAt = (hosts: Map<string, string>, from: number) => {
          for (let j = from; j < chain.length; j++) {
            const v = hosts.get(chain[j]);
            if (v !== undefined)
              return v;
          }
          return null;
        };
        const needAtB = (d: string): string | null => {
          const y = usesAtB(d).byU(x.i).find(z => !z.peer);
          if (y)
            return y.i;
          return lookupB(descriptorFor(null, d, entry.dependencies[d], x.i))?.resolution ?? null;
        };
        const out: Array<string> = [];
        for (const T of rm.mmb) {
          const t = chain.indexOf(T);
          if (t <= h)
            continue;
          for (const d of Object.keys(entry.dependencies)) {
            if (d === name)
              continue;
            // tree A: the old package's own use of d, from its folder
            const needA = usesA(d).atCU(targetFolder, rm.i).find(z => !z.peer)?.i;
            if (needA === undefined)
              continue;
            const atA = hostsAOf(d);
            if (atA.get(targetFolder) !== undefined || resolveAt(atA, h) !== needA || resolveAt(atA, t) === needA)
              continue;
            if (needAtB(d) !== needA)
              continue;
            let w = dmWatchers.get(d);
            if (!w) {
              w = new Set();
              dmWatchers.set(d, w);
            }
            w.add(name);
            const atB = hostOf(d);
            if (atB.get(targetFolder) !== undefined || resolveAt(atB, h) !== needA || resolveAt(atB, t) === needA)
              continue;
            out.push(T);
            break;
          }
        }
        if (out.length > 0) {
          counts.mismatchCarried = (counts.mismatchCarried ?? 0) + 1;
          if (traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: ${rm.i} -> ${x.i} keeps tree A's dependency-mismatch refusals at ${out.map(c => c || '<root>').join(', ')}\n`);
        }
        return out.length > 0 ? out : undefined;
      };
      // A version bump that renames an ident everywhere (no use keeps the old ident at B, tree A holds none of the
      // new one, same dependencies and peers) gives Yarn's hoister a graph of the same shape. A refusal at a folder
      // that held the use's own old ident was about the path there (a shadow on the way), not that folder's
      // package: the renamed use keeps it as an unchanged use keeps its refusals, and the placer's shadow and
      // history checks read it as before (terser 4's acorn 8.18 -> 8.19 below platform, where webpack 4's acorn
      // 6.4.2 sits at platform/node_modules)
      const renameKept = (x: Use): Array<string> | undefined => {
        const rm = x.rm;
        if (!rm || x.mmb || x.peer || x.self)
          return undefined;
        const hostsName = hostsAOf(name);
        const chain = chainOf(x.c);
        const h = chain.findIndex(c => hostsName.has(c));
        if (h < 0 || hostsName.get(chain[h]) !== rm.i)
          return undefined;
        if (usesAtB(name).byI(rm.i).length > 0)
          return undefined;
        if ([...hostsName.values()].includes(x.i) || usesA(name).byI(x.i).length > 0)
          return undefined;
        const entry = entryByResolutionB(x.i);
        let old: LockEntry | null = null;
        for (const e of changedEntriesA.values())
          if (e.resolution === rm.i)
            old = e;
        if (!entry || !old)
          return undefined;
        const sig = (e: LockEntry) => JSON.stringify([Object.entries(e.dependencies).sort(), Object.entries(e.peerDependencies).sort(), [...e.peerMeta].sort()]);
        if (sig(old) !== sig(entry))
          return undefined;
        const kept = rm.mmb.filter(T => chain.indexOf(T) > h && hostsName.get(T) === rm.i);
        if (kept.length === 0)
          return undefined;
        ruleHit(`rename-keeps-refusal`, name);
        if (traceNames.has(name))
          process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: ${rm.i} -> ${x.i} renames the ident everywhere and keeps tree A's refusals at ${kept.map(c => c || '<root>').join(', ')}\n`);
        return kept;
      };
      // A copy of `ident` that a folder F took in its own pass (below a derived shadow refusal at T): hoist.ts tries it
      // at T again in every later round (getNodeHoistInfo), and once T holds the same ident and no folder between holds
      // another (the placer checks that), only the previously hoisted dependency mismatch check can keep it at F. Each
      // dependency the copy hoisted out of itself (it resolves the ident it needs from above the copy's folder) must
      // be what T offers: the root's own folder of it at the root; below, T's own, else the first folder above T
      // (getUsedDependencies) unless F holds the dependency itself, which hides the copy's from that map (then only
      // T's own counts). On the other names' folders as placed, so the name is placed again when one moves
      // (dmWatchers). false: a dependency it hoisted resolves to another ident from T, the copy stays (and its folder's
      // dependencies with it); true: every one matches, it merges into T's; null: not known (a copy with peers, a
      // dependency with peers that decides it, or an ident not known at B)
      const laterRoundMerge = (ident: string, F: string, T: string, hosts: Map<string, string>): boolean | null => {
        if (/@(workspace|link|portal):/.test(ident))
          return null;
        const entry = entryByResolutionB(ident);
        const chainF = chainOf(F);
        const t = chainF.indexOf(T);
        if (!entry || t <= 0)
          return null;
        // hoist.ts's other checks pass for a merge only into T's folder of the same ident; a copy's peers must resolve
        // from F as from T (its peer check), so no folder from F up to below T may hold one
        let unknown = hosts.get(T) !== ident;
        let mismatch = false;
        for (const pn of Object.keys(entry.peerDependencies)) {
          let w = dmWatchers.get(pn);
          if (!w) {
            w = new Set();
            dmWatchers.set(pn, w);
          }
          w.add(name);
          const hp = hostOf(pn);
          for (let j = 0; j < t; j++) {
            if (hp.has(chainF[j])) {
              unknown = true;
              break;
            }
          }
        }
        const copy = folderOf(F, name);
        const nearest = (hd: Map<string, string>, from: number) => {
          for (let j = from; j < chainF.length; j++) {
            const v = hd.get(chainF[j]);
            if (v !== undefined)
              return v;
          }
          return undefined;
        };
        for (const d of Object.keys(entry.dependencies)) {
          if (d === name)
            continue;
          const y = usesAtB(d).byU(ident).find(z => !z.peer);
          const want = y ? y.i : lookupB(descriptorFor(null, d, entry.dependencies[d], ident))?.resolution ?? null;
          if (want === null) {
            unknown = true;
            continue;
          }
          let w = dmWatchers.get(d);
          if (!w) {
            w = new Set();
            dmWatchers.set(d, w);
          }
          w.add(name);
          const hd = hostOf(d);
          // a dependency with peers some folder from the copy up provides may stay in the copy's folder for its
          // peers' sake (not hoisted out); peers none provides do not hold it
          const peeredOf = (ident: string) => {
            const de = entryByResolutionB(ident);
            if (!de)
              return null;
            return Object.keys(de.peerDependencies).some(pn => {
              let w = dmWatchers.get(pn);
              if (!w) {
                w = new Set();
                dmWatchers.set(pn, w);
              }
              w.add(name);
              const hp = hostOf(pn);
              return hp.has(copy) || chainF.some(c => hp.has(c));
            });
          };
          const offerOf = () => T === `` || hd.has(T) ? hd.get(T) : nearest(hd, t + 1);
          // in the copy's own folder, or another ident from above it (Yarn nests it there): not hoisted out
          if (hd.has(copy) || nearest(hd, 0) !== want) {
            // unless no folder of it is placed for the copy yet, F's slot is free and F's other users of it take the
            // same ident: F's pass hoists it out of the copy into F, and T offers another (drun's copy of drk 1.0.1
            // hoists drd 1.0.0, the root holds 2.0.0)
            // (a dependency for another platform is held nowhere: T offers nothing and it moves nothing)
            const offered = offerOf();
            if (!hd.has(copy) && !hd.has(F) && offered !== undefined && offered !== want && peeredOf(want) === false
              && getUses(d).every(z => z.peer || z.i === want || !(z.c === F || z.c.startsWith(`${F}/`)))) {
              mismatch = true;
              ruleHit(`later-round-merge-dependency-into-folder`, name);
            }
            continue;
          }
          const offer = offerOf();
          // F's own folder hides the copy's: T offers the first folder above it only through another user of it
          if (T !== `` && !hd.has(T) && hd.has(F) && offer === want) {
            unknown = true;
            continue;
          }
          if (offer === want)
            continue;
          const peered = peeredOf(want);
          if (peered !== false) {
            unknown = true;
          } else {
            mismatch = true;
            if (Object.keys(entryByResolutionB(want)!.peerDependencies).length > 0)
              ruleHit(`later-round-merge-unprovided-peers`, name);
          }
        }
        const merges = mismatch ? false : unknown ? null : true;
        if (traceNames.has(name))
          process.stderr.write(`[nm-delta trace ${name}] ${ident} at ${F || '<root>'}: a later round ${merges === null ? `may merge` : merges ? `merges` : `does not merge`} it into ${T || '<root>'}\n`);
        return merges;
      };
      const routedToRoot = new Set<string>();
      // each use's refusals as the first-round path rule leaves them (decided once per placement)
      const mmbOf: Array<Array<string> | undefined> = [];
      const unsureOf: Array<string | undefined> = [];
      // uses refused the root whose every first-round path inside their host is shadowed (placer `r1Shut`)
      const r1ShutOf: Array<boolean> = [];
      // uses whose root refusal is `round-one-path-closed`'s alone
      const r1ClosedOf: Array<boolean> = [];
      // uses whose root refusal is `root-other-path-shut`'s (or `root-freed-path-shut`'s)
      const r1OtherOf: Array<boolean> = [];
      const carriedOfK: Array<Array<string> | undefined> = [];
      // the root's ident at A has no users at B: the root slot frees for the other idents
      const rootA = hostsAOf(name).get(``);
      const rootFreed = rootA !== undefined && !uses.some(y => y.i === rootA);
      for (const x of uses) {
        const kept = renameKept(x);
        if (kept)
          x.mmb = kept;
        const carried = carriedOf(x)?.filter(T => !x.mmb?.includes(T));
        carriedOfK.push(carried && carried.length > 0 ? carried : undefined);
        let mmb = x.mmb;
        let mmbUnsure = historyChanged(x);
        let r1Closed = false;
        let r1Other = false;
        // the reverse: tree A's first round took the use to the root along a path inside its host that is shadowed
        // at B, and no unshadowed path is left there: Yarn's first round refuses it the root now
        if ((!mmb || mmb.length === 0) && usersBelowChange(x) !== undefined && roundOneRoute(x, false, false) === true && roundOneRoute(x, true, false) === false) {
          mmb = [``];
          r1Closed = true;
          ruleHit(`round-one-path-closed`, name);
          if (traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: every first-round path inside its host is shadowed at B: refused <root>\n`);
        }
        // tree A's root held another ident, so no root refusal was recorded; once the root may take the use's ident
        // (it frees, or the root pick flips), a use with every first-round path inside its host shadowed still
        // cannot reach it (Yarn tries the next ident; its host's own pass decides); workspace and portal users are left out
        if (rootA !== undefined && rootA !== x.i && !(mmb ?? []).includes(``) && !x.peer && !x.u.includes(`$wsroot$@`) && roundOneRoute(x, true, false, true) === false) {
          mmb = [...(mmb ?? []), ``];
          r1Other = true;
          ruleHit(rootFreed ? `root-freed-path-shut` : `root-other-path-shut`, name);
          if (traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: tree A's root held another ident and every first-round path inside its host is shadowed: refused <root>\n`);
        }
        if (mmbUnsure !== undefined && mmb!.includes(``) && roundOneRoute(x, true, true) === true && roundOneRoute(x, false, false) === false) {
          mmb = mmb!.filter(T => T !== ``);
          if (mmb.length === 0) {
            mmb = undefined;
            mmbUnsure = undefined;
          }
          counts.roundOneRoutes = (counts.roundOneRoutes ?? 0) + 1;
          routedToRoot.add(x.i);
          ruleHit(`round-one-route-to-root`, name);
          if (traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: a new path inside its host takes ${x.i} to <root> in Yarn's first round\n`);
        }
        mmbOf.push(mmb);
        unsureOf.push(mmbUnsure);
        if (mmbUnsure !== undefined)
          ruleHit(`history-changed-unsure`, name);
        // the placer's later-round-shadow rule (roundOneMove) reads tree A's final chain; Yarn's first round at
        // the root walked the user's own parent paths inside its host (csso 4.2.0, hoisted into react-svg-core out of
        // svgo 1.x, which holds css-tree 1.0.0-alpha.37: its css-tree 1.1.3 never reaches the root)
        const shut = !!mmb && mmb.includes(``) && !x.peer && roundOneRoute(x, true, false, true) === false;
        if (shut)
          counts.roundOneShut = (counts.roundOneShut ?? 0) + 1;
        r1ShutOf.push(shut);
        r1ClosedOf.push(r1Closed && mmb!.length === 1 && mmb![0] === ``);
        r1OtherOf.push(r1Other && mmb!.includes(``));
      }
      // peer uses whose ident is not known (alts, `-` for none): each answer is tried, and they must agree
      const altUses = uses.filter(x => x.alts);
      let combos = 1;
      for (const x of altUses)
        combos *= x.alts!.length;
      if (combos > 16)
        throw new Guard(`${name}: ${altUses.length} peer uses whose ident is not known`, `alternatives-cap`);
      const choice = new Map<Use, string>();
      const placerUsesFor = (): Array<PlacerUse> => uses.map((x, k) => [x, k] as [Use, number]).filter(([x]) => choice.get(x) !== `-`).map(([x, k]) => {
        const mms = mmsOf[k];
        return {
          chain: infos[k].chain,
          u: x.u,
          i: choice.get(x) ?? x.i,
          p: x.p,
          peer: !!x.peer,
          pn: x.pn,
          self: !!x.self,
          selfFolder: x.self === 2,
          peers: x.pr,
          dm: x.dm,
          mmb: mms ? [...new Set([...(mmbOf[k] ?? []), ...mms])] : mmbOf[k],
          mms: mms ?? undefined,
          mmsc: mms ? mmsContainer.get(x) : undefined,
          mmbUnsure: unsureOf[k],
          r1Shut: r1ShutOf[k] || undefined,
          r1Closed: r1ClosedOf[k] || undefined,
          r1Other: r1OtherOf[k] || undefined,
          mmd: carriedOfK[k],
          ph: x.ph,
          pu: !!x.pu,
        };
      });
      const ghostUses = ghostUsesOf(name);
      if (ghostUses.length > 0) {
        ghostPlaced.add(name);
        ruleHit(`ghost-uses`, name);
      }
      const withGhosts = (uses: Array<PlacerUse>) => ghostUses.length > 0 ? [...uses, ...ghostUses] : uses;
      // Each refusal of unsure standing either holds or not: when every combination places the name alike,
      // nothing hangs on it (chalk on jestschemas-7a79: jira holds chalk 4.1.2 as its own dependency either way);
      // up to 8 (256 placements: chalk on loc-addondocs has jira's jest-watcher and 7 jest 29 packages in post-office)
      const placeWith = (placerUses: Array<PlacerUse>): PlacerResult => {
        const unsureUses = placerUses.flatMap((u, k) => u.mmbUnsure !== undefined ? [k] : []);
        if (unsureUses.length > 0 && unsureUses.length <= 8) {
          let agreed: PlacerResult | null = null;
          for (let m = 0; m < (1 << unsureUses.length); m++) {
            const variant = placerUses.map((u, k) => {
              const bit = unsureUses.indexOf(k);
              return bit < 0 ? u : {...u, mmbUnsure: undefined, mmb: (m >> bit) & 1 ? u.mms : u.mmb};
            });
            const r = placeName({...placerInputB(name, withGhosts(variant), m === 0 && traceNames.has(name)), laterRoundMerge, roundOneShut: shutFor(name)});
            if (r.unsupported || (agreed !== null && !sameHosts(agreed, r))) {
              agreed = null;
              break;
            }
            agreed ??= r;
          }
          if (agreed !== null) {
            counts.unsureAgreed = (counts.unsureAgreed ?? 0) + 1;
            ruleHit(`unsure-refusals-agree`, name);
            return agreed;
          }
        }
        return placeName({...placerInputB(name, withGhosts(placerUses), traceNames.has(name)), laterRoundMerge, roundOneShut: shutFor(name)});
      };
      // the first-round path ends at the root's folder of the name, which the rule took as it stood
      const placeChecked = (placerUses: Array<PlacerUse>): PlacerResult => {
        let r = placeWith(placerUses);
        // a round-one refusal is not the last round's: when the use's copy lands where nothing between it and the root
        // holds another ident and the root holds its own, Yarn's next round merges it into the root's folder
        if (!r.unsupported && placerUses.some(u => u.r1Closed || u.r1Other)) {
          const merges = (u: PlacerUse) => {
            if (!(u.r1Closed || u.r1Other) || (u.mms ?? []).includes(``) || r.hosts.get(``) !== u.i)
              return false;
            const T = r.resolved.get(u.chain[0]);
            const at = T === undefined ? -1 : u.chain.indexOf(T);
            if (at < 0 || T === ``)
              return false;
            for (let j = at; j < u.chain.length - 1; j++) {
              const h = r.hosts.get(u.chain[j]);
              if (h !== undefined && h !== u.i)
                return false;
            }
            return true;
          };
          if (placerUses.some(merges)) {
            if (placerUses.some(u => u.r1Closed && merges(u)))
              ruleHit(`round-one-closed-copy-merges`, name);
            if (placerUses.some(u => u.r1Other && merges(u)))
              ruleHit(`root-other-shut-copy-merges`, name);
            if (traceNames.has(name))
              process.stderr.write(`[nm-delta trace ${name}] ${placerUses.filter(merges).map(u => `${u.u} at ${u.chain[0]}`).join(`, `)}: the copy has a clear path to <root>, a later round merges it there\n`);
            r = placeWith(placerUses.map(u => merges(u) ? {...u, r1Closed: undefined, r1Other: undefined, mmb: u.mmb!.filter(T => T !== ``)} : u));
          }
        }
        for (const i of routedToRoot)
          if (r.hosts.get(``) !== i && !r.unsupported)
            r = {...r, unsupported: {why: `a new path inside a host takes ${i} to <root> in Yarn's first round, and the root's folder of the name changes`, subcase: `round-one-root-changes`}};
        return r;
      };
      const placerUses = placerUsesFor();
      // a new placement of the name: only the walk orders this one uses are checked once placement settles
      nestedB.forget(name);
      const res = placeChecked(placerUses);
      if (traceNames.has(name)) {
        for (const u of placerUses)
          process.stderr.write(`[nm-delta trace ${name}] use ${u.u} at ${u.chain[0] || `<root>`} -> ${u.i} (p ${u.p}${u.peer ? `, peer` : ``}): chain ${u.chain.slice(0, 4).map(c => c || `<root>`).join(` > `)}${u.chain.length > 4 ? ` ...` : ``}; ph ${u.ph ?? `-`}; peers ${JSON.stringify(u.peers ?? null)}; mmb ${JSON.stringify(u.mmb ?? null)}\n`);
        process.stderr.write(`[nm-delta trace ${name}] hosts ${[...res.hosts].map(([c, i]) => `${c || `<root>`}=${i}`).join(`, `)}${res.unsupported ? `; unsupported ${res.unsupported.why}` : ``}\n`);
      }
      if (altUses.length > 0) {
        const key = (rr: ReturnType<typeof placeName>) => JSON.stringify([[...rr.hosts].sort(), [...rr.selfHosts].sort(), rr.unsupported]);
        const want = key(res);
        for (let n = 0; n < combos; n++) {
          let rest = n;
          for (const x of altUses) {
            choice.set(x, x.alts![rest % x.alts!.length]);
            rest = Math.floor(rest / x.alts!.length);
          }
          if (key(placeChecked(placerUsesFor())) !== want)
            throw new Guard(`${name}: the placement depends on which peer ${altUses.map(x => `${x.u} at ${x.c}`).join(`, `)} takes`, `placement-depends-on-peer`);
        }
        choice.clear();
        ruleHit(`peer-alternatives-agree`, name);
      }
      placements++;
      if (res.shutKept && !res.unsupported) {
        ruleHit(`round-one-copy-shut`, name);
        if (traceNames.has(name))
          process.stderr.write(`[nm-delta trace ${name}] ${res.shutKept.map(c => c || `<root>`).join(`, `)}: a merged-away copy shut it in round 1, and a use below keeps it shut\n`);
      }
      // the copies a later round merges: each dependency they hoisted out stayed above the folders between in round 1
      {
        const shutBy = new Map<string, Map<string, string>>();
        for (const {i, F, T} of res.unsupported ? [] : res.mergedCopies ?? []) {
          const entry = entryByResolutionB(i);
          const chainF = chainOf(F);
          const t = chainF.indexOf(T);
          if (!entry || t <= 0)
            continue;
          for (const d of Object.keys(entry.dependencies)) {
            if (d === name)
              continue;
            const y = usesAtB(d).byU(i).find(z => !z.peer);
            const want = y ? y.i : lookupB(descriptorFor(null, d, entry.dependencies[d], i))?.resolution ?? null;
            if (want === null)
              continue;
            const m = shutBy.get(d) ?? shutBy.set(d, new Map()).get(d)!;
            for (const c of chainF.slice(0, t))
              m.set(c, want);
          }
        }
        const key = (m: Map<string, string> | undefined) => JSON.stringify([...(m ?? [])].sort());
        for (const d of new Set([...shutBy.keys(), ...[...roundOneShutOf].filter(([, by]) => by.has(name)).map(([d]) => d)])) {
          const by = roundOneShutOf.get(d) ?? roundOneShutOf.set(d, new Map()).get(d)!;
          if (key(by.get(name)) === key(shutBy.get(d)))
            continue;
          if (shutBy.has(d))
            by.set(name, shutBy.get(d)!);
          else
            by.delete(name);
          if (S.has(d) && d !== name)
            pending.add(d);
        }
      }
      // A placement that leans on what the placer cannot know (a tie without Yarn's walk order, say) is only
      // final once nothing places the name again: its uses may still change while other names settle (the
      // users of an ident a moved workspace no longer reaches go once their folders do)
      if (res.unsupported)
        unsettled.set(name, res.unsupported);
      else
        unsettled.delete(name);
      if (replacing.delete(name) && !res.unsupported)
        ruleHit(`unsettled-placed-again`, name);
      passesB.set(name, res.passes);
      {
        const was = resolvedB.get(name);
        if (resolvedKeyChanged(was, res.resolved))
          for (const watcher of resolvedWatchers.get(name) ?? [])
            if (watcher !== name && S.has(watcher))
              pending.add(watcher);
        resolvedB.set(name, res.resolved);
      }
      if (res.passSkips > 0)
        counts.passSkips = (counts.passSkips ?? 0) + res.passSkips;
      // below a history region, tree A's folders stand (checked once placement settles)
      if (r?.hist) {
        for (const X of r.hist) {
          for (const c of [...res.hosts.keys()])
            if (inSubtree(c, X))
              res.hosts.delete(c);
          for (const f of r.folders)
            if (inSubtree(hostOfFolder(f.f), X))
              res.hosts.set(hostOfFolder(f.f), f.i);
        }
        histPlaced.add(name);
        ruleHit(`history-region-kept`, name);
      }

      const before = placed.get(name) ?? hostOf(name);
      // Tree A's record of how far a use's target passed Yarn's peer check (`ph`) stands when `name`, one of its
      // peers, moves only where the check does not see it: hoist.ts compares the node the first package up that
      // does not pass the peer on resolves (the user itself for a peer it lists) with the node each hoisting root
      // up to `ph` resolves. When every one of those folders resolves `name` from the same folder at A and at B,
      // and that is one folder (or no ident there changed), each comparison comes out as at A (root's
      // @typescript-eslint/parser 8.67.0 -> 8.69.0 for eslint-module-utils under studio's eslint-plugin-import,
      // whose parser comes from the root on both sides)
      // A user that lists the peer itself (an `n` decision) is its target's first ancestor that does not pass the
      // peer on, and getNodeHoistInfo checks the peer there only: against the user's own node of it (DEPENDS while
      // it is still a child, through when it has gone up). Folders of the peer between the user and the one its node
      // lands in are never looked at, so when that node rises as at A (the same use, same record, landing in the
      // same folder at or above the target's record), tree A's record of the target stands (eslint-config-airbnb-base
      // under confluence-frontend-server, g1105-08: confluence's own eslint-plugin-import goes, the server's stays
      // at the root)
      const ownPeerSame = (x: Use, specA: string | undefined, specB: string | undefined, hostsB: Map<string, string>): boolean => {
        if (specA === undefined || specA !== specB)
          return false;
        const [kind, js, h] = specA.split(`|`);
        const j = Number(js);
        if (kind !== `n` || j < 0 || h === `-`)
          return false;
        const chain = chainOf(x.c);
        const top = chain.indexOf(x.ph!);
        if (top < 0 || j < top || hostsB.get(chain[j]) !== h || hostsAOf(name).get(chain[j]) !== h)
          return false;
        const own = usesAtB(name).atCU(x.c, x.u).filter(y => !y.peer);
        if (own.length !== 1 || own[0].i !== h || own[0].dm || own[0].mmb || own[0].rm || own[0].ph === undefined)
          return false;
        const y = own[0];
        const z = usesA(name).atCU(x.c, x.u).find(q => !q.peer && q.i === h);
        if (!z || z.dm || z.mmb || z.ph !== y.ph || z.r !== y.r || z.p !== y.p)
          return false;
        const key = (pr: Record<string, string> | undefined) => Object.entries(pr ?? {}).map(([a, b]) => `${a}=${b}`).sort().join(`\0`);
        return [...(z.pn ?? [])].sort().join() === [...(y.pn ?? [])].sort().join() && key(z.pr) === key(y.pr);
      };
      const phStands = (x: Use, specA: string | undefined, specB: string | undefined, hostsB: Map<string, string>): boolean => {
        if (specA === undefined || specB === undefined)
          return false;
        const [kindA, jA] = specA.split(`|`);
        const [kindB, jB] = specB.split(`|`);
        if (kindA !== kindB || jA !== jB)
          return false;
        const j = Number(jB);
        const chain = chainOf(x.c);
        const top = chain.indexOf(x.ph!);
        if (top < 0)
          return false;
        if (j < 0)
          return kindB === `n`;
        const start = kindB === `n` ? 0 : j;
        if (start > top)
          return true;
        const hostsA = hostsAOf(name);
        const firstHolder = (k: number, hosts: Map<string, string>) => {
          for (let m = k; m < chain.length; m++)
            if (hosts.has(chain[m]))
              return chain[m];
          return null;
        };
        const folders = new Set<string | null>();
        for (let k = start; k <= top; k++) {
          const fa = firstHolder(k, hostsA);
          if (fa !== firstHolder(k, hostsB))
            return false;
          folders.add(fa);
        }
        if (folders.size > 1) {
          // the folder the peer's source resolves `name` from (the same at A and B, checked above)
          const src = firstHolder(start, hostsA);
          const srcA = src === null ? undefined : hostsA.get(src);
          const srcB = src === null ? undefined : hostsB.get(src);
          let otherIdent = false;
          for (const f of folders) {
            if (f === null || hostsA.get(f) === hostsB.get(f))
              continue;
            // hoist.ts compares nodes, and a node of another ident is another node: a folder that holds another
            // ident than the source's at A and at B compares unequal on both sides (confluence's ajv 8.17.1 ->
            // 8.20.0, above babel-loader's ajv 6.12.6 that ajv-keywords 3.5.2 takes as its peer up to the root)
            if (f !== src && srcA !== undefined && srcA === srcB && hostsA.get(f) !== srcA && hostsB.get(f) !== srcB) {
              otherIdent = true;
              continue;
            }
            return false;
          }
          if (otherIdent)
            ruleHit(`peer-record-other-ident`, name);
        }
        return true;
      };
      {
        let changedHosts = before.size !== res.hosts.size;
        for (const [c, i] of res.hosts)
          if (before.get(c) !== i)
            changedHosts = true;
        if (changedHosts)
          nestedB.moved(name);
        if (changedHosts)
          for (const watcher of dmWatchers.get(name) ?? [])
            if (watcher !== name && S.has(watcher))
              pending.add(watcher);
        if (changedHosts) {
          const moved = new Set<string>();
          for (const [c, i] of before)
            if (res.hosts.get(c) !== i)
              moved.add(c);
          for (const [c, i] of res.hosts)
            if (before.get(c) !== i)
              moved.add(c);
          // names whose uses decide a peer on `name` through a folder that moved: those registered when their
          // peer decisions were made here, and the packages that declare `name` as a peer below a moved folder
          // (an unchanged user's decision comes from the bake, which registers nothing)
          const peerDeciders = new Set(peerUsers.get(name) ?? []);
          // a package hoisted above a moved folder still has users below it, whose peer decisions go through
          // the folder (@atlassian/logging-opentracing at the root, used by @atlassian/koa-logging-opentracing,
          // which now holds its own node-fetch): every move below the package's host (the uses are checked below)
          const peerAbove = new Set<string>();
          const movedBelow = (host: string) => {
            for (const m of moved)
              if (m !== host && (host === `` || m.startsWith(`${host}/`)))
                return true;
            return false;
          };
          for (const y of getUses(name)) {
            if (!y.peer || containersB.get(y.c)?.[2])
              continue;
            const alias = aliasOfContainer(y.c);
            if (alias === null || peerDeciders.has(alias))
              continue;
            if (chainOf(y.c).some(c => moved.has(c))) {
              peerDeciders.add(alias);
            } else if (movedBelow(chainOf(y.c)[1] ?? ``)) {
              peerDeciders.add(alias);
              peerAbove.add(alias);
            }
          }
          for (const n of peerDeciders) {
            if (n === name)
              continue;
            let again = false;
            for (const x of getUses(n)) {
              if (x.peer || !x.pn?.includes(name))
                continue;
              if (!chainOf(x.c).some(c => moved.has(c)))
                continue;
              placed.set(name, res.hosts);
              const prA = x.pr?.[name];
              x.pr = peerSpecFor(x.c, x.u, x.pn, n);
              // peer uses of the name that follow this decision are built again with it (providerChanged)
              if (x.pr?.[name] !== prA && peerRefresh.get(x.i)?.has(name))
                pending.add(name);
              if (x.ph !== undefined && ownPeerSame(x, prA, x.pr?.[name], res.hosts)) {
                ruleHit(`peer-record-own-peer-same`, n);
              } else if (x.ph !== undefined && !phStands(x, prA, x.pr?.[name], res.hosts)) {
                stopIfPassedPastOther(x, n, name, [prA, x.pr?.[name]]);
                x.ph = undefined;
              } else if (x.ph !== undefined) {
                ruleHit(`peer-record-kept-on-move`, n);
              }
              again = true;
            }
            if (again) {
              if (peerAbove.has(n))
                ruleHit(`peer-decider-above-move`, n);
              addSeed(n);
              pending.add(n);
            }
          }
        }
      }
      placed.set(name, res.hosts);
      // the uses whose package landed in each folder (peerIdentsAt reads a folder no use resolves to by them)
      {
        const m = new Map<string, {uses: Array<Use>, ghost: boolean}>();
        res.landed.forEach((c, k) => {
          let l = m.get(c);
          if (!l)
            m.set(c, l = {uses: [], ghost: false});
          if (k >= uses.length)
            l.ghost = true;
          else if (!uses[k].peer && !uses[k].self)
            l.uses.push(uses[k]);
        });
        // below a history region the folders are tree A's, not the placement's
        for (const [c, l] of m)
          if (r?.hist?.some(X => inSubtree(c, X)))
            l.ghost = true;
        // a folder no use resolves to whose landed instances change: the peer uses of the changed packages there
        // are decided again
        const was = landedUses.get(name);
        const sig = (l: {uses: Array<Use>, ghost: boolean} | undefined) => l === undefined ? `` : `${l.ghost}|${l.uses.map(y => `${y.c}\u0000${y.u}\u0000${y.i}`).sort().join(`|`)}`;
        for (const [c, l] of m) {
          if (sig(l) === sig(was?.get(c)))
            continue;
          for (const i of new Set(l.uses.map(y => y.i))) {
            const peersOfI = [...(peerTemplates.get(i) ?? []), ...(peerRefresh.get(i) ?? [])];
            if (peersOfI.length === 0)
              continue;
            if (l.uses.some(y => y.i === i && chainOf(y.c).find(x => res.hosts.has(x)) === c))
              continue;
            for (const pn of peersOfI)
              pending.add(pn);
          }
        }
        landedUses.set(name, m);
      }
      // Alias folders: the peer contexts of the instances that landed in each (they merge there), then the
      // self-references of the idents they hold
      {
        const real = new Set<string>();
        for (const i of [...before.values(), ...res.hosts.values()])
          if (nameOfIdent(i) !== name)
            real.add(nameOfIdent(i));
        if (real.size > 0 || landedCtx.has(name)) {
          const m = new Map<string, Map<string, Set<string>>>();
          res.landed.forEach((c, k) => {
            const x = placerUses[k];
            if (x.peer || x.self || nameOfIdent(x.i) === name)
              return;
            let byIdent = m.get(c);
            if (!byIdent) {
              byIdent = new Map();
              m.set(c, byIdent);
            }
            let ctx = byIdent.get(x.i);
            if (!ctx) {
              ctx = new Set();
              byIdent.set(x.i, ctx);
            }
            ctx.add(peerCtx(x.peers));
          });
          landedCtx.set(name, m);
          if (traceNames.has(name))
            for (const [c, byIdent] of m)
              for (const [i, ctx] of byIdent)
                process.stderr.write(`[nm-delta trace ${name}] landed at ${c || '<root>'}: ${i} contexts ${[...ctx].join(' | ')}\n`);
          for (const n of real) {
            if (syncSelf(n)) {
              ruleHit(`alias-self-sync`, n);
              addSeed(n);
              pending.add(n);
            }
          }
        }
      }
      // An alias folder holding one of this name's idents, with this name's folder of the same ident beside it, is
      // placed again when the instances merged into that folder are not tree A's (or cannot be told): Yarn's self
      // copy choice there can follow the two folders' instances, so syncSelf decides it with the alias folder's
      // landed instances (or stops) instead of keeping tree A's choice. Only names installed under an alias name
      {
        for (const a of aliasNamesOf(name)) {
          for (const [host, ident] of hostOf(a)) {
            if (nameOfIdent(ident) !== name || res.hosts.get(host) !== ident)
              continue;
            const ix = String(instancesAt(name, host, ident, true));
            const k = `${a}\u0000${host}`;
            if (besideSeen.get(k) === ix)
              continue;
            besideSeen.set(k, ix);
            if (ix === String(instancesAt(name, host, ident, false)) && ix !== `null`)
              continue;
            ruleHit(`alias-self-beside-moved`, a);
            addSeed(a);
            pending.add(a);
          }
        }
      }
      // What moved: idents whose folders changed take their dependencies along
      const moved = new Set<string>();
      for (const [c, i] of before)
        if (res.hosts.get(c) !== i)
          moved.add(i);
      for (const [c, i] of res.hosts)
        if (before.get(c) !== i)
          moved.add(i);
      for (const i of moved) {
        const depsOfIdent = depTemplates.get(i)?.map(d => d.name) ?? rec(name)?.deps[i] ?? rec(nameOfIdent(i))?.deps[i] ?? [];
        // a changed package's peer uses follow its folders
        for (const pn of peerTemplates.get(i) ?? [])
          pending.add(pn);
        for (const dn of depsOfIdent) {
          // a peer edge places nothing, and the user's ident (what preference counts) is unchanged
          if (!depTemplates.has(i) && !S.has(dn) && !usesAtB(dn).byU(i).some(y => !y.peer))
            continue;
          if (!S.has(dn))
            addSeed(dn);
          pending.add(dn);
        }
      }
      // A folder that comes or goes inside a host directly under the root changes the paths Yarn's first round
      // walks to the packages it uses there (roundOneRoute): a package of the host the moved one uses, which
      // keeps its own folder, has its root-refused dependencies placed again
      for (const [c, i] of [...before, ...res.hosts]) {
        if (before.get(c) === res.hosts.get(c) || c === ``)
          continue;
        const host = chainOf(c).at(-2);
        if (host === undefined || !containersB.get(host)?.[2])
          continue;
        for (const dn of depTemplates.get(i)?.map(d => d.name) ?? rec(name)?.deps[i] ?? []) {
          const held = hostOf(dn);
          for (const y of getUses(dn)) {
            if (y.peer || y.u !== i || held.get(``) === y.i)
              continue;
            for (const [hc, hi] of held) {
              if (hi !== y.i || !(hc === host || hc.startsWith(`${host}/`)))
                continue;
              const f = folderOf(hc, dn);
              for (const m of depTemplates.get(hi)?.map(d => d.name) ?? rec(dn)?.deps[hi] ?? []) {
                if (S.has(m) || !usesAtB(m).atCU(f, hi).some(z => z.mmb?.includes(``)))
                  continue;
                addSeed(m);
                pending.add(m);
                counts.roundOneSeeds = (counts.roundOneSeeds ?? 0) + 1;
                ruleHit(`round-one-reseed`, m);
              }
            }
          }
        }
      }
    }
    // A placement that leaned on what it could not know may have read other names' folders before they settled
    // (a tie's walk at B through a nested folder of the name that then moved: dom-serializer at jira): each such
    // name is placed once more against the settled layout, and stops only if it still cannot tell
    if (pending.size === 0 && !replacedUnsettled && unsettled.size > 0) {
      replacedUnsettled = true;
      for (const n of unsettled.keys()) {
        replacing.add(n);
        pending.add(n);
      }
    }
  }
  setSink(null);
  if (unsettled.size === 0)
    nestedB.verify();
  for (const [name, why] of unsettled)
    throw new Guard(`${name}: ${why.why}`, why.subcase);
  checkPeerUsesFollow();
  // Tree A's peer check took some instance of a user's target past the nearest folder of the same ident (ph above it:
  // hoist.ts compares peer nodes by identity, shared or cloned), and the user has a use at B without that record (a
  // new folder, or a changed user's template): whether Yarn lets it through there is not known (jest-snapshot 28.1.3 moves from @jest/expect to
  // @jest/globals in confluence, and the placer keeps babel-preset-current-node-syntax below confluence's
  // @babel/core 7.24.9, where Yarn takes it to the root)
  // the lowest chain index of a decider's peer node that a folder above it of the same ident could pass by node
  // identity (-1 when a decision is not known), null when there is none
  const identityLevel = (x: Use): number | null => {
    const chain = chainOf(x.c);
    let low: number | null = null;
    for (const p of x.pn ?? []) {
      const spec = x.pr?.[p];
      if (spec === undefined)
        return -1;
      const [kind, js, h] = spec.split(`|`);
      const j = Number(js);
      if (kind !== `n` && kind !== `t`)
        return -1;
      if (h === `-` || j < 0)
        continue;
      const hosts = hostOf(p);
      for (let l = j + 1; l < chain.length; l++) {
        if (hosts.get(chain[l]) === h) {
          low = low === null ? j : Math.min(low, j);
          break;
        }
      }
    }
    return low;
  };
  for (const name of S) {
    const r = rec(name);
    if (!r)
      continue;
    const hA = hostsAOf(name);
    const twins = new Set<string>();
    for (const z of r.uses as Array<Use>) {
      if (z.peer || !z.pn?.length || z.ph === undefined)
        continue;
      let near: string | undefined;
      for (const k of hA.keys())
        if ((k === `` || z.c === k || z.c.startsWith(`${k}/`)) && (near === undefined || k.length > near.length))
          near = k;
      if (near !== undefined && near !== z.ph && (z.ph === `` || near.startsWith(`${z.ph}/`)))
        twins.add(`${z.u}\0${z.i}`);
    }
    if (twins.size === 0)
      continue;
    for (const x of getUses(name)) {
      if (!x.peer && x.ph === undefined && x.pn?.length && twins.has(`${x.u}\0${x.i}`)) {
        // Node identity only counts where it can let the target past a peer node that did not rise: a folder up
        // the chain, above the one holding the decider's node of the peer, that holds the same ident at B (Yarn
        // compares that folder's node with the decider's, cloned or shared; jest-snapshot 28.1.3's @babel/core
        // 7.29.7 stays below confluence's 7.24.9, and the root's 7.29.7 lets its preset through, g1010-00). With
        // none for every peer, the check reads only where the peer nodes rose to, as the placer does
        // (jest-snapshot 29.7.0 new in post-office, g0921-04: its @babel/core is the root's)
        const low = identityLevel(x);
        if (low === null) {
          ruleHit(`peer-identity-not-reached`, name);
          continue;
        }
        // The first folder of the name up the chain holds the target's ident at A and at B, no higher than that peer
        // node: the target merges into a folder of its own ident whether identity lets it further up or not, so it
        // makes no folder either way (@storybook/react 8.6.18 of a post-office workspace that now lists
        // @storybook/test, g1109-12: post-office holds both). In g1010-00 the preset's folder below confluence is
        // new at B: still a stop
        const chainX = chainOf(x.c);
        let mergesBelow = false;
        for (let k = 1; k < chainX.length; k++) {
          const at = hostOf(name).get(chainX[k]);
          if (at === undefined)
            continue;
          mergesBelow = k <= low && at === x.i && hostsAOf(name).get(chainX[k]) === x.i;
          break;
        }
        if (mergesBelow) {
          ruleHit(`peer-identity-merges-below`, name);
          continue;
        }
        ruleHit(`peer-identity-pass-lost`, name);
        throw new Guard(`${x.u} at ${x.c}: tree A's peer check took its ${name} past the nearest folder of it, and its use at B has no such record`, `peer-identity-pass-unrecorded`);
      }
    }
  }
  // Whether name's hoisting pass at c (q at A, p at B) can reach the placement of the package in folder f that
  // peers on it. hoist.ts checks a peer only against the first package up the path that does not pass it on
  // (DEPENDS when that is the direct parent, a refusal further up while its node is not c's), and the placer reads
  // the pass only where that decider is c itself (peer-pass-wait: candidate k waits while the pass is above k). So
  // the pass reaches f only through a decider at c, or through one below c whose node could be c's: the same ident
  // as c's folder, or tree A's check passing up to c (ph)
  // A package with one ident under its name is the only candidate at every container: hoist.ts tries it in every pass
  // (hoistIdentMap shifts only while more than one is left), so the pass its peer rises in does not change whether
  // it rises. With its user listing the peer (an `n` decision), getNodeHoistInfo checks the peer at the user only,
  // against the user's own node of it (DEPENDS: both rise in the pass that node does, or it has gone already), and
  // at the root nothing has moved the package from its user before (hoistTo starts there): where that node goes is
  // the peer's own placement (eslint-plugin-jest 28.14.0 under confluence, g1105-08: its
  // @typescript-eslint/eslint-plugin 7.18.0 goes from confluence to the root, which took 8.69.0 in pass 1 and now
  // takes 7.18.0 in pass 0)
  const oneIdent = (un: string, i: string) => {
    for (const uses of [getUses(un), (rec(un)?.uses ?? []) as Array<Use>])
      for (const y of uses)
        if (!y.peer && y.i !== i)
          return false;
    for (const hosts of [hostOf(un), hostsAOf(un)])
      for (const h of hosts.values())
        if (h !== i)
          return false;
    return true;
  };
  const passReaches = (name: string, c: string, q: number, p: number, f: string): boolean => {
    if (passOwnAlike(name, c, q, p)) {
      ruleHit(`peer-provider-pass-own`, name);
      return false;
    }
    const un = f.slice(f.lastIndexOf(`node_modules/`) + `node_modules/`.length);
    const target = (usesAtB(name).atC(f).find(y => y.peer) ?? usesA(name).atC(f).find(y => y.peer))?.u;
    const atC = new Set([hostOf(name).get(c), hostsAOf(name).get(c)]);
    let seen = false;
    for (const [uses, hosts] of [[getUses(un), hostOf(un)], [(rec(un)?.uses ?? []) as Array<Use>, hostsAOf(un)]] as const) {
      for (const x of uses) {
        if (x.peer || x.i !== target)
          continue;
        const chain = chainOf(x.c);
        const h = chain.find(k => hosts.has(k));
        if (h === undefined || folderOf(h, un) !== f)
          continue;
        seen = true;
        const spec = x.pr?.[name];
        if (spec === undefined)
          return true;
        const [kind, js, id] = spec.split(`|`);
        const j = Number(js);
        const ic = chain.indexOf(c);
        // nothing provides the peer, or the decider is above c: the check at c does not read it
        if (j < 0 || j > ic)
          continue;
        if (kind === `n` && c === `` && oneIdent(un, x.i)) {
          ruleHit(`peer-provider-pass-one-ident`, name);
          continue;
        }
        if (j === ic)
          return true;
        if ((kind !== `n` && kind !== `t`) || id === `-` || atC.has(id) || (x.ph !== undefined && chain.indexOf(x.ph) >= ic))
          return true;
        ruleHit(`peer-provider-pass-below`, name);
      }
    }
    return !seen;
  };
  // Passes -1 (c's own dependency) and 0 (the first candidate) read alike for every package below c that peers on
  // the name, whatever decides its peer: for the placer (candidate k >= 0 never waits), and for hoist.ts while every
  // node of the name rises when first met. That holds with one ident of it under c, the same at c on both sides, no
  // peers, nothing hoisted out of it (no mismatch), not a workspace and no recorded refusal (a package of another
  // ident holding itself shadows only its own folder, which holds no use): nothing can shadow or refuse it. So the
  // package that provides it lets it go to c before anything below that package is checked (hoistNodeDependencies
  // hoists a node's dependencies before it descends), and the peer check passes alike whether c listed it from the
  // start or got it in pass 0. Only at the root: below it, c's own dependency also decides the peer above c
  const passOwnAlike = (name: string, c: string, q: number, p: number): boolean => {
    if (c !== `` || Math.max(q, 0) !== 0 || Math.max(p, 0) !== 0)
      return false;
    const ident = hostOf(name).get(c);
    if (ident === undefined || hostsAOf(name).get(c) !== ident)
      return false;
    for (const [uses, hosts] of [[getUses(name), hostOf(name)], [(rec(name)?.uses ?? []) as Array<Use>, hostsAOf(name)]] as const) {
      for (const [k, i] of hosts)
        if (k !== c || i !== ident)
          return false;
      for (const y of uses) {
        if (y.peer)
          continue;
        // a package of another ident under the name holds itself (a self reference): that shadows only its own
        // folder, which must hold no use of the name
        if (y.self && y.i !== ident) {
          if (uses.some(z => !z.self && chainOf(z.c).includes(y.c)))
            return false;
          continue;
        }
        if (y.i !== ident || y.pn?.length || y.dm?.length || y.mmb?.length || y.soft)
          return false;
      }
    }
    return true;
  };
  // A placed name that other packages peer on, whose hoisting pass changed at a container above one of them:
  // hoist.ts tries the k-th candidate of every name in pass k (and a peer-bearing package only rises once its
  // peer has), so whether those packages rise there, and as which candidate, follows that pass. They keep tree
  // A's folders unless something places them again, and the placer's pass model does not cover every refusal
  // there (a peer passed on from a grandparent that has not risen yet): stop. (adfa8d19d4c1 removes a workspace
  // using @yarnpkg/cli 3.8.0: 4.2.2 now comes first at the root and is refused, 3.8.0 rises one pass later, and
  // the Yarn plugins that peer on it stay below it instead of rising to the root.)
  for (const name of S) {
    const passes = passesB.get(name);
    if (!passes || passes.size === 0)
      continue;
    const peerFolders = new Set<string>();
    for (const y of [...getUses(name), ...(rec(name)?.uses ?? [])])
      if (y.peer)
        peerFolders.add(y.c);
    if (peerFolders.size === 0)
      continue;
    const was = passesAOf(name);
    if (was === null)
      continue;
    for (const [c, p] of passes) {
      const q = was.get(c);
      if (q === undefined || q === p)
        continue;
      const under = [...peerFolders].find(f => chainOf(f).includes(c) && passReaches(name, c, q, p, f));
      if (under !== undefined) {
        ruleHit(`peer-provider-pass-changed`, name);
        throw new Guard(`${name}: its hoisting pass at ${c || `<root>`} changes (${q} -> ${p}) above ${under}, a package that peers on it`, `provider-pass-changes`);
      }
    }
  }
  // the peer uses of changed packages must match their final folders (and those rebuilt for a changed provider)
  for (const [u, peers] of [...peerTemplates, ...peerRefresh]) {
    const rebuilt = !peerTemplates.has(u);
    for (const [host, hostName] of userHostsOf(u)) {
      const folder = folderOf(host, hostName);
      for (const p of peers) {
        // a peer it also depends on: an instance whose parent gives none takes its own dependency (peer-with-default)
        if (!rebuilt && userChanges.get(u)?.to?.dependencies[p] !== undefined) {
          const h = hostOf(hostName);
          const bare = usesAtB(hostName).byI(u).some(y => !y.peer && chainOf(y.c).find(c => h.has(c)) === host && (y.pr?.[p]?.split(`|`)[2] ?? `-`) === `-`);
          if (bare || peerIdentsAt(host, hostName, u, p, folder, true).length === 0)
            throw new Guard(`${u} in ${folder}: an instance there gets no peer ${p} and takes its own dependency on it (peer-with-default, not modelled)`, `peer-default-changed-package`);
        }
        const have = [...new Set(usesAtB(p).atCU(folder, u).filter(y => y.peer).map(y => y.i))].sort().join(`,`);
        // a rebuilt one also as the folders resolve it: Yarn's tree gives each instance its parent's
        const wants = [peerIdentsAt(host, hostName, u, p, folder, true).join(`,`)];
        if (rebuilt)
          wants.push(peerIdentsByParent(host, hostName, u, p)?.join(`,`) ?? `?`);
        for (const want of wants)
          if (want !== have)
            throw new Guard(`${u} in ${folder}: its peer uses of ${p} did not settle (${have || `none`}, want ${want || `none`})`, `peer-uses-not-settled`);
      }
    }
  }
  // A merged-away node's use stands for Yarn's history only while the merge and the use are as in tree A: the
  // package still sits at the merge root with the same ident, the folder the merged copy sat under still uses it
  // as before, and the package still needs the same ident of the name
  for (const name of ghostPlaced) {
    const r = rec(name)!;
    type U = {c: string, u: string, i: string, peer?: unknown};
    for (const g of r.gh!) {
      const uName = nameOfIdent(g.u);
      const hA = hostsAOf(uName).get(g.r) ?? null;
      const hB = (placed.get(uName) ?? hostOf(uName)).get(g.r) ?? null;
      const why = (what: string) => new Guard(`${name}: Yarn's hoisting history (${g.u} merged into ${folderOf(g.r, uName)}) ${what}`, `ghost-history`);
      if (hA !== hB)
        throw why(`changes: that folder holds ${hB ?? `(none)`} at B, ${hA ?? `(none)`} in tree A`);
      const k = g.c.lastIndexOf(`/node_modules/`);
      const parent = k >= 0 ? g.c.slice(0, k) : ``;
      const usesAt = (l: Array<U>) => l.filter(x => !x.peer && x.c === parent).map(x => x.i).sort().join(`,`);
      if (usesAt((rec(uName)?.uses ?? []) as Array<U>) !== usesAt(getUses(uName) as Array<U>))
        throw why(`changes: the uses of ${uName} at ${parent || `<root>`} change`);
      const needs = (l: Array<U>) => [...new Set(l.filter(x => !x.peer && x.u === g.u).map(x => x.i))].sort().join(`,`);
      if (needs(r.uses as Array<U>) !== needs(getUses(name) as Array<U>))
        throw why(`changes: ${g.u} needs another ${name}`);
    }
  }
  counts.ghostNames = ghostPlaced.size;
  // a folder new at B where a package listing p as a dependency and a peer holds both its own p and a peer use of it:
  // the own one is copied from a merged folder of tree A, and Yarn drops it where every instance there gets the peer
  for (const p of S) {
    const own = new Set<string>();
    for (const y of getUses(p))
      if (!y.peer && !y.self && newFolders.has(y.c))
        own.add(`${y.u}\u0000${y.c}`);
    if (own.size === 0)
      continue;
    for (const y of getUses(p)) {
      if (!y.peer || !own.has(`${y.u}\u0000${y.c}`))
        continue;
      const e = entryByResolutionB(devirt(y.u));
      if (e && e.dependencies[p] !== undefined && e.peerDependencies[p] !== undefined) {
        throw new Guard(`${y.u} in ${y.c}: a folder new at B holds its own ${p} and a peer use of it (peer-with-default, not modelled)`, `peer-default-new-folder`);
      }
    }
  }
  // a container's chain in tree A: the name's own container records, else B's (one gone at B has only the first)
  // (a chain once known stays: records never change and B's container records are only added once placement starts)
  const chainsA = new Map<string, Array<string>>();
  const chainAOf = (n: string, c: string): Array<string> | null => {
    const k = `${n}\u0000${c}`;
    let ch: Array<string> | null | undefined = chainsA.get(k);
    if (ch === undefined) {
      ch = chainAOnce(n, c);
      if (ch !== null)
        chainsA.set(k, ch);
    }
    return ch;
  };
  const chainAOnce = (n: string, c: string): Array<string> | null => {
    const own = rec(n)?.containers;
    const out: Array<string> = [];
    for (let cur: string | null = c; cur !== null;) {
      if (out.length > 512)
        return null;
      out.push(cur);
      const p: string | null | undefined = own?.[cur]?.[0];
      if (p !== undefined) {
        cur = p;
        continue;
      }
      const b = containersB.get(cur);
      if (!b)
        return null;
      cur = b[0];
    }
    return out;
  };
  // Whether the copy of ident u in folder f (a folder of name n) can be in Yarn's graph at B: some use that resolved
  // there in tree A stands, or its user left a folder whose own copy can (g1105-18+2h: rovo-extension's jest 29 chain;
  // g1119-22+2h whole repo: the root's eslint-config-airbnb 18.2.1 is the deleted confluence-frontend-server's, whose
  // folders up resolve it at confluence's own folder). On a bake without `hu` and `hx` (header `records`), false only
  // means not known: those records can add a resolver that stands or make the folder's users unknown
  const mergedRecords = bakeHasRecords(state.header, `hu`, `hx`);
  function copyAtB(n: string, f: string, u: string, seen: Set<string>): boolean {
    const key = `${n}\u0000${f}\u0000${u}`;
    if (seen.has(key) || seen.size > 32)
      return true;
    seen.add(key);
    const hA = hostsAOf(n);
    const users = new Map<string, Set<string>>();
    const resolvers: Array<Use> = [];
    // and the uses whose instance hoist.ts put there though they resolve elsewhere (bake `hu`)
    // (a folder holding an instance no use below it targets has users not known)
    if (rec(n)?.hx?.includes(f))
      return true;
    const hoisted = new Set((rec(n)?.hu?.[f] ?? []).map(([c, x]) => `${c}\u0000${x}`));
    for (const y of (rec(n)?.uses ?? []) as Array<Use>) {
      if (y.peer || y.self || y.i !== u)
        continue;
      let l = users.get(y.u);
      if (!l)
        users.set(y.u, l = new Set());
      l.add(y.c);
      const chain = chainAOf(n, y.c);
      // a use whose chain is not known may resolve there
      if (chain === null)
        return true;
      const at = chain.find(c => hA.has(c));
      if ((at !== undefined && folderOf(at, n) === f) || hoisted.has(`${y.c}\u0000${y.u}`))
        resolvers.push(y);
    }
    if (resolvers.length === 0)
      return mergedRecords || !rec(n);
    const usesB = getUses(n);
    // a peer use whose ident is not known yet may be one
    if (usesB.some(y => y.peer && !y.i && (users.has(y.u) || resolvers.some(x => x.c === y.c))))
      return true;
    for (const x of resolvers) {
      if (usesB.some(y => !y.self && y.i === u && (y.c === x.c || (y.u === x.u && !users.get(x.u)!.has(y.c)))))
        return true;
      // a workspace never leaves; a folder still holding the user means it dropped the use
      const un = aliasOfContainer(x.c);
      if (un === null || holderOf(x.c) === x.u)
        continue;
      if (copyAtB(un, x.c, x.u, seen))
        return true;
    }
    return false;
  }
  // P's dependency M stays nested until K's pass merges it into K's copy; what M's shadowed X hoisted above K stays
  type MergeView = {uses: (n: string) => Array<Use>, chain: (n: string, c: string) => Array<string> | null, hosts: (n: string) => Map<string, string>, deps: (i: string) => Array<string>};
  function* nestedMergeCopies(v: MergeView) {
    // nothing changes while the check runs: memoise per name
    const memo = <T>(m: Map<string, T>, k: string, f: () => T): T => {
      let r = m.get(k);
      if (r === undefined && !m.has(k)) {
        r = f();
        m.set(k, r);
      }
      return r as T;
    };
    const regMemo = new Map<string, Array<Use>>();
    const regular = (n: string) => memo(regMemo, n, () => v.uses(n).filter(z => !z.peer && !z.self && z.i));
    const hostsMemo = new Map<string, Map<string, string>>();
    const hosts = (n: string) => memo(hostsMemo, n, () => v.hosts(n));
    // per name, then folder
    const memo2 = <T>(m: Map<string, Map<string, T>>, n: string, k: string, f: () => T): T => {
      let inner = m.get(n);
      if (inner === undefined)
        m.set(n, inner = new Map());
      return memo(inner, k, f);
    };
    const chainMemo = new Map<string, Map<string, Array<string> | null>>();
    const chainOfUse = (n: string, c: string) => memo2(chainMemo, n, c, () => v.chain(n, c));
    const firstHostMemo = new Map<string, Map<string, string | undefined>>();
    const firstHost = (n: string, c: string) => memo2(firstHostMemo, n, c, () => {
      const ch = chainOfUse(n, c);
      const h = hosts(n);
      return ch?.find(x => h.has(x));
    });
    // the first regular use's ident per user, and per folder and user
    const firstMemo = new Map<string, {byU: Map<string, string>, byCU: Map<string, string>}>();
    const firstOf = (n: string) => memo(firstMemo, n, () => {
      const byU = new Map<string, string>();
      const byCU = new Map<string, string>();
      for (const z of regular(n)) {
        if (!byU.has(z.u))
          byU.set(z.u, z.i);
        const k = `${z.c}\u0000${z.u}`;
        if (!byCU.has(k))
          byCU.set(k, z.i);
      }
      return {byU, byCU};
    });
    // a use below C that resolves n above C to another ident keeps i out of C (hoist.ts usedDependencies)
    const filledMemo = new Map<string, boolean>();
    const filledFromAbove = (n: string, i: string, C: string) => memo(filledMemo, `${n}\u0000${i}\u0000${C}`, () => {
      const hN = hosts(n);
      return regular(n).some(z => {
        const ch = chainOfUse(n, z.c);
        const at = ch?.indexOf(C) ?? -1;
        if (at < 0)
          return false;
        const r = ch!.findIndex(c => hN.has(c));
        return r > at && hN.get(ch![r]) !== i;
      });
    });
    for (const mName of S) {
      const hM = hosts(mName);
      // a use only counts when its first host up is below the root: a name held at the root alone has none
      if (hM.size === 0 || (hM.size === 1 && hM.has(``)))
        continue;
      const usesM = regular(mName);
      // uses per ident and first host: one, or more than one
      let sharedK: Map<string, Use | null> | null = null;
      const sharesK = (y: Use, K: string) => {
        if (!sharedK) {
          sharedK = new Map();
          for (const z of usesM) {
            const h = firstHost(mName, z.c);
            if (h === undefined)
              continue;
            const k = `${z.i}\u0000${h}`;
            const o = sharedK.get(k);
            if (o === undefined)
              sharedK.set(k, z);
            else if (o !== z)
              sharedK.set(k, null);
          }
        }
        const o = sharedK.get(`${y.i}\u0000${K}`);
        return o === null || (o !== undefined && o !== y);
      };
      for (const y of usesM) {
        const chain = chainOfUse(mName, y.c);
        const k = chain?.findIndex(c => hM.has(c)) ?? -1;
        if (!chain || k <= 0 || chain[k] === `` || hM.get(chain[k]) !== y.i)
          continue;
        const K = chain[k];
        // another use resolves to K's copy, so M merges there rather than moves
        if (!sharesK(y, K))
          continue;
        for (const xName of v.deps(y.i)) {
          const fX = firstOf(xName);
          const xm = fX.byCU.get(`${folderOf(K, mName)}\u0000${y.i}`) ?? fX.byU.get(y.i);
          const xp = fX.byCU.get(`${y.c}\u0000${y.u}`);
          if (!xm || !xp || xp === xm || hosts(xName).get(y.c) !== xp)
            continue;
          for (const nName of v.deps(xm)) {
            const ni = firstOf(nName).byU.get(xm);
            if (!ni)
              continue;
            const hN = hosts(nName);
            // from the root down, the first container without another ident takes it
            for (let j = chain.length - 1; j > k; j--) {
              const h = hN.get(chain[j]);
              if (h !== undefined && h !== ni)
                continue;
              if (h === undefined && filledFromAbove(nName, ni, chain[j]))
                continue;
              if (h === undefined && chain.slice(0, j).some(c => hN.has(c) && hN.get(c) !== ni))
                break;
              yield {nName, ni, C: chain[j], held: h === ni, why: `${y.i} nested in ${y.c} merged into ${folderOf(K, mName)}`, x: `${xName} ${xm} stays nested while ${y.u} holds ${xp}`};
              break;
            }
          }
        }
      }
    }
  }
  function stopIfNestedMergeLeavesCopy() {
    const explained = new Set<string>();
    const viewB: MergeView = {uses: getUses, chain: (n, c) => chainOf(c), hosts: hostOf, deps: i => depTemplates.get(i)?.map(d => d.name) ?? rec(nameOfIdent(i))?.deps[i] ?? []};
    for (const o of nestedMergeCopies(viewB)) {
      if (o.held) {
        explained.add(`${o.nName}\u0000${o.C}`);
        continue;
      }
      throw new Guard(`${o.nName}: Yarn's hoisting history (${o.why}) leaves ${o.ni} in ${folderOf(o.C, o.nName)}, where the delta holds none (its ${o.x}; not modelled)`, `ghost-nested-merge`);
    }
    // tree A's copy left that way (no user, bake hx) goes when the history does not repeat at B
    const viewA: MergeView = {uses: n => (rec(n)?.uses ?? []) as Array<Use>, chain: chainAOf, hosts: hostsAOf, deps: i => rec(nameOfIdent(i))?.deps[i] ?? []};
    for (const o of nestedMergeCopies(viewA)) {
      const f = folderOf(o.C, o.nName);
      if (!o.held || !rec(o.nName)?.hx?.includes(f) || explained.has(`${o.nName}\u0000${o.C}`) || hostOf(o.nName).get(o.C) !== o.ni)
        continue;
      const hB = hostOf(o.nName);
      if (usesAtB(o.nName).byI(o.ni).some(z => !z.peer && !z.self && chainOf(z.c).find(c => hB.has(c)) === o.C))
        continue;
      throw new Guard(`${o.nName}: Yarn's hoisting history (${o.why}) left ${o.ni} in ${f} with no user in tree A, which the delta keeps though that history does not repeat at B (not modelled)`, `ghost-nested-merge-gone`);
    }
  }
  // the rule that tells what Yarn keeps of a merged-away instance's dependency (null: no merge), or the stop
  function mergedAwayRule(m: MergedAway): string | null | Guard {
    // back in that folder: no merge
    if (holderOf(m.c) === m.u)
      return null;
    const mAlias = aliasOfContainer(m.c);
    let inGraph = true;
    try {
      inGraph = mAlias === null || copyAtB(mAlias, m.c, m.u, new Set());
    } catch {}
    if (!inGraph) {
      if (!mergedRecords)
        return new Guard(`${m.name}: ${m.u} leaves ${m.c} and merges into a folder it keeps, and the state file has no \`hu\` and \`hx\` records to tell whether that copy is still in Yarn's graph at B (bake tree A with this build)`, `merged-records-missing`);
      return `merged-instance-copy-gone`;
    }
    const notModelled = (where: string) => new Guard(`${m.name}: ${m.u} leaves ${m.c} and merges into a folder it keeps, where its ${m.name} resolves other peers (the merged-away instance's ${m.name}${where} is not modelled)`, m.subcase);
    if (m.at === null)
      return notModelled(``);
    if (m.at === m.c)
      return `merged-instance-dep-nested`;
    if (m.holders.some(([c, h]) => h === null || holderOf(c) !== h))
      return `merged-instance-dep-container-gone`;
    if (hostOf(m.name).get(m.at) === m.i)
      return `merged-instance-dep-kept`;
    // merged in the pass of a container above the dependency's: that pass runs first, so the dependency was still
    // nested in the merged node and goes with it
    const alias = aliasOfContainer(m.c);
    if (alias !== null) {
      const chain = chainOf(m.c);
      const hu = hostOf(alias);
      const kMerge = chain.findIndex((c, j) => j > 0 && hu.has(c));
      const kAt = chain.indexOf(m.at);
      if (kMerge > 0 && hu.get(chain[kMerge]) === m.u && kAt > 0 && kAt < kMerge)
        return `merged-instance-dep-below-merge`;
    }
    return notModelled(`, in ${folderOf(m.at, m.name)},`);
  }
  // A user that left a folder and merged into one it keeps, where its dependency resolves other peers. hoist.ts
  // adds the merged node's references to the kept one and drops the node with the dependencies still nested in it;
  // what it had hoisted out of itself stays in the folder it went to (an ancestor container's). A copy no longer in
  // the graph at B does not merge at all. Otherwise, per dependency, by where it sat as last placed: nested in the merged-away folder, it goes with it; in a container whose package
  // goes or changes at B, it goes with that package; in a folder that stands, the delta must still hold that ident
  // there (another use keeps it). Otherwise that folder is not modelled: stop (0609-00+12h-c576: root
  // @storybook/react 8.6.14 gives the root to 9.1.16 and merges into platform/node_modules/@storybook/react, whose
  // @storybook/components takes platform's storybook 8.6.14; Yarn keeps the peerless shims at the root)
  for (const m of mergedAway) {
    const rule = mergedAwayRule(m);
    if (rule instanceof Guard)
      throw rule;
    if (rule !== null) {
      ruleHit(rule, m.name);
    }
  }
  stopIfNestedMergeLeavesCopy();
  // A history region keeps tree A's folders only if Yarn sees the same there: no affected name's uses change in
  // the subtree, and no affected name's folders change in it or on the way up to the root
  {
    const useKey = (x: Use) => `${x.c}\u0000${x.u}\u0000${x.i}\u0000${x.peer ? 1 : 0}`;
    for (const name of histPlaced) {
      for (const X of rec(name)!.hist!) {
        const up = X === `` ? [] : chainOf(X).slice(1);
        const near = (c: string) => inSubtree(c, X) || up.includes(c);
        // what Yarn's decisions for the name there read: the name, the packages on the way from X down to its
        // users, its targets' peers and its targets' dependencies (dependency-mismatch rule)
        const relevant = new Set([name]);
        for (const x of [...rec(name)!.uses, ...getUses(name)]) {
          if (!inSubtree(x.c, X))
            continue;
          for (const c of chainOf(x.c)) {
            if (c === X || !inSubtree(c, X))
              break;
            const alias = aliasOfContainer(c);
            if (alias !== null)
              relevant.add(alias);
          }
          for (const p of x.pn ?? [])
            relevant.add(p);
          for (const d of rec(name)!.deps[x.i] ?? [])
            relevant.add(d);
        }
        // focused: a folder tree A has inside X that no use inside X takes is there by the history of other
        // packages (a copy merged away after hoisting it there), which the names above do not cover: every affected
        // name counts, through its uses and folders inside X (post-office's readable-stream 4.7.0 in tree A, no
        // user below post-office; post-office drops @post-office/placement-common-v2 at B and Yarn drops the folder)
        let unexplained = false;
        if (focusA) {
          const usedInX = new Set(rec(name)!.uses.filter(x => !x.peer && inSubtree(x.c, X)).map(x => x.i));
          unexplained = rec(name)!.folders.some(f => inSubtree(hostOfFolder(f.f), X) && !usedInX.has(f.i));
        }
        for (const m of S) {
          if (!relevant.has(m) && !unexplained)
            continue;
          const rm = rec(m);
          // regular uses: a peer's provider shows in its own name's folders, and the packages' peer names in theirs
          const ua = (rm?.uses ?? []).filter(x => !x.peer && inSubtree(x.c, X)).map(useKey).sort();
          const ub = getUses(m).filter(x => !x.peer && inSubtree(x.c, X)).map(useKey).sort();
          if (ua.length !== ub.length || ua.some((k, j) => k !== ub[j]))
            throw new Guard(`${name}: Yarn's hoisting history decides it below ${X || `<root>`}, where ${m}'s uses change (${[...ua.filter(k => !ub.includes(k)).map(k => `-${k.split(`\u0000`).slice(0, 3).join(` `)}`), ...ub.filter(k => !ua.includes(k)).map(k => `+${k.split(`\u0000`).slice(0, 3).join(` `)}`)].slice(0, 3).join(`; `)})`, `history-region-uses-change`);
          // a name nothing in the subtree uses only matters to it through folders inside it
          const at = ua.length > 0 && relevant.has(m) ? near : (c: string) => inSubtree(c, X);
          const ha = new Map<string, string>();
          for (const f of rm?.folders ?? [])
            if (at(hostOfFolder(f.f)))
              ha.set(hostOfFolder(f.f), f.i);
          const hb = new Map([...(placed.get(m) ?? hostOf(m))].filter(([c]) => at(c)));
          const moved = [...new Set([...ha.keys(), ...hb.keys()])].find(c => ha.get(c) !== hb.get(c));
          if (moved !== undefined)
            throw new Guard(`${name}: Yarn's hoisting history decides it below ${X || `<root>`}, where ${m}'s folders change (${folderOf(moved, m)}: ${ha.get(moved) ?? `(none)`} -> ${hb.get(moved) ?? `(none)`})`, `history-region-folders-change`);
        }
      }
    }
    counts.historyNames = histPlaced.size;
  }
  counts.affectedNames = S.size;
  counts.placements = placements;
  counts.rounds = rounds;
  lap(`placeMs`);
}
