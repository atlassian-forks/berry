import path                   from 'path';
import {gitAsync, catFiles}   from './git';
import {nameOfIdent}          from '../state';
import {ruleHit}              from '../rules';
import {folderOf}             from '../placer';
import {Guard, identOfPeerSpec} from './common';
import type {Use}             from './common';
import type {readChanges}     from './changedFiles';
import type {openState}       from './stateFile';
import type {seedChanges}     from './seeds';
import type {workingUses}     from './uses';
import type {aliasSelfCopies} from './aliases';
import type {Base, From}      from './context';

export type PeerIdentsInput =
  Base<`cwd`>
  & From<typeof readChanges, `a` | `b`>
  & From<typeof openState, `state`>
  & From<typeof seedChanges, `wsAdded`>
  & From<typeof workingUses,
    `chainOf` | `containersB` | `getUses` | `hasRegularUse` | `hostOf` | `hostsAOf` | `passesThrough` | `rec`>
  & From<typeof aliasSelfCopies, `aliasNamesOf`>;

// Workspace bin reads for the tree delta (run while names are placed), and the peers a package gets in a
// folder
export function peerIdents(input: PeerIdentsInput) {
  const {
    a, aliasNamesOf, b, chainOf, containersB, cwd, getUses, hasRegularUse, hostOf, hostsAOf, passesThrough, rec, state,
    wsAdded,
  } = input;
  // The tree delta's git reads (workspace bin targets that changed, added workspaces' manifests) depend on
  // neither placement nor its results: they run while names are placed
  const wsBins = state.get<Array<{path: string, name: string, bins: Record<string, string>}>>(`\u0000wsbins`);
  const wsBinTargets = new Map<string, Array<{path: string, name: string, bin: string}>>();
  for (const w of wsBins ?? []) {
    for (const [bin, value] of Object.entries(w.bins)) {
      const t = path.posix.normalize(path.posix.join(w.path || `.`, value));
      let l = wsBinTargets.get(t);
      if (!l)
        wsBinTargets.set(t, l = []);
      l.push({path: w.path, name: w.name, bin});
    }
  }
  const wsBinTargetsMovedP = wsBins !== null && wsBins.length > 0 ? gitAsync(cwd, [`diff`, `--no-renames`, `--name-only`, `-z`, a, b, `--`, ...wsBinTargets.keys()]) : null;
  // (one that cannot be read is skipped, as before)
  const wsAddedManifestsP = catFiles(cwd, wsAdded.map(w => `${b}:${w.path ? `${w.path}/` : ``}package.json`)).catch(() => wsAdded.map(() => null));

  const keyNames = new Map<string, Array<string>>();
  // The peers a changed package gets in a folder: each merged instance's parent's (graph.ts records a peer use
  // per distinct ident across the folder's instances), which the uses resolving to the folder record in `pr`
  // (`n|j|ident` or `t|j|ident`, ident `-` for none); failing that, the old version's peer uses in the same
  // folder. Empty when there is none (no peer edge, so no use)
  // the folders holding a user, under its own name and every alias the lockfile installs it as
  // (`string-width-cjs@npm:string-width@^4.2.0` puts string-width in node_modules/string-width-cjs)
  const userHostsOf = (u: string) => {
    const userNames = new Set([nameOfIdent(u), ...(keyNames.get(u) ?? []), ...aliasNamesOf(nameOfIdent(u))]);
    const userHosts: Array<[string, string]> = [];
    for (const n of userNames)
      for (const [host, ident] of hostOf(n))
        if (ident === u)
          userHosts.push([host, n]);
    return userHosts;
  };
  // A peer decision's ident for peer-from-uses-below (identOfPeerSpec), null when not known; `atA` reads it on tree A's
  // folders (tree A's uses)
  const peerOfSpec = (y: Use, p: string, atA = false): string | null => {
    const held = atA ? hostsAOf(p) : hostOf(p);
    const selfUses = (atA ? rec(p)?.uses ?? [] : getUses(p)) as Array<Use>;
    return identOfPeerSpec(y.pr?.[p], () => chainOf(y.c), held, c => selfUses.some(z => z.self && !z.peer && z.c === c)) ?? null;
  };
  // Whether a folder no use resolves to stands as in tree A. Yarn lifts a nested instance past a copy whose peers it
  // does not share, so the folder stays (with the instance it had) only while that sharing is unchanged: it held the
  // same package in tree A, the uses of it at or below the host are the same users with the same peer names and
  // resolve through the same folders, and for each peer the uses that agree, and those that have none, are the same
  // ones (a peer they all agree on may change). 1500092067f4 -> 1e9d49dc33f3: a workspace under platform gets
  // platform's @babel/core, and its gatsby-plugin-image leaves the root for platform's folder
  const liftedAsInTreeA = (host: string, hostName: string, u: string, folder: string): boolean => {
    const r = rec(hostName);
    if (!r || !r.folders.some(f => f.f === folder && f.i === u))
      return false;
    const hostsA = new Set(r.folders.map(f => f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``)));
    const hostsB = hostOf(hostName);
    const side = (uses: Array<Use>, has: (c: string) => boolean, atA: boolean) => {
      const out = new Map<string, {at: string, peers: Map<string, string>}>();
      for (const y of uses) {
        if (y.peer || y.i !== u)
          continue;
        let chain: Array<string>;
        try {
          chain = chainOf(y.c);
        } catch {
          return null;
        }
        if (!chain.includes(host))
          continue;
        const at = chain.find(has);
        if (at === undefined || at === host)
          return null;
        const peers = new Map<string, string>();
        for (const n of y.pn ?? []) {
          const i = peerOfSpec(y, n, atA);
          if (i === null)
            return null;
          peers.set(n, i);
        }
        out.set(`${y.c}\u0000${y.u}`, {at, peers});
      }
      return out;
    };
    const a = side(r.uses as Array<Use>, c => hostsA.has(c), true);
    const b = side(getUses(hostName), c => hostsB.has(c), false);
    if (!a || !b || a.size === 0 || a.size !== b.size)
      return false;
    const names = new Set<string>();
    for (const [k, x] of a) {
      const w = b.get(k);
      if (!w || w.at !== x.at || w.peers.size !== x.peers.size)
        return false;
      for (const n of x.peers.keys()) {
        if (!w.peers.has(n))
          return false;
        names.add(n);
      }
    }
    for (const n of names) {
      const valuesA = new Set([...a.values()].map(x => x.peers.get(n)!));
      const valuesB = new Set([...b.values()].map(x => x.peers.get(n)!));
      if (valuesA.size === 1 && valuesB.size === 1)
        continue;
      const toB = new Map<string, string>();
      const toA = new Map<string, string>();
      for (const [k, x] of a) {
        const va = x.peers.get(n)!;
        const vb = b.get(k)!.peers.get(n)!;
        if ((va === `-`) !== (vb === `-`) || (toB.get(va) ?? vb) !== vb || (toA.get(vb) ?? va) !== va)
          return false;
        toB.set(va, vb);
        toA.set(vb, va);
      }
    }
    return true;
  };
  // and the peer the folder takes is the one its host sees (Yarn lifts it only where its peer resolves the same)
  const seenFrom = (host: string, p: string, ident: string) => {
    const h = hostOf(p);
    const at = chainOf(host).find(c => h.has(c));
    return at !== undefined && h.get(at) === ident;
  };
  // The uses whose package the last placement of a name landed in each of its folders (placer `landed`; filled by
  // placement): name -> container -> those uses, `ghost` when a merged-away node's use landed there too
  const landedUses = new Map<string, Map<string, {uses: Array<Use>, ghost: boolean}>>();
  // A folder no use resolves to holds the instances hoist.ts lifted there from below (it lifts a nested workspace's
  // copy past a folder of the same ident with other peers): the folder's peer uses are those instances' peers, one
  // per distinct ident (graph.ts), none for an instance that has no peer edge. hoist.ts lifts an instance with a
  // provided peer only to a folder that sees that very peer node (getNodeHoistInfo), so the answer must be one ident,
  // the one its host sees. Null when the last placement landed none of them there, or one is not known
  const peerFromLanded = (host: string, hostName: string, u: string, p: string): Array<string> | null => {
    const l = landedUses.get(hostName)?.get(host);
    if (!l || l.ghost)
      return null;
    const found = new Set<string>();
    let any = false;
    for (const y of l.uses) {
      if (y.i !== u)
        continue;
      any = true;
      if (!y.pn?.includes(p))
        continue;
      const i = peerOfSpec(y, p);
      if (i === null)
        return null;
      if (i !== `-`)
        found.add(i);
    }
    if (!any || found.size > 1 || (found.size === 1 && !seenFrom(host, p, [...found][0])))
      return null;
    return [...found];
  };
  // The peers an unchanged package gets in a folder when a provider changed (providerChanged): as hoist.ts counts
  // peer dependents (buildPreferenceMap), from the dependency graph and not the folders, so each merged instance's
  // parent's own dependency on the peer, which does not move while the folders settle; a parent that passes the peer
  // on is decided further up (its use's `t|` decision). Null when one is not known
  const peerIdentsByParent = (host: string, hostName: string, u: string, p: string): Array<string> | null => {
    // what a use's instance gets: its parent's own dependency on the peer, or the parent's decision when it passes the
    // peer on (`-` none, null not known; `below`: read by peerOfSpec)
    const peerOf = (y: Use, below = false): string | null => {
      if (!y.pn?.includes(p))
        return `-`;
      if (!containersB.get(y.c)?.[2] && passesThrough(y.u, p)) {
        const spec = y.pr?.[p];
        return spec === undefined ? null : below ? peerOfSpec(y, p) : spec.split(`|`)[2];
      }
      if (!hasRegularUse(p, y.c, y.u))
        return `-`;
      return getUses(p).find(w => !w.peer && w.c === y.c && w.u === y.u)?.i ?? `-`;
    };
    const found = new Set<string>();
    const h = hostOf(hostName);
    let resolving = false;
    for (const y of getUses(hostName)) {
      if (y.peer || y.i !== u)
        continue;
      if (chainOf(y.c).find(c => h.has(c)) !== host)
        continue;
      resolving = true;
      const i = peerOf(y);
      if (i === null)
        return null;
      found.add(i);
    }
    // no use resolves to the folder: the uses at or below the host, when they agree (as peerIdentsAt)
    if (!resolving && liftedAsInTreeA(host, hostName, u, folderOf(host, hostName))) {
      for (const y of getUses(hostName)) {
        if (y.peer || y.i !== u || !chainOf(y.c).includes(host))
          continue;
        const i = peerOf(y, true);
        if (i === null)
          return [];
        found.add(i);
      }
      if (found.size !== 1 || (!found.has(`-`) && !seenFrom(host, p, [...found][0])))
        found.clear();
      else if (!found.has(`-`))
        ruleHit(`peer-from-uses-below`, p);
    }
    if (!resolving && found.size === 0) {
      const l = peerFromLanded(host, hostName, u, p);
      if (l !== null) {
        if (l.length > 0)
          ruleHit(`peer-from-landed`, p);
        return l;
      }
    }
    return [...found].filter(i => i !== `-`).sort();
  };
  const peerIdentsAt = (host: string, hostName: string, u: string, p: string, folder: string, final = false): Array<string> => {
    const found = new Set<string>();
    let unknown = false;
    for (const y of getUses(hostName)) {
      if (y.peer || y.i !== u)
        continue;
      const h = hostOf(hostName);
      const at = chainOf(y.c).find(c => h.has(c));
      if (at !== host)
        continue;
      // the instance this use makes has the peer only if its peer names list it (they differ per instance)
      if (!y.pn?.includes(p)) {
        found.add(`-`);
        continue;
      }
      const spec = y.pr?.[p];
      if (spec === undefined)
        unknown = true;
      else
        found.add(spec.split(`|`)[2]);
    }
    if (!unknown && found.size > 0)
      return [...found].filter(i => i !== `-`).sort();
    const uname = nameOfIdent(u);
    const old = (rec(p)?.uses ?? []).filter(y => y.peer && y.c === folder && nameOfIdent(y.u) === uname && y.u !== u);
    if (old.length > 0) {
      ruleHit(`peer-from-old-version`, p);
      return [...new Set(old.map(y => y.i))].sort();
    }
    // the old version in the same folder had the same peer and no peer use of it (not provided there): none now
    // either, when no use resolving to the folder says otherwise
    if (!unknown) {
      const oldIdent = (rec(hostName)?.folders ?? []).find(f => f.f === folder)?.i;
      const oldPn = oldIdent && oldIdent !== u && nameOfIdent(oldIdent) === uname ? (rec(hostName)?.uses ?? []).find(y => y.i === oldIdent && !y.peer)?.pn : undefined;
      if (oldPn?.includes(p)) {
        ruleHit(`peer-from-old-version`, p);
        return [];
      }
    }
    // No use resolves to the folder through the folders (Yarn's hoister can lift a nested workspace's copy past
    // the folder between them that holds the same package with other peers): the instance there comes from a use
    // at or below the host, so when every one of them agrees on the peer, that is its peer
    if (!unknown && liftedAsInTreeA(host, hostName, u, folder)) {
      const below = new Set<string>();
      let open = false;
      for (const y of getUses(hostName)) {
        if (y.peer || y.i !== u || !chainOf(y.c).includes(host))
          continue;
        if (!y.pn?.includes(p)) {
          below.add(`-`);
          continue;
        }
        const i = peerOfSpec(y, p);
        if (i === null)
          open = true;
        else
          below.add(i);
      }
      if (!open && below.size === 1 && (below.has(`-`) || seenFrom(host, p, [...below][0]))) {
        ruleHit(`peer-from-uses-below`, p);
        return [...below].filter(i => i !== `-`);
      }
    }
    // No use resolves to the folder: the instances the placement landed there
    if (!unknown) {
      const l = peerFromLanded(host, hostName, u, p);
      if (l !== null) {
        if (l.length > 0)
          ruleHit(`peer-from-landed`, p);
        return l;
      }
    }
    // mid-placement the folders can be between moves: decided again once they settle (checked at the end)
    if (!final)
      return [];
    throw new Guard(`${u} in ${folder}: cannot tell what its peer ${p} resolves to (${unknown ? `a resolving use has no peer decision` : `no use resolves to the folder`})`, `peer-ident-unknown`);
  };
  return {
    wsBins, wsBinTargets, wsBinTargetsMovedP, wsAddedManifestsP, keyNames, userHostsOf, peerIdentsByParent,
    peerIdentsAt, landedUses,
  };
}
