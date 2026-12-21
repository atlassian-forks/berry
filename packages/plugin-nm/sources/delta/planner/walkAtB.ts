import fs                                                                                                                                                                                                                                                                         from 'fs';
import {WalkGraph, WalkRecord, keyOf, descriptorOrder, Entry, insertAddedEntry, wsrootKey, nameOrder, aliasOfKey, sortedWorkspaceOrder, projectOrder, workspaceCwds, WalkKey, discoveryOrder, workspaceLikeKey, innerWorkspaces, walkFirst, NestedWalk, rootPeerCandidates, walkNested, identOfKey, WalkUsers, WalkWorkspace} from '../walk';
import {nameOfIdent, StateWorkspaceRecord}                                                                                                                                                                                                                                        from '../state';
import {Guard, LockEntry, Use, recordedInTreeA}                                                                                                                                                                                                                                   from './common';
import {ruleHit}                                                                                                                                                                                                                                                                  from '../rules';
import {entryStartAt, parseEntry, peersOf}                                                                                                                                                                                                                                        from './lockfile';
import {aliasOfContainer}                                                                                                                                                                                                                                                         from '../placer';
import type {readSourceDelta}                                                                                                                                                                                                                                                     from './sourceDelta';
import type {openState}                                                                                                                                                                                                                                                           from './stateFile';
import type {seedChanges}                                                                                                                                                                                                                                                         from './seeds';
import type {workingUses}                                                                                                                                                                                                                                                         from './uses';
import type {editWorkspaces}                                                                                                                                                                                                                                                      from './workspaceEdits';
import type {followExtensions}                                                                                                                                                                                                                                                    from './extensions';
import type {Base, From}                                                                                                                                                                                                                                                          from './context';

export type WalkAtBInput =
  Base<`counts` | `lap` | `timings`>
  & From<typeof readSourceDelta, `changedEntriesB` | `lockB` | `manifests`>
  & From<typeof openState, `state`>
  & From<typeof seedChanges, `userChanges` | `wsAdded` | `wsRemoved`>
  & From<typeof workingUses, `S` | `addSeed` | `containersB` | `depTemplates` | `entryByResolutionB` | `hostOf` | `rec` | `usesB` | `usesA` | `usesMade`>
  & From<typeof editWorkspaces, `addedWsDeps` | `manifestAt`>
  & From<typeof followExtensions, `extendedNames`>;

