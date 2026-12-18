import fs                                                                                                                                                                                                                                                                         from 'fs';
import {WalkGraph, WalkRecord, keyOf, descriptorOrder, Entry, wsrootKey, nameOrder, aliasOfKey, sortedWorkspaceOrder, projectOrder, workspaceCwds, WalkKey, discoveryOrder, workspaceLikeKey, innerWorkspaces, walkFirst, NestedWalk, rootPeerCandidates, walkNested, identOfKey} from '../walk';
import {nameOfIdent}                                                                                                                                                                                                                                                              from '../state';
import {Guard, Use, recordedInTreeA}                                                                                                                                                                                                                                              from './common';
import {ruleHit}                                                                                                                                                                                                                                                                  from '../rules';
import {peersOf}                                                                                                                                                                                                                                                                  from './lockfile';
import {aliasOfContainer}                                                                                                                                                                                                                                                         from '../placer';
import type {readSourceDelta}                                                                                                                                                                                                                                                     from './sourceDelta';
import type {openState}                                                                                                                                                                                                                                                           from './stateFile';
import type {seedChanges}                                                                                                                                                                                                                                                         from './seeds';
import type {workingUses}                                                                                                                                                                                                                                                         from './uses';
import type {editWorkspaces}                                                                                                                                                                                                                                                      from './workspaceEdits';
import type {Base, From}                                                                                                                                                                                                                                                          from './context';

// the most workspaces discovered after the first edit to a workspace edge that the first-instance check reads
const FIRST_INSTANCE_LATE_CAP = 400;

export type WalkAtBInput =
  Base<`counts` | `lap` | `timings`>
  & From<typeof readSourceDelta, `manifests`>
  & From<typeof openState, `state`>
  & From<typeof seedChanges, `userChanges` | `wsAdded` | `wsRemoved`>
  & From<typeof workingUses, `S` | `addSeed` | `containersB` | `depTemplates` | `entryByResolutionB` | `hostOf` | `rec` | `usesB`>
  & From<typeof editWorkspaces, `addedWsDeps` | `manifestAt`>;

