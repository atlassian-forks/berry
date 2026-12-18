import {StateNameRecord, StateContainer, nameOfIdent} from '../state';
import {Use, mkUse, Guard, LockEntry}                 from './common';
import {hoisterIdentOf}                               from '../placer';
import {entryStartAt, parseEntry, peersOf}            from './lockfile';
import type {readSourceDelta}                         from './sourceDelta';
import type {openState}                               from './stateFile';
import type {followExtensions}                        from './extensions';
import type {seedChanges}                             from './seeds';
import type {Base, From}                              from './context';

export type WorkingUsesInput =
  Base<`counts`>
  & From<typeof readSourceDelta, `changedEntriesB` | `lockB`>
  & From<typeof openState, `state`>
  & From<typeof followExtensions, `extend`>
  & From<typeof seedChanges, `userChanges`>;

// The working uses of each name at B, tree A's folders and hosts, container chains and dependency templates
export function workingUses(input: WorkingUsesInput) {
  const {changedEntriesB, counts, extend, lockB, state, userChanges} = input;
  const records = new Map<string, StateNameRecord | null>();
  const rec = (name: string) => {
    if (!records.has(name))
      records.set(name, state.get<StateNameRecord>(name));
    return records.get(name)!;
  };

  // Packages whose resolved dependencies change: Yarn's build hash of every workspace reaching one changes
  const changedUsers = new Set<string>();
  const noteUser = (ident: string) => changedUsers.add(ident.replace(`$wsroot$@`, `@`));

  // Working uses per name, keyed by user ident (templates) or by folder (fixed users)
  const S = new Set<string>();
  const usesB = new Map<string, Array<Use>>();
  const containersB = new Map<string, StateContainer>();
  // folders new at B (or holding another package than in tree A): their `locs` is only the package's ident
  const newFolders = new Set<string>();
  const getUses = (name: string) => {
    let u = usesB.get(name);
    if (!u) {
      const r = rec(name);
      u = r ? (r.uses as Array<Use>).map(mkUse) : [];
      if (r)
        state.mergeContainers(r, containersB);
      usesB.set(name, u);
    }
    return u;
  };
  const addSeed = (name: string) => {
    if (S.has(name))
      return;
    S.add(name);
    const r = rec(name);
    if (r?.unsupported && !r.hist)
      throw new Guard(`${name}: the bake self-check could not reproduce it (${r.unsupported})`, `self-check-${r.unsupportedSubcase ?? `unrecorded`}`);
    getUses(name);
  };

  const placed = new Map<string, Map<string, string>>(); // name -> container -> ident
  // tree A's uses of a name, as `user\0folder`
  const usedAtAMemo = new Map<string, Set<string>>();
  const usedAtA = (name: string): Set<string> => {
    let m = usedAtAMemo.get(name);
    if (!m) {
      m = new Set((rec(name)?.uses ?? []).map(x => `${x.u}\u0000${x.c}`));
      usedAtAMemo.set(name, m);
    }
    return m;
  };
  // tree A's folders of a name, per ident: [folder, host]
  const foldersByIdentA = new Map<string, Map<string, Array<[string, string]>>>();
  const foldersOfIdentA = (name: string, ident: string): Array<[string, string]> => {
    let m = foldersByIdentA.get(name);
    if (!m) {
      m = new Map();
      for (const f of rec(name)?.folders ?? []) {
        let l = m.get(f.i);
        if (!l) {
          l = [];
          m.set(f.i, l);
        }
        l.push([f.f, f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``)]);
      }
      foldersByIdentA.set(name, m);
    }
    return m.get(ident) ?? [];
  };
  const oldHosts = new Map<string, Map<string, string>>();
  // tree A's folders of a name, by container
  const hostsAOf = (name: string) => {
    if (!oldHosts.has(name)) {
      const r = rec(name);
      const m = new Map<string, string>();
      for (const f of r?.folders ?? []) {
        const host = f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
        m.set(host, f.i);
      }
      oldHosts.set(name, m);
    }
    return oldHosts.get(name)!;
  };
  const hostOf = (name: string) => placed.get(name) ?? hostsAOf(name);
  // set once placement starts: from then on a container's record is only ever added, so its chain is fixed
  let chainCache: Map<string, {chain: Array<string>, ws: boolean, locs?: Array<string>}> | null = null;
  const fixChains = () => {
    chainCache = new Map();
  };
  const cachedChain = (c: string) => chainCache?.get(c);
  const chainOf = (c: string): Array<string> => chainInfoOf(c).chain;
  /** the chain of folders from c up, and whether c is a workspace folder */
  const chainInfoOf = (c: string): {chain: Array<string>, ws: boolean, locs?: Array<string>} => {
    const cached = chainCache?.get(c);
    if (cached !== undefined)
      return cached;
    if (chainCache) {
      // built on the parent's cached chain: every chain then holds one string object per folder, which the
      // placer's maps compare by identity
      const info = containersB.get(c);
      if (!info)
        throw new Guard(`no container record for ${c}`, `no-container-record-cached`);
      const chain = info[0] === null ? [c] : [c, ...chainInfoOf(info[0]).chain];
      const res = {chain, ws: !!info[2], locs: info[1]};
      chainCache.set(c, res);
      return res;
    }
    const out: Array<string> = [];
    let cur: string | null = c;
    while (cur !== null) {
      out.push(cur);
      const info = containersB.get(cur);
      if (!info)
        throw new Guard(`no container record for ${cur}`, `no-container-record-uncached`);
      cur = info[0];
    }
    const res = {chain: out, ws: !!containersB.get(c)![2]};
    chainCache?.set(c, res);
    return res;
  };

  const peerTemplates = new Map<string, Array<string>>();
  // Peer decisions for a use whose target has peers (see graph.ts `pr`): `n|j|ident`
  // where chain[j] is the first folder from the user up that holds the peer
  const depTemplates = new Map<string, Array<{name: string, descriptor: string, ident: string, pn?: Array<string>}>>();
  // folder and user of every regular use of a name, for listsDep on workspace folders (a scan of every use
  // per peer was the seeds stage's hot loop: react has ~11k uses). A uses array is only ever appended to or
  // replaced whole (usesB.set), and a use's c, u and peer never change, so the index follows the array it
  // was built from and takes in what was appended since
  const regularUseIndex = new Map<string, {arr: Array<Use>, n: number, users: Map<string, Set<string>>}>();
  const indexUse = (users: Map<string, Set<string>>, y: Use) => {
    let s = users.get(y.c);
    if (s === undefined) {
      s = new Set();
      users.set(y.c, s);
    }
    s.add(y.u);
  };
  const hasRegularUse = (p: string, c: string, u: string) => {
    const arr = getUses(p);
    let ix = regularUseIndex.get(p);
    if (ix === undefined || ix.arr !== arr || ix.n > arr.length) {
      ix = {arr, n: 0, users: new Map()};
      regularUseIndex.set(p, ix);
    }
    for (; ix.n < arr.length; ix.n++)
      if (!arr[ix.n].peer)
        indexUse(ix.users, arr[ix.n]);
    return ix.users.get(c)?.has(u) ?? false;
  };
  // usesB.set(name, to) where to's first `base` uses are some of `from`'s, in order (a filter), and the rest
  // are appended: the index of `from` moves over to `to` without the folder and user pairs no kept use has
  const replaceUses = (name: string, from: Array<Use>, to: Array<Use>, base: number) => {
    const ix = regularUseIndex.get(name);
    if (ix !== undefined && ix.arr === from && ix.n <= from.length) {
      for (; ix.n < from.length; ix.n++)
        if (!from[ix.n].peer)
          indexUse(ix.users, from[ix.n]);
      const gone: Array<Use> = [];
      let j = 0;
      for (const y of from) {
        if (j < base && to[j] === y)
          j++;
        else if (!y.peer)
          gone.push(y);
      }
      if (j === base && gone.length <= 16) {
        for (const g of gone) {
          let held = false;
          for (let k = 0; k < base && !held; k++)
            held = !to[k].peer && to[k].c === g.c && to[k].u === g.u;
          if (!held)
            ix.users.get(g.c)?.delete(g.u);
        }
        ix.arr = to;
        ix.n = base;
      } else {
        regularUseIndex.delete(name);
      }
    }
    usesB.set(name, to);
  };
  const listsDep = (c: string, u: string, p: string) => {
    // a package lists itself (its node's self dependency): a peer on its own name resolves to it, as the bake has it
    if (!containersB.get(c)?.[2] && p === nameOfIdent(u))
      return true;
    if (containersB.get(c)?.[2])
      return hasRegularUse(p, c, u);
    const tpl = depTemplates.get(u);
    if (tpl)
      return tpl.some(d => d.name === p);
    return (rec(nameOfIdent(u))?.deps[u] ?? []).includes(p);
  };
  // B's lockfile entry of a resolution: a changed entry, else B's lockfile, indexed on first use
  let resIndex: Map<string, number> | null = null;
  const entryByResolutionB = (res: string): LockEntry | null => {
    for (const e of changedEntriesB.values())
      if (e.resolution === res)
        return e;
    if (resIndex === null) {
      counts.resIndexBuilds = 1;
      resIndex = new Map();
      const needle = Buffer.from(`\n  resolution: "`);
      for (let at = lockB.indexOf(needle); at >= 0; at = lockB.indexOf(needle, at + 1)) {
        const end = lockB.indexOf(34, at + needle.length);
        const raw = lockB.toString(`utf8`, at + needle.length, end);
        resIndex.set(raw, at + 1);
        // users name a patched package by its hoister ident (the patch cut down to its selector)
        const cut = hoisterIdentOf(raw);
        if (cut !== raw && !resIndex.has(cut))
          resIndex.set(cut, at + 1);
      }
    }
    const at = resIndex.get(res);
    if (at === undefined)
      return null;
    const start = entryStartAt(lockB, at);
    return start >= 0 ? extend(parseEntry(lockB, start).entry) : null;
  };
  // the peers an ident passes on, from tree A's record of its name (records are never changed)
  const passedPeers = new Map<string, Array<string> | undefined>();
  const passesThrough = (u: string, p: string) => {
    let pn = passedPeers.get(u);
    if (pn === undefined && !passedPeers.has(u)) {
      pn = rec(nameOfIdent(u))?.uses.find(y => y.i === u && y.pn)?.pn;
      passedPeers.set(u, pn);
    }
    if (pn)
      return pn.includes(p);
    // a package new at B: the peer names of its lockfile entry with the package extensions applied (not its working
    // uses, which may not be built yet when this decides)
    const e = userChanges.get(u)?.to ?? entryByResolutionB(u);
    return !!e && peersOf(e).includes(p);
  };
  // Where Yarn's first-round walk from container c meets n@ident: recorded at the bake for what A has;
  // a package new at B is met while its first user's dependencies are walked, so inside that user's window
  // (recursively for users that are new too). [first, end] or a derived (lo, hi] window; null when unknown
  // [first, end] of n@ident in Yarn's first-round walk from c, as the bake recorded it (the root's from `pref`)
  // a package's node at B or at A: each dependency name and the package it resolves to, and its peer names
  // (a changed or new package from B's lockfile, else tree A's records)
  const nodeDeps = (alias: string, ident: string, atB: boolean): {deps: Map<string, string>, peers: Array<string>} | null => {
    const tpl = atB ? depTemplates.get(ident) : undefined;
    if (tpl)
      return {deps: new Map(tpl.map(d => [d.name, d.ident])), peers: [...(peerTemplates.get(ident) ?? [])]};
    const names = rec(alias)?.deps[ident];
    if (!names)
      return null;
    const deps = new Map<string, string>();
    const peers: Array<string> = [];
    for (const dn of names) {
      const uses = rec(dn)?.uses.filter(y => y.u === ident) ?? [];
      const regular = uses.find(y => !y.peer);
      if (regular)
        deps.set(dn, regular.i);
      else if (uses.length > 0)
        peers.push(dn);
    }
    return {deps, peers};
  };
  return {
    rec, changedUsers, noteUser, S, usesB, containersB, newFolders, getUses, addSeed, placed, usedAtA, foldersOfIdentA,
    oldHosts, hostsAOf, hostOf, fixChains, cachedChain, chainOf, chainInfoOf, peerTemplates, depTemplates, indexUse,
    hasRegularUse, replaceUses, listsDep, entryByResolutionB, passesThrough, nodeDeps,
  };
}
