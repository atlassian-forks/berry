import {Use, Guard, LockEntry}      from './common';
import {aliasOfContainer, folderOf} from '../placer';
import {ruleHit}                    from '../rules';
import {devirt, peersOf}            from './lockfile';
import type {readSourceDelta}       from './sourceDelta';
import type {followExtensions}      from './extensions';
import type {seedChanges}           from './seeds';
import type {readManifestChanges}   from './manifestChanges';
import type {workingUses}           from './uses';
import type {From}                  from './context';

export type PeerDecisionsInput =
  From<typeof readSourceDelta, `indexB`>
  & From<typeof followExtensions, `extend` | `entryByKeyExtB`>
  & From<typeof seedChanges, `lookupB` | `userChanges`>
  & From<typeof readManifestChanges, `descriptorFor`>
  & From<typeof workingUses,
    `addSeed` | `chainOf` | `containersB` | `entryByResolutionB` | `foldersOfIdentA` | `getUses` | `hasRegularUse` |
    `hostOf` | `hostsAOf` | `indexUse` | `listsDep` | `passesThrough` | `rec` | `usesB`>;

// Peer decisions: who reads a name's folders for a peer, the peers of a folder's package, and providers that
// change
export function peerDecisions(input: PeerDecisionsInput) {
  const {
    addSeed, chainOf, containersB, descriptorFor, entryByKeyExtB, entryByResolutionB, extend, foldersOfIdentA, getUses,
    hasRegularUse, hostOf, hostsAOf, indexB, indexUse, listsDep, lookupB, passesThrough, rec, userChanges, usesB,
  } = input;
  // name -> names whose uses read its folders for a peer decision: placed again when it moves
  const peerUsers = new Map<string, Set<string>>();
  // graph.ts writes `t` (the user passes the peer on) only where the peer is provided to the user (its node has
  // it as a dependency, so a peer use of it in that folder); a declared peer nobody provides is `-`, `n|-1|-`:
  // hoist.ts has nothing to compare. For a user tree A has in that folder, unchanged, its peer uses say which
  const peerUseIndex = new Map<string, {arr: Array<Use>, n: number, users: Map<string, Set<string>>}>();
  const hasPeerUse = (p: string, c: string, u: string) => {
    const arr = getUses(p);
    let ix = peerUseIndex.get(p);
    if (ix === undefined || ix.arr !== arr || ix.n > arr.length) {
      ix = {arr, n: 0, users: new Map()};
      peerUseIndex.set(p, ix);
    }
    for (; ix.n < arr.length; ix.n++)
      if (arr[ix.n].peer)
        indexUse(ix.users, arr[ix.n]);
    return ix.users.get(c)?.has(u) ?? false;
  };
  // the names whose peer decisions read a peer use of p (user u in folder c) through unprovidedPeer, and
  // the answer they got. A use of an unchanged user that left its folder in an earlier round and is back loses its
  // peer uses until the peer's name is placed again (they are rebuilt from templates then), so a decision made in
  // between reads `n|-1|-` where tree A, and B, have the peer passed on; when the peer use comes back the
  // decision is made again (@swc-node/register in @post-office/message-template-contracts, re-versioned at B:
  // @atlassian/vindicated below it is placed one round after the package, the register a round later, and
  // @swc-node/core was placed before @swc/core rebuilt the register's peer use, so it went to the root)
  const peerUseWatch = new Map<string, Map<string, {c: string, u: string, had: boolean, names: Set<string>}>>();
  // A folder that holds the user only at B has no peer uses from tree A. Yarn's node there has the peer as a
  // dependency only when a user of that folder gives it one: when every regular use that resolves to the folder
  // neither lists the peer nor passes it on, nothing is passed on (storybook 8.6.18 moves to platform/node_modules
  // for a workspace without prettier, and its @storybook/core hoists to the root past platform's prettier)
  const unprovidedAtB = (c: string, u: string, p: string, alias: string) => {
    const hosts = hostOf(alias);
    let seen = false;
    for (const y of getUses(alias)) {
      if (y.peer || y.i !== u)
        continue;
      let at: string | null = null;
      for (const h of chainOf(y.c)) {
        const i = hosts.get(h);
        if (i !== undefined) {
          at = i === u ? h : null;
          break;
        }
      }
      if (at === null || folderOf(at, alias) !== c)
        continue;
      if (listsDep(y.c, y.u, p) || !containersB.get(y.c)?.[2] && passesThrough(y.u, p))
        return false;
      seen = true;
    }
    return seen;
  };
  const unprovidedPeer = (c: string, u: string, p: string, forName?: string) => {
    if (userChanges.has(u))
      return false;
    const alias = aliasOfContainer(c);
    if (alias === null)
      return false;
    if (!foldersOfIdentA(alias, u).some(([f]) => f === c)) {
      if (!unprovidedAtB(c, u, p, alias))
        return false;
      ruleHit(`peer-unprovided-new-folder`, p);
      return true;
    }
    const had = hasPeerUse(p, c, u);
    if (forName !== undefined) {
      let m = peerUseWatch.get(p);
      if (!m)
        peerUseWatch.set(p, m = new Map());
      const key = `${c}\u0000${u}`;
      let w = m.get(key);
      if (!w)
        m.set(key, w = {c, u, had, names: new Set()});
      w.had = had;
      w.names.add(forName);
    }
    if (had)
      return false;
    ruleHit(`peer-unprovided-not-passed`, p);
    return true;
  };
  // A folder holds a name through its package's own node too: a package that depends on itself under its own name
  // (a self reference, `self` use) while its folder carries another name (webpack under `webpack-5`). graph.ts
  // holdsAt counts that slot as the name's holder, though it makes no folder: a peer on that name resolves to the
  // package itself there (terser-webpack-plugin 5 under studio's webpack-5, 0814-00+c428)
  const holdsAtB = (hosts: Map<string, string>, c: string, p: string) => {
    const h = hosts.get(c);
    if (h !== undefined)
      return h;
    if (containersB.get(c)?.[2])
      return undefined;
    const self = ((usesB.get(p) ?? rec(p)?.uses ?? []) as Array<Use>).find(y => y.self && !y.peer && y.c === c)?.i;
    if (self !== undefined)
      ruleHit(`peer-self-held`, p);
    return self;
  };
  const peerSpecFor = (c: string, u: string, pn: Array<string>, forName?: string) => {
    const pr: Record<string, string> = {};
    for (const p of pn) {
      // a peer that is still to be placed: decide from its folders now, decide again once it moves
      if (forName !== undefined) {
        let w = peerUsers.get(p);
        if (!w) {
          w = new Set();
          peerUsers.set(p, w);
        }
        w.add(forName);
      }
      if (!containersB.get(c)?.[2] && passesThrough(u, p) && unprovidedPeer(c, u, p, forName)) {
        pr[p] = `n|-1|-`;
        continue;
      }
      if (!containersB.get(c)?.[2] && passesThrough(u, p)) {
        // defer to the first folder up whose package does not pass the peer on either
        const chain = chainOf(c);
        const hosts = hostOf(p);
        pr[p] = `t|-1|-`;
        for (let j = 1; j < chain.length; j++) {
          const info = containersB.get(chain[j])!;
          const ident = info[2] ? null : devirt(info[1][0] ?? ``);
          if (ident !== null && passesThrough(ident, p) && !unprovidedPeer(chain[j], ident, p, forName))
            continue;
          const h = holdsAtB(hosts, chain[j], p);
          // as the bake writes it (graph.ts): the folder that does not pass the peer on, holding it or not
          pr[p] = `t|${j}|${h ?? `-`}`;
          break;
        }
        continue;
      }
      if (!listsDep(c, u, p)) {
        pr[p] = `n|-1|-`;
        continue;
      }
      const chain = chainOf(c);
      const hosts = hostOf(p);
      pr[p] = `n|-1|-`;
      for (let j = 0; j < chain.length; j++) {
        const h = holdsAtB(hosts, chain[j], p);
        if (h) {
          pr[p] = `n|${j}|${h}`;
          break;
        }
      }
    }
    return pr;
  };
  // A use's record of how far tree A's peer check passed (`ph`) is about to go: `peer`, one of its target's peers,
  // moved where the check sees it. Where the record lies above the folder that decides the peer (a `t` decision,
  // tree A's or the one made again here: the first folder up that does not pass the peer on), and at A that folder
  // held another ident of the peer than the folder the target landed in, the folder chain cannot explain tree A's
  // pass: hoist.ts checks a shared node's peers along the first path it walks to it, and the bake's record of the
  // decision comes from the first node merged into the folder (adminhub g1116-12+6h-admi: post-office's
  // @apollo/client instance, also reached through workspaces that list it as `root:*` and not graphql; Yarn
  // hoists its graphql-tag to the root past post-office's graphql 16.12.0, tree A records `n|-1|-` and the
  // decision made again from the folder chain is post-office's). Without the record the placer checks along the
  // folder chain and refuses what Yarn lets through: stop
  const stopIfPassedPastOther = (x: Use, name: string, peer: string, specs: Array<string | undefined>) => {
    if (x.ph === undefined)
      return;
    const chain = chainOf(x.c);
    const top = chain.indexOf(x.ph);
    if (top < 0)
      return;
    const hostsA = hostsAOf(peer);
    for (const spec of specs) {
      if (spec === undefined)
        continue;
      const [kind, js] = spec.split(`|`);
      const j = Number(js);
      if (kind !== `t` || j < 0 || top <= j)
        continue;
      const held = hostsA.get(chain[j]);
      const atTop = hostsA.get(chain[top]);
      if (held !== undefined && atTop !== held) {
        throw new Guard(`${name}: tree A's peer check of ${x.u} at ${x.c || `<root>`} (${peer}) passed up to ${x.ph || `<root>`}, past ${chain[j] || `<root>`}'s ${held} (${atTop ?? `none`} there), and ${peer} moves`);
      }
    }
  };
  const peersOfIdent = (name: string, ident: string, entry: LockEntry | null) => {
    const known = getUses(name).find(y => y.i === ident && !y.peer);
    if (known)
      return known.pn ?? [];
    return entry ? peersOf(entry) : [];
  };
  // The peer names of the package in a folder, provided or not (hoist.ts "cannot shadow peer"): those of a
  // use that resolves to its ident, else its lockfile entry at B
  const peerNamesMemo = new Map<string, Array<string> | undefined>();
  const peerNamesOfContainer = (c: string) => {
    const info = containersB.get(c);
    const alias = aliasOfContainer(c);
    if (!info || info[2] || alias === null || info[1].length === 0)
      return undefined;
    const ident = devirt(info[1][0]);
    const key = `${alias}\u0000${ident}`;
    if (peerNamesMemo.has(key))
      return peerNamesMemo.get(key);
    // a use of the ident without `pn` means a package without peers
    const known = getUses(alias).find(y => y.i === ident && !y.peer) ?? rec(alias)?.uses.find(y => y.i === ident && !y.peer);
    let out = known?.pn;
    if (!known) {
      const e = entryByResolutionB(ident);
      if (e) {
        const pn = peersOf(e);
        out = pn.length > 0 ? pn : undefined;
      }
    }
    peerNamesMemo.set(key, out);
    return out;
  };
  // `oldEntry`: the use was given `use.i` just now (a retarget or re-resolution) and still carries the peer names
  // of its old target, so it is never its own source. With no other use of the new ident, those old names stand
  // only while the declared peers are the same (they are the bake's, which Yarn may have cut down); otherwise the
  // new entry's: @monaco-editor/loader 1.4.0 peers on monaco-editor, 1.7.0 has no peers (1004-12+24h, 1005-00)
  const peerRefresh = new Map<string, Set<string>>();
  // A package that lists a peer of its own dependency is where that peer comes from (Project.ts
  // resolvePeerDependencies takes it from the parent). When a use is retargeted to it, the folder it lands in can be
  // the old target's, whose dependency's folders below keep tree A's peer uses: where the old target also depended on
  // that package and gave the peer as another ident, they are built again from the peer decisions of the uses
  // resolving there, as for a changed provider (providerChanged) (g0921-04: the root's @storybook/test-runner 0.17.0
  // -> 0.23.0 takes @swc/core 1.15.3, and its @swc/jest 0.2.39 kept tree A's peer use of 1.11.22)
  const followUserPeers = (entry: LockEntry, oldEntry: LockEntry) => {
    const deps = Object.entries(entry.dependencies);
    if (deps.length === 0)
      return;
    const identOf = (e: LockEntry, dn: string) => {
      const range = e.dependencies[dn];
      return range === undefined ? undefined : lookupB(descriptorFor(null, dn, range, e.resolution))?.resolution;
    };
    // what the old target got in tree A (its uses there)
    const identOfA = (dn: string) => {
      const l = new Set(((rec(dn)?.uses ?? []) as Array<Use>).filter(y => !y.peer && y.u === oldEntry.resolution).map(y => y.i));
      return l.size === 1 ? [...l][0] : undefined;
    };
    for (const [dn] of deps) {
      if (oldEntry.dependencies[dn] === undefined)
        continue;
      const m = identOf(entry, dn);
      if (m === undefined || m !== identOfA(dn) || userChanges.has(m) || m.includes(`@workspace:`))
        continue;
      const e = lookupB(descriptorFor(null, dn, entry.dependencies[dn], entry.resolution))!;
      for (const p of peersOfIdent(dn, m, e)) {
        if (entry.dependencies[p] === undefined || oldEntry.dependencies[p] === undefined)
          continue;
        const now = identOf(entry, p);
        if (now !== undefined && now === identOfA(p))
          continue;
        let s = peerRefresh.get(m);
        if (!s)
          peerRefresh.set(m, s = new Set());
        if (!s.has(p)) {
          s.add(p);
          addSeed(p);
          ruleHit(`peer-follows-new-user`, p);
        }
      }
    }
  };
  const withPeers = (use: Use, name: string, entry: LockEntry | null, oldEntry?: LockEntry | null) => {
    if (entry && oldEntry)
      followUserPeers(entry, oldEntry);
    let pn: Array<string>;
    if (oldEntry === undefined) {
      pn = peersOfIdent(name, use.i, entry);
    } else {
      const other = getUses(name).find(y => y !== use && y.i === use.i && !y.peer);
      const fresh = entry ? peersOf(entry) : [];
      if (other)
        pn = other.pn ?? [];
      else if (oldEntry !== null && entry !== null && JSON.stringify(peersOf(oldEntry)) === JSON.stringify(fresh))
        pn = use.pn ?? [];
      else
        pn = fresh;
    }
    if (pn.length > 0) {
      use.pn = pn;
      use.pr = peerSpecFor(use.c, use.u, pn, name);
    } else {
      use.pn = undefined;
      use.pr = undefined;
    }
    return use;
  };
  // Unchanged packages whose peer uses of some names are built again from the peer decisions of the uses
  // resolving to their folders, as a changed package's are (peerIdentsAt): ident -> peer names
  // A user's own dependency on `p` changed (a workspace's manifest edit, or its `root:` follow): Yarn resolves the
  // peer `p` of each package the user depends on from the user's own dependency (Project.ts
  // resolvePeerDependencies), and hoist.ts counts that package as a peer dependent of what it gets
  // (buildPreferenceMap). The packages are unchanged, so their peer uses would stay as tree A has them: their
  // peer decisions on `p` are made again, and their peer uses of `p` follow (0723-00+c2: confluence drops
  // @swc/core 1.15.32, the peer use of its terser-webpack-plugin goes, and the root's @swc/core flips to 1.11.22;
  // 0804-12+c309: confluence takes 1.15.47, and the peer use moves to it)
  // (entryByKeyExtB's entries do not change once extended)
  const depEntriesOf = new WeakMap<LockEntry, Array<[string, string]>>();
  const providerChanged = (c: string, u: string, p: string) => {
    // what the user gave in tree A and gives at B: its own dependency's ident, `-` for none (the same: nothing
    // changes for the packages it depends on)
    const gave = (rec(p)?.uses ?? []).find(y => !y.peer && y.c === c && y.u === u)?.i ?? `-`;
    const gives = getUses(p).find(y => !y.peer && y.c === c && y.u === u)?.i ?? `-`;
    if (gave === gives)
      return;
    // the user's dependencies (its workspace entry at B lists them) with a peer use of `p` in tree A; when the
    // user did not depend on `p` in tree A, those whose lockfile entries at B declare it. Else every name with a
    // peer use of `p` in tree A
    const peerUsersA = new Set<string>();
    for (const y of getUses(p)) {
      if (!y.peer)
        continue;
      const m = aliasOfContainer(y.c);
      if (m !== null && m !== p)
        peerUsersA.add(m);
    }
    const names = new Set<string>();
    const own = containersB.get(c)?.[2] ? entryByKeyExtB(u.replace(`$wsroot$@`, `@`)) : null;
    if (own) {
      const added = gave === `-`;
      let ownDeps = depEntriesOf.get(own);
      if (!ownDeps)
        depEntriesOf.set(own, ownDeps = Object.entries(own.dependencies));
      for (const [m, range] of ownDeps) {
        if (m === p)
          continue;
        if (peerUsersA.has(m)) {
          names.add(m);
        } else if (added) {
          const e = lookupB(descriptorFor(c, m, range, u));
          if (e && peersOf(e).includes(p))
            names.add(m);
        }
      }
    } else {
      for (const m of peerUsersA)
        names.add(m);
    }
    for (const m of names) {
      if (!hasRegularUse(m, c, u))
        continue;
      for (const z of getUses(m)) {
        if (z.peer || z.c !== c || z.u !== u || !z.pn?.includes(p))
          continue;
        if (!containersB.get(c)?.[2] && passesThrough(u, p))
          throw new Guard(`${z.i} under ${c || `<root>`}: its user passes its peer ${p} on, and the user's own dependency on it changes`);
        // the instance gets what tree A's decision says it got (a workspace that lists the peer it already
        // took from its parent, as the same version): nothing changes
        if ((z.pr?.[p]?.split(`|`)[2] ?? `-`) === gives)
          continue;
        // (not registered as a decider of `p`: once `p` moves, the peer use this rebuilds below a moved folder
        // has `m` decide again, as for any unchanged package)
        const before = z.pr?.[p];
        z.pr = peerSpecFor(z.c, z.u, z.pn);
        let s = peerRefresh.get(z.i);
        if (!s) {
          s = new Set();
          peerRefresh.set(z.i, s);
        }
        s.add(p);
        ruleHit(`peer-follows-provider`, p);
        if (z.pr[p] !== before)
          addSeed(m);
      }
    }
  };
  return {
    peerUsers, hasPeerUse, peerUseWatch, peerSpecFor, stopIfPassedPastOther, peersOfIdent, peerNamesOfContainer,
    withPeers, peerRefresh, providerChanged, followUserPeers,
  };
}