// 4b. Yarn's first-round walk from the root at B (walk.ts): it breaks every root tie, so the root order of
// the names placed here comes from it, and a name nothing else touches is placed again when its tie flips. Walks
// from containers below the root run on demand (nestedB)
export function walkAtB(input: WalkAtBInput) {
  const {
    S, addSeed, addedWsDeps, containersB, counts, depTemplates, entryByResolutionB, hostOf, lap, manifestAt, manifests,
    rec, state, timings, userChanges, usesB, wsAdded, wsRemoved,
  } = input;
  // Yarn's inner workspace order at B (walk.ts), when the walk runs: binOrder.ts places a workspace new at B by it
  let innerWsOrderB: Map<string, Array<string>> | null = null;
  // set when tree A's walk record is not usable while the walk's inputs change (below): Yarn's root walk at B is
  // tree A's up to this position (the first a changed key holds in A's root walk); a root tie between idents that
  // both come at or after it cannot be ordered (placer.ts rootKnownBefore)
  let rootWalkKnownBefore: number | undefined;
  // B's walk graph, once the root walk below has built it (nestedB reads it)
  let walkGraphAtB: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void} | null = null;
  // hoist.ts keeps the first instance of a package that lands in a workspace's folder and merges the later ones
  // into it, dropping what stays nested in them. Only workspaces discovered after the first edit to a workspace
  // edge (`late`) can change places: a package whose first user among a container's inner workspaces is late, and
  // whose late users disagree on keeping a dependency nested for a peer, may change what the folder holds
  const firstInstanceCheck = (g: WalkGraph, late: Array<string>, inner: Map<string, Array<string>>, nameAt: (p: string) => string | undefined, isWs: (p: string) => boolean) => {
    counts.firstInstanceLate = late.length;
    if (late.length > FIRST_INSTANCE_LATE_CAP)
      throw new Guard(`the first instance to land in a workspace's folder may change with the inner workspaces' order for ${late.length} workspaces discovered after the first edit to a workspace edge (over ${FIRST_INSTANCE_LATE_CAP}, not checked)`, `first-instance-late-cap`);
    const lateSet = new Set(late);
    const parentOf = (w: string) => {
      for (let at = w.lastIndexOf(`/`); at > 0; at = w.lastIndexOf(`/`, at - 1))
        if (isWs(w.slice(0, at)))
          return w.slice(0, at);
      return ``;
    };
    const containers = new Set<string>();
    for (const w of [...late, ...wsRemoved.map(x => x.path)])
      if (w !== ``)
        containers.add(parentOf(w));
    containers.delete(``);
    // a workspace's regular edges to packages, read once per workspace
    const regularOf = new Map<string, Array<Entry>>();
    const regular = (name: string | undefined, w: string) => {
      if (name === undefined)
        return [];
      const k = `${name}\u0000${w}`;
      let r = regularOf.get(k);
      if (r === undefined) {
        r = (g.get(wsrootKey(name, w)) ?? []).filter(e => !e.peer && e.target !== null && !identOfKey(e.target).includes(`@workspace:`));
        counts.firstInstanceEdges = (counts.firstInstanceEdges ?? 0) + r.length;
        regularOf.set(k, r);
      }
      return r;
    };
    // a package's peers (its lockfile entry at B; the walk lists only those an instance resolves)
    const declared = new Map<WalkKey, Set<string>>();
    const peersOfKey = (k: WalkKey) => {
      let r = declared.get(k);
      if (r === undefined) {
        const e = entryByResolutionB(identOfKey(k));
        r = new Set(e ? [...Object.keys(e.peerDependencies), ...e.peerMeta] : (g.get(k) ?? []).filter(x => x.peer).map(x => x.name));
        declared.set(k, r);
      }
      return r;
    };
    // a package's dependencies d that share a peer q with it
    const shapes = new Map<WalkKey, Array<{d: string, q: string}>>();
    const shapeOf = (t: WalkKey) => {
      let r = shapes.get(t);
      if (r === undefined) {
        r = [];
        const peers = peersOfKey(t);
        if (peers.size > 0)
          for (const d of g.get(t) ?? [])
            if (!d.peer && d.target !== null && d.name !== aliasOfKey(t))
              for (const q of peersOfKey(d.target))
                if (peers.has(q))
                  r.push({d: d.name, q});
        shapes.set(t, r);
      }
      return r;
    };
    // w lists peer q with an ident the folders above p hold otherwise: the pass above keeps q's peer users nested
    const keepsNested = (w: string, name: string | undefined, p: string, q: string) => {
      const e = regular(name, w).find(x => x.name === q);
      if (!e)
        return false;
      for (let c = parentOf(p); ; c = parentOf(c)) {
        const h = hostOf(q).get(c);
        if (h !== undefined)
          return h !== identOfKey(e.target!);
        if (c === ``)
          return false;
      }
    };
    for (const p of containers) {
      const lb = inner.get(p) ?? [];
      const users = [...lb.filter(w => lateSet.has(w)).map(w => [w, nameAt(w)] as const), ...wsRemoved.filter(x => parentOf(x.path) === p).map(x => [x.path, x.name] as const)];
      const byKey = new Map<WalkKey, Array<readonly [string, string | undefined]>>();
      for (const u of users) {
        for (const e of regular(u[1], u[0])) {
          const l = byKey.get(e.target!) ?? byKey.set(e.target!, []).get(e.target!)!;
          l.push(u);
        }
      }
      // (a stop needs two users that disagree: a key with fewer is skipped)
      for (const [t, all] of byKey) {
        if (all.length < 2)
          continue;
        if (shapeOf(t).length === 0 || hostOf(aliasOfKey(t)).get(p) !== identOfKey(t))
          continue;
        const l = all.filter(([w]) => !hostOf(aliasOfKey(t)).has(w));
        if (l.length < 2)
          continue;
        for (const {d, q} of shapeOf(t)) {
          const keeps = l.filter(([w, n]) => keepsNested(w, n, p, q));
          if (keeps.length === 0 || keeps.length === l.length)
            continue;
          // a user discovered before the edits comes first at A and at B
          if (lb.some(w => !lateSet.has(w) && !hostOf(aliasOfKey(t)).has(w) && regular(nameAt(w), w).some(e => e.target === t)))
            continue;
          throw new Guard(`${aliasOfKey(t)}: the first instance to land in ${p}'s folder may change with its inner workspaces' order at B (${l.map(([w]) => w).join(`, `)}), and only ${keeps.map(([w]) => w).join(`, `)} give ${d}'s peer ${q} an ident the folders above do not hold: what hoist.ts drops with the merged instances is not modelled`, `first-instance-changes`);
        }
      }
    }
  };
  const firstB = (() => {
    // a package's dependencies at B by name, for users whose ident stays: from the uses the steps above edited
    const edgeChanges = new Map<string, Map<string, string | null>>();
    // users whose edges to workspaces (or portals) change: the workspace discovery order may change after them
    const wsEdgeUsers = new Set<string>();
    const wsLike = (i: string | undefined) => i !== undefined && (i.includes(`@workspace:`) || i.includes(`@portal:`));
    // per peer name and ident, the packages those moves take away as its peer dependents (dec) or give it (inc) in
    // Yarn's preference map (buildPreferenceMap): the ident is what the user's folder resolves the peer to (the
    // use's peer decision), `*` when that is not known
    const peerMoves = new Map<string, {dec: Map<string, Set<string>>, inc: Map<string, Set<string>>}>();
    const withPeersByUser = (l: Array<Use>) => {
      const m = new Map<string, Array<Use>>();
      for (const x of l) {
        if (x.peer || !x.pn)
          continue;
        let ul = m.get(x.u);
        if (!ul)
          m.set(x.u, ul = []);
        ul.push(x);
      }
      return m;
    };
    const movePeers = (m: Map<string, Array<Use>>, u: string, i: string, side: `dec` | `inc`) => {
      for (const x of m.get(u) ?? []) {
        if (x.i !== i)
          continue;
        for (const p of x.pn!) {
          const v = x.pr?.[p];
          const at = typeof v === `string` ? v.split(`|`)[2] ?? `*` : `*`;
          if (at === `-`)
            continue;
          let pm = peerMoves.get(p);
          if (!pm)
            peerMoves.set(p, pm = {dec: new Map(), inc: new Map()});
          let t = pm[side].get(at);
          if (!t)
            pm[side].set(at, t = new Set());
          t.add(i);
        }
      }
    };
    for (const name of S) {
      const a = new Map<string, string>();
      const b = new Map<string, string>();
      for (const x of rec(name)?.uses ?? [])
        if (!x.peer && !x.self)
          a.set(x.u, x.i);
      for (const x of usesB.get(name) ?? [])
        if (!x.peer && !x.self && !userChanges.has(x.u))
          b.set(x.u, x.i);
      let byUser: [Map<string, Array<Use>>, Map<string, Array<Use>>] | null = null;
      for (const u of new Set([...a.keys(), ...b.keys()])) {
        if (userChanges.has(u) || a.get(u) === b.get(u))
          continue;
        let m = edgeChanges.get(u);
        if (!m) {
          m = new Map();
          edgeChanges.set(u, m);
        }
        m.set(name, b.get(u) ?? null);
        if (wsLike(a.get(u)) || wsLike(b.get(u)))
          wsEdgeUsers.add(u.replace(`$wsroot$@`, `@`));
        byUser ??= [withPeersByUser((rec(name)?.uses ?? []) as Array<Use>), withPeersByUser(usesB.get(name) ?? [])];
        if (a.get(u) !== undefined)
          movePeers(byUser[0], u, a.get(u)!, `dec`);
        if (b.get(u) !== undefined)
          movePeers(byUser[1], u, b.get(u)!, `inc`);
      }
    }
    // the root's pick of such a peer is tree A's unless its name is placed again: stop where the moves can make
    // another version at the same hoist priority come first (more users, or as many and met first). hoist.ts gives
    // the root's own dependency the root whatever the counts (getHoistIdentMap), and a package already a peer
    // dependent of an ident in tree A adds none (a set of idents)
    for (const [p, {dec, inc}] of peerMoves) {
      if (S.has(p))
        continue;
      const pref = Object.entries<any>(rec(p)?.pref ?? {}).filter(([, v]) => Array.isArray(v));
      if (pref.length < 2)
        continue;
      const users = (v: any) => v[2] + v[3];
      const top = pref.reduce((x, y) => y[1][1] > x[1][1] || (y[1][1] === x[1][1] && (users(y[1]) > users(x[1]) || (users(y[1]) === users(x[1]) && y[1][0] < x[1][0]))) ? y : x);
      // (read once a version comes close)
      let known: {rootOwn: boolean, peerOf: Set<string>} | null = null;
      const knownOf = () => {
        if (known !== null)
          return known;
        const k = {rootOwn: false, peerOf: new Set<string>()};
        for (const y of rec(p)?.uses ?? []) {
          if (y.peer)
            k.peerOf.add(`${y.u}\u0000${y.i}`);
          else if (y.c === `` && y.u.includes(`$wsroot$@`))
            k.rootOwn = true;
        }
        return known = k;
      };
      const gained = (ident: string) => [...inc.get(ident) ?? [], ...inc.get(`*`) ?? []].filter(t => !knownOf().peerOf.has(`${t}\u0000${ident}`)).length;
      const lo = users(top[1]) - (dec.get(top[0])?.size ?? 0) - (dec.get(`*`)?.size ?? 0);
      const close = pref.find(([i, v]) => {
        if (i === top[0] || v[1] !== top[1][1] || users(v) + (inc.get(i)?.size ?? 0) + (inc.get(`*`)?.size ?? 0) < lo)
          return false;
        const hi = users(v) + gained(i);
        return !knownOf().rootOwn && (hi > lo || (hi === lo && v[0] < top[1][0]));
      });
      if (close)
        throw new Guard(`${p}: dependency changes of users whose ident stays move peer dependents of it, and the root's pick ${top[0]} (${users(top[1])} users at A) can fall behind ${close[0]} (${users(close[1])})`, `peer-dependent-moves`);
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
    const pending: Array<string> = [];
    const need = (k: string) => {
      if (!g.has(k))
        pending.push(k);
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
          let j = 1;
          while (j < l.length && (l[j].peer || descriptorOrder(l[j].name, name) < 0))
            j++;
          l.splice(j, 0, {name, target: t, peer: false});
        }
        g.set(k, l);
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
      g.set(wsrootKey(w.name, w.path), l);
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
    // same ident, other dependencies (a lockfile entry edited in place)
    for (const [ident, {from, to}] of userChanges) {
      if (from === null || to === null)
        continue;
      for (const k of g.byIdent(ident)) {
        const l = entriesOf(ident);
        if (l)
          g.set(k, l);
      }
    }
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
        g.set(k, []);
        continue;
      }
      const same = g.byIdent(ident).find(x => g.has(x));
      if (same !== undefined) {
        g.set(k, g.get(same)!);
        continue;
      }
      const l = entriesOf(ident);
      if (l)
        g.set(k, l);
    }
    };
    fill();
    // tree A's walk record keeps, per key, only the peers some instance of it resolved: a changed package that gives
    // an unchanged dependency one of the others would not be counted as its peer dependent (walkFirst)
    for (const [ident, {to}] of userChanges) {
      const deps = to === null ? undefined : depTemplates.get(ident);
      if (!deps)
        continue;
      const gives = new Set([...deps.map(d => d.name), ...Object.keys(to!.peerDependencies)]);
      for (const d of deps) {
        if (!d.pn || userChanges.has(d.ident))
          continue;
        const l = g.get(keyOf(d.name, d.ident));
        const p = l && d.pn.find(x => gives.has(x) && !l.some(y => y.peer && y.name === x));
        if (p)
          throw new Guard(`${d.ident} in B's walk has no peer entry for ${p}, which ${ident} gives it (tree A's walk record keeps only the peers its instances resolved)`, `walk-peer-entry-missing`);
      }
    }
    let order: Array<string> | null;
    let patternsChanged = false;
    if (wr.order === `sorted`) {
      order = sortedWorkspaceOrder(wsB.keys());
    } else {
      // Yarn's own project order: the patterns as B's manifests write them
      for (const [p, w] of wsB) {
        const mb = manifests.get(p === `` ? `package.json` : `${p}/package.json`)?.b;
        if (mb) {
          const patterns = Array.isArray(mb.workspaces) ? mb.workspaces : Array.isArray(mb.workspaces?.packages) ? mb.workspaces.packages : [];
          if (JSON.stringify(patterns) !== JSON.stringify(w.patterns))
            patternsChanged = true;
          w.patterns = patterns;
        }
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
    for (const w of wsAdded)
      wsEdgeUsers.add(`${w.name}@workspace:${w.path || `.`}`);
    // a removed workspace changes the discovery from the first place where the project order differs from tree A's
    let orderFrom = -1;
    if (wsRemoved.length > 0) {
      const orderA = wr.order === `sorted` ? sortedWorkspaceOrder(wr.ws.map(w => w.path)) : wr.ws.map(w => w.path);
      orderFrom = 0;
      while (orderFrom < order.length && orderFrom < orderA.length && order[orderFrom] === orderA[orderFrom])
        orderFrom++;
    }
    const changed = {idents: wsEdgeUsers, at: patternsChanged ? 0 : -1, orderFrom};
    const disc = discoveryOrder(g, order, p => wsB.get(p)?.name, portals, changed);
    const keyAt = (p: string) => workspaceLikeKey(p, x => wsB.get(x)?.name, portals) ?? wsrootKey(nameAt(p), p);
    timings.walkDiscoveryMs = Date.now() - td;
    const innerKeys = new Map<number, Array<number>>();
    innerWsOrderB = innerWorkspaces(disc);
    for (const [p, l] of innerWsOrderB)
      innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(c => g.intern(keyAt(c))));
    walkGraphAtB = {g, innerKeys, need, fill};
    // (removed workspaces alone still count as users of their containers)
    if (changed.at < 0 && wsRemoved.length > 0)
      changed.at = disc.length;
    if (changed.at >= 0)
      firstInstanceCheck(g, disc.slice(changed.at), innerWsOrderB, p => wsB.get(p)?.name, p => wsB.has(p) || portals.has(p));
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
    let base: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void, ctxOut: Map<number, Array<Map<number, number> | null>>, wsOk: boolean} | null | undefined;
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
      base = {...wg, ctxOut, wsOk: wr.nestedCheck.wsOk};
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
    const resolveB = (folder: string, name: string): [string, string] | null => {
      reads?.add(name);
      const h = hostOf(name);
      const self = selfOf(name);
      let cur: string | null = folder;
      while (cur !== null) {
        const i = h.get(cur) ?? self.get(cur);
        if (i !== undefined)
          return [cur, i];
        const info = containersB.get(cur);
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
        if (!b.wsOk)
          return null;
        // a workspace folder is its `$wsroot$` node
        const loc = info[1][0] ?? ``;
        const at = loc.indexOf(`$wsroot$@`);
        if (at < 0)
          return null;
        sk = wsrootKey(loc.slice(0, at), c);
      } else {
        const alias = aliasOfContainer(c);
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
        walks = candidates.map(rootPeers => walkNested({g: b.g, c, startKey: sk, resolve: resolveB, rootPeers, inner: b.innerKeys, laxName}));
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
    const orderAt = (c: string, name: string, placing: boolean): [string, NestedWalk] | null => {
      const t0 = Date.now();
      reads = new Set();
      const walks = simulate(c, placing ? name : undefined);
      for (const n of reads) {
        let w = dmWatchers.get(n);
        if (!w) {
          w = new Set();
          dmWatchers.set(n, w);
        }
        w.add(name);
      }
      reads = null;
      timings.nestedWalkMs = (timings.nestedWalkMs ?? 0) + Date.now() - t0;
      counts.nestedWalks = (counts.nestedWalks ?? 0) + 1;
      if (walks === null)
        return null;
      const o = identsOf(walks[0], name);
      return walks.every(w => identsOf(w, name) === o) ? [o, walks[0]] : null;
    };
    const used = new Map<string, string>();
    return {
      at: (c: string, name: string): Map<string, [number, number]> | null => {
        const r = orderAt(c, name, true);
        if (r === null)
          return null;
        used.set(`${c}\u0000${name}`, r[0]);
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
        for (const [key, order] of used) {
          const [c, name] = key.split(`\u0000`);
          const r = orderAt(c, name, false);
          if (r === null || r[0] !== order)
            throw new Guard(`${name}: Yarn's walk at B from ${c}, which ordered its tie, changes once placement settles`, `nested-walk-changed`);
        }
        counts.nestedTies = used.size;
      },
    };
  })();
  return {innerWsOrderB, rootWalkKnownBefore, firstB, dmWatchers, nestedB};
}