// 4b. Yarn's first-round walk from the root at B (walk.ts): it breaks every root tie, so the root order of
// the names placed here comes from it, and a name nothing else touches is placed again when its tie flips. Walks
// from containers below the root run on demand (nestedB)
export function walkAtB(input: WalkAtBInput) {
  const {
    S, addSeed, addedWsDeps, changedEntriesB, containersB, extendedNames, lockB, counts, depTemplates, entryByResolutionB, hostOf, lap, manifestAt, manifests,
    rec, state, timings, userChanges, usesB, wsAdded, wsRemoved,
    usesA, usesMade,
  } = input;
  // Yarn's inner workspace order at B (walk.ts), when the walk runs: binOrder.ts places a workspace new at B by it
  let innerWsOrderB: Map<string, Array<string>> | null = null;
  // set when tree A's walk record is not usable while the walk's inputs change (below): Yarn's root walk at B is
  // tree A's up to this position (the first a changed key holds in A's root walk); a root tie between idents that
  // both come at or after it cannot be ordered (placer.ts rootKnownBefore)
  let rootWalkKnownBefore: number | undefined;
  // B's walk graph, once the root walk below has built it (nestedB reads it)
  let walkGraphAtB: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void} | null = null;
  // hoist.ts keeps the first instance landing in a workspace's folder; stop when inner workspace order changes which one, and what it keeps nested
  const firstInstanceCheck = (wr: WalkRecord, wsA: Array<WalkWorkspace>, g: WalkGraph, innerB: Map<string, Array<string>>, nameAtB: (p: string) => string | undefined) => {
    const nameAtA = new Map(wsA.map(w => [w.path, w.name]));
    // tree A's graph, built only for a container whose inner workspaces change
    let gAOnce: WalkGraph | null = null;
    const gA = () => gAOnce ??= new WalkGraph(wr);
    let innerA: Map<string, Array<string>>;
    if (wr.inner !== undefined) {
      innerA = new Map(wr.inner);
    } else {
      const pathsA = wsA.map(w => w.path);
      const orderA = wr.order === `sorted` ? sortedWorkspaceOrder(pathsA) : projectOrder(new Map(wsA.map(w => [w.path, w])), w => workspaceCwds(w, new Set(pathsA)));
      if (orderA === null)
        return;
      innerA = innerWorkspaces(discoveryOrder(gA(), orderA, p => nameAtA.get(p)));
    }
    const parentWs = new Map<string, string>();
    for (const [p, l] of innerB)
      for (const c of l)
        parentWs.set(c, p);
    const regular = (gr: WalkGraph, name: string | undefined, w: string) => name === undefined ? [] : (gr.get(wsrootKey(name, w)) ?? []).filter(e => !e.peer && e.target !== null && !identOfKey(e.target).includes(`@workspace:`));
    // the walk lists only the peers an instance resolves; tree A's uses give the rest
    const peersOfKey = (gr: WalkGraph, k: WalkKey) => {
      const out = new Set((gr.get(k) ?? []).filter(e => e.peer).map(e => e.name));
      for (const y of (rec(aliasOfKey(k))?.uses ?? []) as Array<Use>)
        if (y.i === identOfKey(k))
          for (const x of y.pn ?? [])
            out.add(x);
      return out;
    };
    // per package key, the first inner workspace whose own use lands in the container's folder
    const firstUsers = (gr: WalkGraph, l: Array<string>, nameAt: (p: string) => string | undefined) => {
      const m = new Map<WalkKey, string>();
      for (const w of l)
        for (const e of regular(gr, nameAt(w), w))
          if (!m.has(e.target!) && !hostOf(e.name).has(w))
            m.set(e.target!, w);
      return m;
    };
    // w lists peer q with an ident the folders above hold otherwise: the pass above keeps q's peer users nested
    const keepsNested = (gr: WalkGraph, nameAt: (p: string) => string | undefined, w: string, p: string, q: string) => {
      const e = regular(gr, nameAt(w), w).find(x => x.name === q);
      if (!e)
        return false;
      for (let c = parentWs.get(p); c !== undefined; c = parentWs.get(c)) {
        const h = hostOf(q).get(c);
        if (h !== undefined)
          return h !== identOfKey(e.target!);
      }
      return false;
    };
    for (const [p, lb] of innerB) {
      const la = innerA.get(p) ?? [];
      if (p === `` || (la.length === lb.length && la.every((x, j) => x === lb[j])))
        continue;
      const fa = firstUsers(gA(), la, x => nameAtA.get(x));
      for (const [t, wb] of firstUsers(g, lb, nameAtB)) {
        const wa = fa.get(t);
        const n = aliasOfKey(t);
        if (wa === undefined || wa === wb || hostOf(n).get(p) !== identOfKey(t))
          continue;
        const te = g.get(t) ?? [];
        const peers = peersOfKey(g, t);
        if (peers.size === 0)
          continue;
        for (const d of te) {
          if (d.peer || d.target === null || d.name === n)
            continue;
          for (const q of [...peersOfKey(g, d.target)].filter(x => peers.has(x))) {
            if (keepsNested(gA(), x => nameAtA.get(x), wa, p, q) !== keepsNested(g, nameAtB, wb, p, q)) {
              throw new Guard(`${n}: the first instance to land in ${p}'s folder changes (${wa} -> ${wb}), and only one of them gives ${d.name}'s peer ${q} an ident the folders above do not hold: what hoist.ts drops with the merged instances is not modelled`, `first-instance-changes`);
            }
          }
        }
      }
    }
  };
  // a user whose ident stays gains or loses a dependency on p: a package below it (through packages passing p on)
  // that lists p as a dependency and a peer takes its own dependency exactly where no parent gives the peer.
  // Found from the other end, once per peer name: the packages listing p as both (few), then their users, going
  // up through users that take p as a peer. A user in that set is one the change can reach such a package from
  const entryAtB = (i: string) => userChanges.get(i)?.to ?? entryByResolutionB(i);
  // per peer name, the idents whose entries at B list it as a dependency and a peer (read once from B's lockfile,
  // its changed entries and the packages a packageExtension applies to)
  let peerDefaultTargets: Map<string, Set<string>> | null = null;
  const targetsOf = (p: string) => {
    if (peerDefaultTargets === null) {
      const m = new Map<string, Set<string>>();
      const add = (e: LockEntry | null | undefined) => {
        if (!e)
          return;
        // (an implied @types peer is one the entry does not depend on)
        for (const q of [...Object.keys(e.peerDependencies), ...e.peerMeta]) {
          if (e.dependencies[q] === undefined)
            continue;
          let l = m.get(q);
          if (!l)
            m.set(q, l = new Set());
          l.add(e.resolution);
        }
      };
      const starts = new Set<number>();
      const take = (at: number) => {
        const start = entryStartAt(lockB, at + 1);
        if (start >= 0 && !starts.has(start)) {
          starts.add(start);
          const e = parseEntry(lockB, start).entry;
          add(entryAtB(e.resolution) ?? e);
        }
      };
      // the names listed in a section of the entry holding `at`, from its raw lines (no parse)
      const sectionNames = (text: string, header: string) => {
        const out: Array<string> = [];
        const at = text.indexOf(`\n  ${header}:\n`);
        if (at < 0)
          return out;
        for (const line of text.slice(at + header.length + 5).split(`\n`)) {
          if (!line.startsWith(`    `))
            break;
          if (line[4] === ` `)
            continue;
          const colon = line.indexOf(`:`, line[4] === `"` ? line.indexOf(`"`, 5) : 4);
          out.push(line.slice(4, colon).replace(/^"|"$/g, ``));
        }
        return out;
      };
      // an entry listing a name both as a dependency and as a peer (only those are parsed)
      for (let at = lockB.indexOf(`\n  peerDependencies`); at >= 0; at = lockB.indexOf(`\n  peerDependencies`, at + 1)) {
        let from = lockB.lastIndexOf(`\n\n`, at);
        from = from < 0 ? 0 : from + 2;
        let to = lockB.indexOf(`\n\n`, at);
        if (to < 0)
          to = lockB.length;
        if (starts.has(from))
          continue;
        const text = `\n${lockB.toString(`utf8`, from, to)}\n`;
        const deps = new Set(sectionNames(text, `dependencies`));
        if (deps.size === 0)
          continue;
        if ([...sectionNames(text, `peerDependencies`), ...sectionNames(text, `peerDependenciesMeta`)].some(q => deps.has(q)))
          take(at);
      }
      if (extendedNames.size > 0) {
        const needle = Buffer.from(`\n  resolution: "`);
        for (let at = lockB.indexOf(needle); at >= 0; at = lockB.indexOf(needle, at + 1)) {
          const from = at + needle.length;
          const end = lockB.indexOf(64 /* @ */, lockB[from] === 64 ? from + 1 : from);
          if (end > from && extendedNames.has(lockB.toString(`utf8`, from, end)))
            take(at);
        }
      }
      for (const e of changedEntriesB.values())
        add(entryAtB(e.resolution) ?? e);
      for (const c of userChanges.values())
        add(c.to);
      peerDefaultTargets = m;
    }
    return peerDefaultTargets.get(p);
  };
  // the names a use resolving to an ident is recorded under: its own and the aliases B's entry is keyed by
  const useNamesOf = (z: string) => {
    const out = new Set([nameOfIdent(z)]);
    for (const k of entryAtB(z)?.keys ?? [])
      out.add(k.slice(0, k.indexOf(`@`, 1)));
    return out;
  };
  // per peer name: the users some package listing it as a dependency and a peer is reachable from, with that package
  const peerDefaultReach = new Map<string, Map<string, string>>();
  const reachOf = (p: string) => {
    let reach = peerDefaultReach.get(p);
    if (reach)
      return reach;
    reach = new Map();
    peerDefaultReach.set(p, reach);
    const targets = targetsOf(p);
    if (!targets)
      return reach;
    const target = new Map<string, string>([...targets].map(t => [t, t]));
    const queue = [...targets];
    while (queue.length > 0) {
      const z = queue.pop()!;
      const t = target.get(z)!;
      for (const nm of useNamesOf(z)) {
        // the regular uses resolving to z: B's working uses (when made), then tree A's
        for (const l of [usesMade(nm)?.byI(z) ?? [], usesA(nm).byI(z)]) {
          for (const y of l) {
            if (y.peer || reach.has(y.u))
              continue;
            reach.set(y.u, t);
            // a user taking p as a peer passes it on: its own users reach t too
            if (!target.has(y.u)) {
              const e = entryAtB(y.u);
              if (e && peersOf(e, false).includes(p)) {
                target.set(y.u, t);
                queue.push(y.u);
              }
            }
          }
        }
      }
    }
    return reach;
  };
  const stopIfPeerDefault = (u: string, p: string) => {
    const t = reachOf(p).get(u);
    if (t !== undefined)
      throw new Guard(`${t}: lists ${p} as a dependency and a peer, and ${u} above it gains or loses its own ${p} (peer-with-default, not modelled)`, `peer-default-provider-changed`);
  };
  // a user whose ident stays newly depends on i: tree A's instances of i, or of a package below it that i passes a peer
  // on to, may have taken the peer where the new one takes its own dependency, or the other way round
  const stopIfPeerDefaultNewUser = (u: string, i: string) => {
    const e = entryByResolutionB(i);
    if (!e)
      return;
    for (const p of peersOf(e)) {
      if (e.dependencies[p] !== undefined)
        throw new Guard(`${i}: lists ${p} as a dependency and a peer, and ${u} newly depends on it (peer-with-default, not modelled)`, `peer-default-new-user`);
      stopIfPeerDefault(i, p);
    }
  };
  const firstB = (() => {
    // a package's dependencies at B by name, for users whose ident stays: from the uses the steps above edited
    const edgeChanges = new Map<string, Map<string, string | null>>();
    for (const name of S) {
      const a = new Map<string, string>();
      const b = new Map<string, string>();
      for (const x of rec(name)?.uses ?? [])
        if (!x.peer && !x.self)
          a.set(x.u, x.i);
      for (const x of usesB.get(name) ?? [])
        if (!x.peer && !x.self && !userChanges.has(x.u))
          b.set(x.u, x.i);
      for (const u of new Set([...a.keys(), ...b.keys()])) {
        if (userChanges.has(u) || a.get(u) === b.get(u))
          continue;
        let m = edgeChanges.get(u);
        if (!m) {
          m = new Map();
          edgeChanges.set(u, m);
        }
        m.set(name, b.get(u) ?? null);
        if ((a.get(u) === undefined) !== (b.get(u) === undefined))
          stopIfPeerDefault(u, name);
        const to = b.get(u);
        if (to !== undefined && !userChanges.has(to))
          stopIfPeerDefaultNewUser(u, to);
        // the old and new target's peers gain or lose a peer dependent (buildPreferenceMap): placed again
        for (const [i, l] of [[a.get(u), usesA(name)], [b.get(u), usesMade(name)]] as const) {
          for (const p of (i === undefined ? undefined : l?.byI(i).find(y => !y.peer && y.pn))?.pn ?? []) {
            if (!S.has(p) && rec(p)) {
              addSeed(p);
              ruleHit(`peer-dependent-edge-reseed`, `${p} (${i})`);
            }
          }
        }
      }
    }
    // nothing the walk reads changes: tree A's order stands (the bake's)
    if (edgeChanges.size === 0 && wsAdded.length === 0 && wsRemoved.length === 0 && ![...userChanges.values()].some(c => c.from !== null && c.to !== null))
      return null;
    const tw0 = Date.now();
    const wr = state.get<WalkRecord>(`\u0000walk`);
    if (!wr?.ok) {
      // The bake could not reproduce Yarn's walk (0804-00+c475-pkgonly: "workspace discovery differs"), so the
      // walk at B cannot be simulated. buildPreferenceMap's walk at B is tree A's until it first meets a key whose
      // dependencies change (A's root first of that key, `pref`; a workspace added or removed moves the order from
      // the start): every key first met before it keeps its position and every later one stays later, so a tie
      // keeps A's order unless two of its idents come at or after it. A root tie of a name nothing places again
      // (`\0ties`) that it can flip stops here; the placer refuses such a tie of a name it places
      const why = wr ? wr.why ?? `not ok` : `none`;
      const rootFirstOf = (u: string): number => {
        const p = rec(nameOfIdent(u))?.pref?.[u] as Array<number> | undefined;
        return Array.isArray(p) && typeof p[0] === `number` ? p[0] : 0;
      };
      let known = wsAdded.length > 0 || wsRemoved.length > 0 ? 0 : Number.MAX_SAFE_INTEGER;
      const changedKeys = [...edgeChanges.keys(), ...[...userChanges].filter(([, c]) => c.from !== null && c.to !== null).map(([i]) => i)];
      for (const u of changedKeys) {
        if (known === 0)
          break;
        known = Math.min(known, rootFirstOf(u));
      }
      rootWalkKnownBefore = known;
      // the bake writes its tie index only with a usable walk record: the ties again from every name's `pref`
      // (state.ts, the same grouping: hoist priority and number of users)
      const tw = Date.now();
      let ties = state.get<Array<[string, Array<Array<[string, number]>>]>>(`\u0000ties`);
      if (ties === null) {
        if (!wr)
          throw new Guard(`Yarn's walk at B cannot be simulated and tree A's walk record is not usable (${why})`, `walk-not-simulated`);
        ties = [];
        for (const name of wr.names) {
          if (S.has(name))
            continue;
          const groups = new Map<string, Array<[string, number]>>();
          for (const [ident, p] of Object.entries<any>(rec(name)?.pref ?? {})) {
            const k = `${p[1]}/${p[2] + p[3]}`;
            let g = groups.get(k);
            if (!g)
              groups.set(k, g = []);
            g.push([ident, p[0]]);
          }
          const tied = [...groups.values()].filter(g => g.length > 1);
          if (tied.length > 0)
            ties.push([name, tied]);
        }
      }
      timings.walkTiesMs = Date.now() - tw;
      for (const [name, groups] of ties) {
        if (S.has(name))
          continue;
        for (const g of groups) {
          const late = g.filter(x => x[1] >= known);
          if (late.length >= 2)
            throw new Guard(`root tie of ${name} between ${late.map(x => `${x[0]} (${x[1]})`).join(` and `)}, which Yarn's walk at B may order otherwise from ${known} on, and tree A's walk record is not usable (${why})`, `root-tie-record-unusable`);
        }
      }
      ruleHit(`root-walk-prefix-kept`, `${changedKeys.length + wsAdded.length + wsRemoved.length} changed keys from ${known}`);
      return null;
    }
    timings.walkReadMs = Date.now() - tw0;
    if (wr.order === `sorted` && process.env.AFM_AP_YARN_STATE_DISABLE === `1`)
      throw new Guard(`the bake sorted workspaces (AFM's ap-yarn-state plugin) but AFM_AP_YARN_STATE_DISABLE is set`, `ap-yarn-state-disabled`);
    const g = new WalkGraph(wr);
    timings.walkGraphMs = Date.now() - tw0 - timings.walkReadMs;
    // tree A's workspaces, before B's edits (firstInstanceCheck)
    const wsA = wr.ws.map(w => ({...w, patterns: [...w.patterns]}));
    const pending: Array<string> = [];
    const need = (k: string) => {
      if (!g.has(k))
        pending.push(k);
    };
    // keys B edits, with the names tree A's list had (null: new at B), for openPeers
    const touched = new Map<string, Set<string> | null>();
    const setB = (k: string, l: Array<Entry>) => {
      if (!touched.has(k))
        touched.set(k, g.has(k) ? new Set(g.get(k)!.map(x => x.name)) : null);
      g.set(k, l);
    };
    for (const [u, m] of edgeChanges) {
      for (const k of g.byIdent(u)) {
        const l = g.get(k);
        if (!l)
          continue;
        for (const [name, i] of m) {
          const at = l.findIndex(x => x.name === name);
          if (i === null) {
            if (at >= 0)
              l.splice(at, 1);
            continue;
          }
          const t = keyOf(name, i);
          need(t);
          if (at >= 0) {
            l[at] = {name, target: t, peer: false};
            continue;
          }
          // a dependency a workspace adds: Yarn's descriptor order after its own entry
          if (!insertAddedEntry(k, l, {name, target: t, peer: false}))
            ruleHit(`workspace-self-entry-first`, name);
        }
        setB(k, l);
      }
    }
    // workspaces at B
    const wsB = new Map(wr.ws.map(w => [w.path, w]));
    for (const w of wsRemoved)
      wsB.delete(w.path);
    for (const w of wsAdded) {
      const mb = manifestAt(w.path, `b`);
      const patterns = Array.isArray(mb?.workspaces) ? mb.workspaces : Array.isArray(mb?.workspaces?.packages) ? mb.workspaces.packages : [];
      wsB.set(w.path, {path: w.path, name: w.name, patterns});
      const deps = [...(addedWsDeps.get(w.path) ?? [])].sort((x, y) => descriptorOrder(x.name, y.name));
      const l: Array<Entry> = [{name: w.name, target: keyOf(w.name, `${w.name}@workspace:${w.path || `.`}`), peer: false}];
      for (const d of deps)
        l.push({name: d.name, target: keyOf(d.name, d.ident), peer: false});
      for (const x of l)
        need(x.target!);
      setB(wsrootKey(w.name, w.path), l);
    }
    // a package's entries from its lockfile entry at B: own entry, peers, then dependencies in Yarn's order
    // (descriptor order; a virtual package, one with peers, by name)
    const entriesOf = (ident: string): Array<Entry> | null => {
      const change = userChanges.get(ident);
      const deps = depTemplates.get(ident);
      if (!change?.to || !deps)
        return null;
      const own = nameOfIdent(ident);
      // Configuration.normalizePackage: every peer without an `@types` one of its own gets an optional `@types` peer
      const declared = peersOf(change.to);
      const pn = [...declared];
      for (const p of declared) {
        if (p.startsWith(`@types/`))
          continue;
        const types = `@types/${p.startsWith(`@`) ? p.slice(1).replace(`/`, `__`) : p}`;
        if (!pn.includes(types) && !(types in change.to.dependencies))
          pn.push(types);
      }
      const l: Array<Entry> = [{name: own, target: keyOf(own, ident), peer: false}];
      for (const p of [...pn].sort(descriptorOrder))
        l.push({name: p, target: null, peer: true});
      const regs = deps.filter(d => !pn.includes(d.name)).sort((x, y) => pn.length > 0 ? nameOrder(x.name, y.name) : descriptorOrder(x.name, y.name));
      for (const d of regs)
        l.push({name: d.name, target: keyOf(d.name, d.ident), peer: false});
      for (const x of l)
        if (x.target !== null)
          need(x.target);
      return l;
    };
    // same ident, other dependencies (a lockfile entry edited in place), and a package new to an alias that tree A
    // holds under another name (its keys there kept A's edges: a dependency's rename at B, ::__archiveUrl)
    for (const [ident, {from, to}] of userChanges) {
      if (to === null)
        continue;
      for (const k of g.byIdent(ident)) {
        const l = entriesOf(ident);
        if (!l)
          continue;
        if (from === null && g.has(k) && JSON.stringify(g.get(k)) !== JSON.stringify(l))
          ruleHit(`walk-known-ident-new-alias`, ident);
        setB(k, l);
      }
    }
    // tree A's list of a key has only the peers some instance resolved there: a parent gaining the name at B gives
    // it to the key's instances, which then resolve it (buildPreferenceMap counts the peer use)
    const peersMemo = new Map<string, Array<string>>();
    const declaredPeers = (ident: string) => {
      let pn = peersMemo.get(ident);
      if (pn === undefined) {
        const e = entryByResolutionB(ident);
        peersMemo.set(ident, pn = e ? peersOf(e) : []);
      }
      return pn;
    };
    const openPeers = () => {
      const queue: Array<[string, Set<string>]> = [];
      for (const [k, a] of touched) {
        const gained = new Set((g.get(k) ?? []).map(x => x.name).filter(n => a === null || !a.has(n)));
        if (gained.size > 0)
          queue.push([k, gained]);
      }
      touched.clear();
      for (let h = 0; h < queue.length; h++) {
        const [k, gained] = queue[h];
        for (const x of g.get(k) ?? []) {
          if (x.peer || x.target === null || x.target === k)
            continue;
          const ident = identOfKey(x.target);
          const lt = ident.includes(`@workspace:`) || userChanges.has(ident) ? undefined : g.get(x.target);
          if (!lt)
            continue;
          const own = nameOfIdent(ident);
          const added = new Set<string>();
          for (const p of declaredPeers(ident)) {
            if (!gained.has(p) || lt.some(y => y.name === p))
              continue;
            let j = lt.length > 0 && !lt[0].peer && lt[0].name === own ? 1 : 0;
            while (j < lt.length && lt[j].peer && descriptorOrder(lt[j].name, p) < 0)
              j++;
            lt.splice(j, 0, {name: p, target: null, peer: true});
            added.add(p);
          }
          if (added.size === 0)
            continue;
          g.set(x.target, lt);
          ruleHit(`walk-peer-entry-at-b`, own);
          queue.push([x.target, added]);
        }
      }
    };
    // packages new at B (again when a walk at B below the root reaches more of them: nestedB)
    const fill = () => {
    while (pending.length > 0) {
      const k = pending.pop()!;
      if (g.has(k))
        continue;
      const alias = aliasOfKey(k);
      const ident = k.slice(alias.length + 1);
      if (ident.includes(`@workspace:`)) {
        // a workspace dependency is a leaf of the input tree
        setB(k, []);
        continue;
      }
      const same = g.byIdent(ident).find(x => g.has(x));
      if (same !== undefined) {
        setB(k, g.get(same)!);
        continue;
      }
      const l = entriesOf(ident);
      if (l)
        setB(k, l);
    }
    openPeers();
    };
    fill();
    let order: Array<string> | null;
    if (wr.order === `sorted`) {
      order = sortedWorkspaceOrder(wsB.keys());
    } else {
      // Yarn's own project order: the patterns as B's manifests write them
      for (const [p, w] of wsB) {
        const mb = manifests.get(p === `` ? `package.json` : `${p}/package.json`)?.b;
        if (mb)
          w.patterns = Array.isArray(mb.workspaces) ? mb.workspaces : Array.isArray(mb.workspaces?.packages) ? mb.workspaces.packages : [];
      }
      const all = new Set(wsB.keys());
      order = projectOrder(wsB, w => workspaceCwds(w, all));
    }
    if (order === null)
      throw new Guard(`Yarn's workspace order at B is beyond walk.ts (a workspaces pattern it cannot match)`, `workspace-order-unknown`);
    const nameAt = (p: string) => wsB.get(p)?.name ?? ``;
    const td = Date.now();
    // (internal portals are workspace-like folders: walk.ts discoveryOrder)
    const portals = new Map<string, WalkKey>();
    const disc = discoveryOrder(g, order, p => wsB.get(p)?.name, portals);
    const keyAt = (p: string) => workspaceLikeKey(p, x => wsB.get(x)?.name, portals) ?? wsrootKey(nameAt(p), p);
    timings.walkDiscoveryMs = Date.now() - td;
    const innerKeys = new Map<number, Array<number>>();
    innerWsOrderB = innerWorkspaces(disc);
    for (const [p, l] of innerWsOrderB)
      innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(c => g.intern(keyAt(c))));
    walkGraphAtB = {g, innerKeys, need, fill};
    firstInstanceCheck(wr, wsA, g, innerWsOrderB, p => wsB.get(p)?.name);
    const tw1 = Date.now();
    const {pos, missing} = walkFirst(g, innerKeys);
    timings.walkRunMs = Date.now() - tw1;
    if (missing.size > 0) {
      const first = [...missing][0];
      const recorded = recordedInTreeA(state, nameOfIdent(identOfKey(first)));
      throw new Guard(`Yarn's walk at B reaches ${first.replace(`\u0000`, ` as `)}, which neither tree A nor the lockfile changes describe`, recorded === null ? `walk-name-unknown` : recorded ? `walk-other-version-in-tree-a` : `walk-name-not-in-tree-a`);
    }
    counts.walkKeysB = pos.size;
    counts.walkEdgeChanges = edgeChanges.size;
    if (process.env.NM_DELTA_WALK_OUT)
      fs.writeFileSync(process.env.NM_DELTA_WALK_OUT, JSON.stringify([...pos]));
    // a root tie of a name nothing else touches, which the walk at B now orders otherwise
    let flipped = 0;
    for (const [name, groups] of state.get<Array<[string, Array<Array<[string, number]>>]>>(`\u0000ties`) ?? []) {
      if (S.has(name))
        continue;
      const flips = groups.some(g => {
        const a = [...g].sort((x, y) => x[1] - y[1]).map(x => x[0]);
        const b = [...g].sort((x, y) => (pos.get(keyOf(name, x[0])) ?? -1) - (pos.get(keyOf(name, y[0])) ?? -1)).map(x => x[0]);
        return g.some(x => !pos.has(keyOf(name, x[0]))) || a.some((x, j) => x !== b[j]);
      });
      if (flips) {
        addSeed(name);
        flipped++;
        ruleHit(`root-tie-flip-reseed`, name);
      }
    }
    counts.tieFlips = flipped;
    return pos;
  })();
  lap(`walkMs`);

  const dmWatchers = new Map<string, Set<string>>();
  // Yarn's first-round walk from a container below the root at B (walk.ts walkNested), for a tie the walk the
  // bake recorded there cannot order (a folder new at B or holding another package, idents A's walk never met
  // there): B's walk graph and the plan as it stands. The bake checked the simulation against Yarn's own walk at
  // every nested hoisting root of tree A (`nestedCheck`); every order used is simulated again from the final
  // plan, and one that changed falls back
  const nestedB = (() => {
    let base: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void, ctxOut: Map<number, Array<Map<number, number> | null>>, wsOk: boolean, wsRight: Set<string>, wsWrongAt: Set<string> | null} | null | undefined;
    const baseOf = () => {
      if (base !== undefined)
        return base;
      base = null;
      const wr = state.get<WalkRecord>(`\u0000walk`);
      if (!wr?.ok || !wr.nestedCheck?.ok)
        return null;
      let wg = walkGraphAtB;
      if (wg === null) {
        // B changes nothing the root walk reads: tree A's graph and workspaces
        const g = new WalkGraph(wr);
        const paths = wr.ws.map(w => w.path);
        const order = wr.order === `sorted` ? sortedWorkspaceOrder(paths) : projectOrder(new Map(wr.ws.map(w => [w.path, w])), w => workspaceCwds(w, new Set(paths)));
        if (order === null)
          return null;
        const nameAt = new Map(wr.ws.map(w => [w.path, w.name]));
        const innerKeys = new Map<number, Array<number>>();
        const portals = new Map<string, WalkKey>();
        const keyAt = (p: string) => workspaceLikeKey(p, x => nameAt.get(x), portals) ?? wsrootKey(nameAt.get(p) ?? ``, p);
        for (const [p, l] of innerWorkspaces(discoveryOrder(g, order, x => nameAt.get(x), portals)))
          innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(x => g.intern(keyAt(x))));
        wg = {g, innerKeys};
      }
      const t0 = Date.now();
      const ctxOut = new Map<number, Array<Map<number, number> | null>>();
      walkFirst(wg.g, wg.innerKeys, ctxOut);
      timings.nestedCtxMs = Date.now() - t0;
      base = {...wg, ctxOut, wsOk: wr.nestedCheck.wsOk, wsRight: new Set(wr.nestedCheck.wsRight ?? []), wsWrongAt: wr.nestedCheck.wsWrongAt ? new Set(wr.nestedCheck.wsWrongAt) : null};
      return base;
    };
    // a name's self references at B (a folder resolving its own name), by container
    const selfIdx = new Map<string, Map<string, string>>();
    const selfOf = (name: string) => {
      let m = selfIdx.get(name);
      if (!m) {
        m = new Map();
        for (const x of (usesB.get(name) ?? rec(name)?.uses ?? []) as Array<Use>)
          if (x.self && !x.peer)
            m.set(x.c, x.i);
        selfIdx.set(name, m);
      }
      return m;
    };
    // the names whose folders a walk read (their moves place the tied name again: dmWatchers)
    let reads: Set<string> | null = null;
    // a container no record read so far brought in (an inner workspace the walk enters): its workspace record's
    const containerOf = (c: string) => containersB.get(c) ?? state.get<StateWorkspaceRecord>(`\u0000ws:${c}`)?.containers[c];
    const resolveB = (folder: string, name: string): [string, string] | null => {
      reads?.add(name);
      const h = hostOf(name);
      const self = selfOf(name);
      let cur: string | null = folder;
      while (cur !== null) {
        const i = h.get(cur) ?? self.get(cur);
        if (i !== undefined)
          return [cur, i];
        const info = containerOf(cur);
        if (info) {
          cur = info[0];
        } else {
          // a folder only the walk knows (a node kept below a shadowing one)
          const at = cur.lastIndexOf(`/node_modules/`);
          cur = at >= 0 ? cur.slice(0, at) : cur.startsWith(`node_modules/`) ? `` : null;
        }
      }
      return null;
    };
    // laxName: the name being placed (walk.ts walkNested), not when the settled layout is checked
    const simulate = (c: string, laxName?: string): Array<NestedWalk> | null => {
      const b = baseOf();
      if (b === null)
        return null;
      const info = containersB.get(c);
      if (!info || info[0] === null)
        return null;
      let sk: WalkKey;
      if (info[2]) {
        // a workspace whose walk at A the simulation got wrong (older bakes: any but those it got right, when it got
        // any wrong). One with no walk to check at A (everything it lists hoisted above it) is walked as when every
        // workspace was right
        if (!b.wsOk && (b.wsWrongAt !== null ? b.wsWrongAt.has(c) : !b.wsRight.has(c)))
          return null;
        // a workspace folder is its `$wsroot$` node
        const loc = info[1][0] ?? ``;
        const at = loc.indexOf(`$wsroot$@`);
        if (at < 0)
          return null;
        sk = wsrootKey(loc.slice(0, at), c);
      } else {
        const alias = aliasOfContainer(c);
        if (alias !== null)
          reads?.add(alias);
        const ident = alias === null ? undefined : hostOf(alias).get(info[0]);
        if (alias === null || ident === undefined)
          return null;
        sk = keyOf(alias, ident);
      }
      // keys new at B the walk reaches are described from B's lockfile, then it walks again
      let walks: Array<NestedWalk> = [];
      for (let tries = 0; ; tries++) {
        const id = b.g.idOf(sk);
        const {candidates, fits} = rootPeerCandidates(b.g, c, sk, resolveB, id === undefined ? undefined : b.ctxOut.get(id));
        if (!fits)
          return null;
        walks = candidates.map(rootPeers => walkNested({g: b.g, c, startKey: sk, resolve: resolveB, rootPeers, inner: b.innerKeys, laxName, above: info[0]}));
        const missing = new Set(walks.flatMap(w => [...w.missing]));
        if (missing.size === 0 || !b.need || !b.fill || tries >= 6)
          break;
        for (const k of missing)
          b.need(k);
        b.fill();
      }
      // development only (never set in production): NM_DELTA_TRACE_WALK=<container> prints the walk there
      if (process.env.NM_DELTA_TRACE_WALK === c)
        for (const w of walks)
          process.stderr.write(`[nm-delta walk ${c}] ${sk.replace(`\u0000`, ` as `)}: ${JSON.stringify(w.anomalies)} ${w.example ?? ``}\n${[...w.pos].sort((x, y) => x[1][0] - y[1][0]).map(([k, v]) => `  ${v[0]} ${v[1]} ${k.replace(`\u0000`, ` `)}`).join(`\n`)}\n`);
      return walks.some(w => Object.keys(w.anomalies).length > 0) ? null : walks;
    };
    const identsOf = (w: NestedWalk, name: string) => [...w.pos].filter(([k]) => aliasOfKey(k) === name).sort((x, y) => x[1][0] - y[1][0]).map(([k]) => identOfKey(k)).join(`\n`);
    // the name's idents in walk order, when every root peer candidate gives the same
    // walks by container and name placed, until a name they read moves (moved)
    const walkCache = new Map<string, {walks: Array<NestedWalk> | null, reads: Set<string>}>();
    const cacheReaders = new Map<string, Set<string>>();
    const fresh = (c: string, laxName: string | undefined) => {
      reads = new Set();
      const walks = simulate(c, laxName);
      const hit = {walks, reads};
      reads = null;
      return hit;
    };
    const orderAt = (c: string, name: string, placing: boolean): [string, NestedWalk] | null => {
      const t0 = Date.now();
      const ck = `${c}\u0000${placing ? name : ``}`;
      let hit = walkCache.get(ck);
      if (hit === undefined) {
        hit = fresh(c, placing ? name : undefined);
        walkCache.set(ck, hit);
        for (const n of hit.reads)
          (cacheReaders.get(n) ?? cacheReaders.set(n, new Set()).get(n)!).add(ck);
        counts.nestedWalks = (counts.nestedWalks ?? 0) + 1;
      } else if (process.env.NM_DELTA_CHECK_NESTED_CACHE === `1`) {
        // development only (never set in production): every cached walk is compared with a fresh one
        const f = fresh(c, placing ? name : undefined);
        const show = (w: Array<NestedWalk> | null) => w === null ? `null` : w.map(x => identsOf(x, name)).join(`|`);
        if (show(f.walks) !== show(hit.walks))
          throw new Error(`nested walk cache: ${name} at ${c}: ${show(hit.walks)} cached, ${show(f.walks)} fresh`);
      }
      const walks = hit.walks;
      for (const n of hit.reads) {
        let w = dmWatchers.get(n);
        if (!w) {
          w = new Set();
          dmWatchers.set(n, w);
        }
        w.add(name);
      }
      timings.nestedWalkMs = (timings.nestedWalkMs ?? 0) + Date.now() - t0;
      if (walks === null)
        return null;
      const o = identsOf(walks[0], name);
      return walks.every(w => identsOf(w, name) === o) ? [o, walks[0]] : null;
    };
    // per name, the orders its latest placement used (an earlier round's tie the name no longer has is not checked)
    const used = new Map<string, Map<string, string>>();
    return {
      forget: (name: string) => {
        used.delete(name);
      },
      moved: (name: string) => {
        for (const ck of cacheReaders.get(name) ?? [])
          walkCache.delete(ck);
        cacheReaders.delete(name);
      },
      at: (c: string, name: string): Map<string, [number, number]> | null => {
        const r = orderAt(c, name, true);
        if (r === null)
          return null;
        (used.get(name) ?? used.set(name, new Map()).get(name)!).set(c, r[0]);
        // development only (never set in production): NM_DELTA_TRACE_NESTED=1 prints every order used
        if (process.env.NM_DELTA_TRACE_NESTED === `1`)
          process.stderr.write(`[nm-delta nested] ${name} at ${c}: ${r[0].replace(/\n/g, ` < `)}\n`);
        const out = new Map<string, [number, number]>();
        for (const [k, v] of r[1].pos)
          if (aliasOfKey(k) === name)
            out.set(identOfKey(k), v);
        return out;
      },
      verify: () => {
        let n = 0;
        for (const [name, m] of used) {
          for (const [c, order] of m) {
            n++;
            const r = orderAt(c, name, false);
            if (r === null || r[0] !== order)
              throw new Guard(`${name}: Yarn's walk at B from ${c}, which ordered its tie, changes once placement settles`, `nested-walk-changed`);
          }
        }
        counts.nestedTies = n;
      },
    };
  })();
  // Yarn's users of each ident at the root at B (placer.ts rootUsers): its preference map's dependents and peer
  // dependents, from the walk at B over B's walk graph (tree A's when nothing the walk reads changes), once the bake
  // found walk.ts counting every key as Yarn does
  let usersB: Map<string, Map<string, number>> | null | undefined;
  let wrongUsers = new Set<string>();
  let usersCheckMissing = false;
  const rootUsersB = (name: string): Map<string, number> | null => {
    // a bake from before the users check: the counts without it are not modelled (sc-walk-users-check-missing-1)
    if (usersCheckMissing)
      throw new Guard(`tree A's walk record is not usable for root ties: it has no users check (bake tree A again with this build)`, `walk-users-check-missing`);
    if (usersB === undefined) {
      usersB = null;
      const wr = state.get<WalkRecord>(`\u0000walk`);
      if (wr?.ok && !wr.usersCheck) {
        usersCheckMissing = true;
        return rootUsersB(name);
      }
      if (wr?.ok && wr.usersCheck) {
        wrongUsers = new Set(wr.usersCheck.wrongNames);
        if (walkGraphAtB === null) {
          usersB = new Map();
        } else {
          const t0 = Date.now();
          const users: WalkUsers = new Map();
          const {missing} = walkFirst(walkGraphAtB.g, walkGraphAtB.innerKeys, undefined, users);
          if (missing.size === 0) {
            usersB = new Map();
            const traced = new Set((process.env.NM_DELTA_TRACE ?? ``).split(`,`).filter(x => x));
            // development only: who reaches each key of a traced name (parent and grandparent keys)
            const parents = new Map<number, Array<number>>();
            if (traced.size > 0) {
              for (let k = 0; k < walkGraphAtB.g.keys.length; k++) {
                const l = walkGraphAtB.g.list(k) ?? [];
                for (let j = 0; j < l.length; j += 2) {
                  if ((l[j] & 1) === 1 || l[j + 1] < 0 || l[j + 1] === k)
                    continue;
                  (parents.get(l[j + 1]) ?? parents.set(l[j + 1], []).get(l[j + 1])!).push(k);
                }
              }
            }
            const keyName = (k: number) => walkGraphAtB!.g.keys[k].replace(`\u0000`, ` as `);
            // a path from the root to each key (breadth first over B's graph)
            const via = new Map<number, number>();
            if (traced.size > 0) {
              const g = walkGraphAtB.g;
              const q = [g.root, ...[...walkGraphAtB.innerKeys.values()].flat()];
              for (const r of q)
                via.set(r, -1);
              for (let h = 0; h < q.length; h++) {
                const l = g.list(q[h]) ?? [];
                for (let j = 0; j < l.length; j += 2) {
                  if ((l[j] & 1) === 1 || l[j + 1] < 0 || via.has(l[j + 1]))
                    continue;
                  via.set(l[j + 1], q[h]);
                  q.push(l[j + 1]);
                }
              }
            }
            const pathOf = (k: number) => {
              const out: Array<string> = [];
              for (let c = k; c >= 0 && out.length < 16; c = via.get(c) ?? -1)
                out.push(keyName(c));
              return via.has(k) ? out.join(` <- `) : `unreached`;
            };
            for (const [t, e] of users) {
              const k = walkGraphAtB.g.keys[t];
              const a = aliasOfKey(k);
              if (traced.has(a)) {
                process.stderr.write(`[nm-delta trace ${a}] walk at B users of ${identOfKey(k)}: ${[...e.d].join(`, `)}${e.p.size > 0 ? `; peer ${[...e.p].join(`, `)}` : ``}\n`);
                for (const pk of parents.get(t) ?? [])
                  process.stderr.write(`[nm-delta trace ${a}]   ${keyName(t)} <- ${keyName(pk)} <- ${(parents.get(pk) ?? []).slice(0, 12).map(keyName).join(` | `)}\n`);
                for (const pk of parents.get(t) ?? [])
                  process.stderr.write(`[nm-delta trace ${a}]   path to ${keyName(pk)}: ${pathOf(pk)}\n`);
              }
              let m = usersB.get(a);
              if (!m)
                usersB.set(a, m = new Map());
              m.set(identOfKey(k), e.d.size + e.p.size);
            }
          }
          timings.walkUsersMs = Date.now() - t0;
        }
      }
    }
    if (usersB === null || wrongUsers.has(name))
      return null;
    if (walkGraphAtB === null) {
      // tree A's walk stands: the bake's counts
      if ((process.env.NM_DELTA_TRACE ?? ``).split(`,`).includes(name))
        process.stderr.write(`[nm-delta trace ${name}] root users from the bake's walk record: ${JSON.stringify(rec(name)?.pref ?? {})}\n`);
      const m = new Map<string, number>();
      for (const [ident, p] of Object.entries<any>(rec(name)?.pref ?? {}))
        if (Array.isArray(p) && p.length >= 4)
          m.set(ident, p[2] + p[3]);
      return m;
    }
    return usersB.get(name) ?? null;
  };
  return {innerWsOrderB, rootWalkKnownBefore, firstB, dmWatchers, nestedB, rootUsersB};
}
