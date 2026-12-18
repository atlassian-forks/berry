// Yarn's hoister input rebuilt from a walk graph (walk.ts), for `install --delta`.
//
// The bin order model (binOrder.ts) needs the order populateNodeModulesTree creates folders in, which only the
// hoister's result gives. The walk record keeps every package key with its ordered dependencies; with each
// package's full peer list and its peer-with-default dependencies (`\0replay`) that is enough to rebuild the
// hoister's input tree: a virtual instance is a key with what its peers resolve to (Yarn's virtual dedupe),
// siblings that peer each other are their parent's own, a package's own entry under another alias shares its
// locator. The bake checks the rebuilt tree against Yarn's and the replayed layout against tree A's; --delta
// rebuilds tree B from B's walk graph and replays Yarn's hoist() on it.

import {ppath, PortablePath}                                     from '@yarnpkg/fslib';
import {hoist, HoisterTree, HoisterResult, HoisterDependencyKind} from '@yarnpkg/nm';

import {WalkGraph, WalkKey, aliasOfKey, identOfKey, descriptorOrder, nameOrder} from './walk';

const WS = `$wsroot$`;

export type ReplayRecord = {
  v: 1;
  /** the bake rebuilt Yarn's hoister input from the walk record and the replay gave tree A's layout */
  ok: boolean;
  why?: string;
  /** per ident: every peer name its virtual instances declare (resolved or not) */
  peers: Record<string, Array<string>>;
  /** per ident: peers that fall back to the package's own dependency (target key, null when no instance showed it) */
  fb: Record<string, Record<string, WalkKey | null>>;
  /** the project clears workspace peer dependencies in memory (their manifest changes do not reach the hoister) */
  wsPeersCleared?: boolean;
  ms?: number;
  hoistMs?: number;
};

export type ReplayExtra = {
  peersOf: (ident: string) => Array<string> | undefined;
  fbOf: (ident: string) => Record<string, WalkKey | null> | undefined;
};

export class ReplayUnsupported extends Error {}

const nameOfIdent = (ident: string) => ident.slice(0, ident.indexOf(`@`, 1));

type Shape = `peer` | `fb`;
type Built = {tree: HoisterTree, nodes: number, amb: Map<string, {n: HoisterTree, p: string, kind: Shape}>};

/** the hoister input tree for a walk graph (`inner`: each workspace key's inner workspaces, `wsOrder`: the project's
 * workspace paths in Yarn's order, walk.ts) */
export function buildReplayTree(g: WalkGraph, inner: Map<number, Array<number>>, extra: ReplayExtra, wsOrder: Array<string>): {tree: HoisterTree, nodes: number} {
  // a peer the parent provides with the very package it falls back to: Yarn dedupes both kinds of instance into the
  // one it virtualised first (Project.ts), whose shape stands; the first is found by replaying its resolution order
  let shapes = new Map<string, Shape>();
  for (let round = 0; round < 4; round++) {
    const built = buildOnce(g, inner, extra, shapes);
    const kinds = firstShapes(built, wsOrder);
    let differs = false;
    for (const [key, a] of built.amb) {
      if (kinds.get(key) !== a.kind) {
        differs = true;
        break;
      }
    }
    if (!differs)
      return {tree: built.tree, nodes: built.nodes};
    shapes = kinds;
  }
  throw new ReplayUnsupported(`the shapes of instances Yarn dedupes across a peer and its fallback do not settle`);
}

// Project.ts resolvePeerDependencies' order over the rebuilt tree: each package once, its peerless dependencies
// at once, its virtual ones created after them (the first instance of a deduplicated hash is kept) and then visited
function firstShapes(built: Built, wsOrder: Array<string>): Map<string, Shape> {
  const {tree, amb} = built;
  const locOf = (n: HoisterTree) => `${n.identName}@${n.reference}`;
  const isVirtual = (n: HoisterTree) => n.reference.startsWith(`virtual:`);
  const wsByRef = new Map<string, HoisterTree>();
  {
    const seen = new Set<HoisterTree>();
    const st = [tree];
    while (st.length > 0) {
      const n = st.pop()!;
      if (seen.has(n))
        continue;
      seen.add(n);
      if (n === tree || n.name.endsWith(WS))
        wsByRef.set(n.reference, n);
      for (const d of n.dependencies)
        st.push(d);
    }
  }
  const visited = new Set<string>();
  const first = new Map<string, HoisterTree>();
  const visit = (pk: HoisterTree) => {
    const key = locOf(pk);
    if (visited.has(key))
      return;
    visited.add(key);
    const virtual = isVirtual(pk);
    // normalizePackage sorts by descriptor, the virtual pass by ident
    const deps = [...pk.dependencies].filter(d => !d.name.endsWith(WS) && !pk.peerNames.has(d.name) && locOf(d) !== key);
    const sortKey = (d: HoisterTree) => virtual ? d.name : `${d.name}@`;
    deps.sort((a, b) => sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0);
    const deferred: Array<HoisterTree> = [];
    for (const d of deps) {
      const target = wsByRef.get(d.reference) ?? d;
      if (isVirtual(target))
        deferred.push(target);
      else
        visit(target);
    }
    const created: Array<HoisterTree> = [];
    for (const d of deferred) {
      const k = locOf(d);
      if (!first.has(k)) {
        first.set(k, pk);
        created.push(d);
      }
    }
    for (const d of created)
      visit(d);
  };
  for (const p of wsOrder) {
    const w = wsByRef.get(`workspace:${p || `.`}`);
    if (w)
      visit(w);
  }
  const out = new Map<string, Shape>();
  for (const [key, a] of amb) {
    const parent = first.get(locOf(a.n));
    if (!parent)
      throw new ReplayUnsupported(`${locOf(a.n)}: Yarn's resolution order does not reach it`);
    out.set(key, parent.identName === a.p || [...parent.dependencies].some(d => d.name === a.p) ? `peer` : `fb`);
  }
  return out;
}

function buildOnce(g: WalkGraph, inner: Map<number, Array<number>>, extra: ReplayExtra, shapes: Map<string, Shape>): Built {
  const identOf = (k: number) => identOfKey(g.keys[k]);
  const refOf = (ident: string) => ident.slice(ident.indexOf(`@`, 1) + 1);
  const isSoft = (k: number) => {
    if (k === g.root || aliasOfKey(g.keys[k]).endsWith(WS))
      return true;
    const r = refOf(identOf(k));
    return r.startsWith(`workspace:`) || r.startsWith(`portal:`) || r.startsWith(`link:`);
  };
  type Entries = {list: Array<[number, number]>, peers: Array<number>, fb: Map<number, number>};
  const entryCache = new Map<number, Entries>();
  // a key's entries ([name, target, or -1 for a peer]): a package with peers lists its own entry, every peer
  // (descriptor order), then its dependencies
  const entriesOf = (k: number): Entries => {
    let e = entryCache.get(k);
    if (e)
      return e;
    const l = g.list(k);
    if (!l)
      throw new ReplayUnsupported(`${g.keys[k].replace(`\u0000`, ` as `)} is not in the walk graph`);
    const rec: Array<[number, number]> = [];
    for (let j = 0; j < l.length; j += 2)
      rec.push([l[j] >> 1, (l[j] & 1) ? -1 : l[j + 1]]);
    const ident = identOf(k);
    const fb = new Map<number, number>();
    for (const [p, t] of Object.entries(extra.fbOf(ident) ?? {}))
      fb.set(g.nameId(p), t === null ? -2 : g.intern(t));
    const peerSet = new Set<number>();
    for (const x of rec)
      if (x[1] < 0)
        peerSet.add(x[0]);
    for (const p of extra.peersOf(ident) ?? [])
      peerSet.add(g.nameId(p));
    for (const p of fb.keys())
      peerSet.add(p);
    const peers = [...peerSet].sort((a, b) => descriptorOrder(g.names[a], g.names[b]));
    let list = rec;
    if (!isSoft(k) && peers.length > 0) {
      const own = g.nameId(nameOfIdent(ident));
      list = [
        ...rec.filter(x => x[1] >= 0 && x[0] === own),
        ...peers.map(p => [p, -1] as [number, number]),
        ...rec.filter(x => x[1] >= 0 && x[0] !== own && !fb.has(x[0])),
      ];
    }
    e = {list, peers, fb};
    entryCache.set(k, e);
    return e;
  };

  const nodes = new Map<string, HoisterTree>();
  const amb: Built[`amb`] = new Map();
  const locIds = new Map<HoisterTree, string>();
  const uid = new Map<HoisterTree, number>();
  const virt = new Map<string, number>();
  // a workspace-like node's self reference its parent does not list still raises that node's priority (addPackageToTree)
  const floor = new Map<string, number>();
  const create = (alias: string, k: number, locId: string, prio: number, selfOf: HoisterTree | null): [HoisterTree, boolean] => {
    const id = `${alias}\u0002${locId}`;
    prio = Math.max(prio, floor.get(id) ?? 0);
    let n = nodes.get(id);
    if (n) {
      n.hoistPriority = Math.max(n.hoistPriority ?? 0, prio);
      return [n, false];
    }
    const ident = identOf(k);
    const ref = refOf(ident);
    const isWs = alias.endsWith(WS);
    const {peers} = entriesOf(k);
    let reference = ref;
    if (selfOf) {
      reference = selfOf.reference;
    } else if (peers.length > 0 && !isWs && !isSoft(k)) {
      let v = virt.get(locId);
      if (v === undefined)
        virt.set(locId, v = virt.size);
      reference = `virtual:${v.toString(16)}#${ref}`;
    }
    n = {
      name: alias,
      identName: nameOfIdent(ident),
      reference,
      dependencies: new Set(),
      peerNames: new Set(peers.map(p => g.names[p])),
      hoistPriority: prio,
      dependencyKind: isWs || k === g.root ? HoisterDependencyKind.WORKSPACE : HoisterDependencyKind.REGULAR,
    };
    nodes.set(id, n);
    locIds.set(n, locId);
    uid.set(n, uid.size);
    return [n, true];
  };

  const fill = (n: HoisterTree, k: number, ctx: Map<number, HoisterTree>) => {
    const alias = n.name;
    const ident = identOf(k);
    const prio = isSoft(k) ? 1 : 0;
    const {list: tmpl, fb} = entriesOf(k);
    // this instance's entries: a peer the parent does not provide falls back to the package's own dependency
    let list = tmpl;
    const used: Array<[number, number]> = [];
    const peerAsFb: Array<[number, HoisterTree, number, boolean]> = [];
    for (const [p, t] of fb) {
      const pv = ctx.get(p);
      let kind: Shape = pv !== undefined ? `peer` : `fb`;
      // the parent's peer is the package it falls back to, or no parent provides it and that package is peerless:
      // the shape of Yarn's first instance of the hash (firstShapes)
      if (t >= 0 && (pv !== undefined ? locIds.get(pv) === `${identOf(t)}\u0001` : entriesOf(t).peers.length === 0)) {
        const key = `${locIds.get(n)}\u0000${g.names[p]}`;
        kind = shapes.get(key) ?? kind;
        amb.set(key, {n, p: g.names[p], kind});
        if (kind === `peer` && pv === undefined) {
          const [c, isNew] = create(g.names[p], t, `${identOf(t)}\u0001`, prio, null);
          peerAsFb.push([p, c, t, isNew]);
        }
      }
      if (kind === `peer`)
        continue;
      if (t === -2)
        throw new ReplayUnsupported(`${ident}: the dependency ${g.names[p]} falls back to is not known`);
      used.push([p, t]);
      n.peerNames.delete(g.names[p]);
    }
    if (used.length > 0) {
      const own = g.nameId(nameOfIdent(ident));
      list = tmpl.filter(x => !(x[1] < 0 && used.some(u => u[0] === x[0])));
      for (const u of used) {
        let j = 0;
        while (j < list.length && (list[j][1] < 0 || list[j][0] === own || nameOrder(g.names[list[j][0]], g.names[u[0]]) < 0))
          j++;
        list.splice(j, 0, u);
      }
    }
    const res = new Map<number, HoisterTree>(ctx);
    for (const [p, c, t, isNew] of peerAsFb) {
      res.set(p, c);
      if (isNew) {
        fill(c, t, new Map());
      }
    }
    const regs = new Map<number, number>();
    for (const [name, t] of list)
      if (t >= 0)
        regs.set(name, t);
    if (alias.endsWith(WS)) {
      const plain = alias.slice(0, -WS.length);
      if (!regs.has(g.nameId(plain))) {
        const id = `${plain}\u0002${plain}${ident.slice(alias.length)}\u0001`;
        floor.set(id, 1);
        const s = nodes.get(id);
        if (s)
          s.hoistPriority = Math.max(s.hoistPriority ?? 0, 1);
      }
    }
    // a child's identity: its ident and what its peers resolve to; siblings that peer each other in a cycle are
    // never deduplicated (Project.ts: each hash holds the other's fresh virtual locator)
    const loc = new Map<number, string>();
    const onStack = new Set<number>();
    const locOf = (name: number): string | null => {
      const have = loc.get(name);
      if (have !== undefined)
        return have;
      if (onStack.has(name))
        return null;
      const t = regs.get(name)!;
      if (identOf(t) === ident) {
        loc.set(name, locIds.get(n)!);
        return locIds.get(n)!;
      }
      onStack.add(name);
      let cyc = false;
      const parts: Array<string> = [];
      for (const p of entriesOf(t).peers) {
        const r = res.get(p);
        if (r) {
          parts.push(`${p}=${locIds.get(r)}`);
        } else if (regs.has(p) && p !== name) {
          const l = locOf(p);
          if (l === null)
            cyc = true;
          parts.push(`${p}=${l ?? `~`}`);
        } else {
          // Yarn dedupes by what each dependency resolves to: a peer the package takes from its own dependency is that one
          const ft = entriesOf(t).fb.get(p);
          parts.push(ft !== undefined && ft >= 0 ? `${p}=${identOf(ft)}\u0001` : `${p}=-`);
        }
      }
      onStack.delete(name);
      const id = `${identOf(t)}\u0001${parts.join(`,`)}${cyc ? `\u0001${uid.get(n)}` : ``}`;
      loc.set(name, id);
      return id;
    };
    const built = new Map<number, HoisterTree>();
    const fresh: Array<[HoisterTree, number, number]> = [];
    for (const [name, t] of regs) {
      if (t === k && alias === g.names[name]) {
        built.set(name, n);
        continue;
      }
      const [c, isNew] = create(g.names[name], t, locOf(name)!, prio, identOf(t) === ident ? n : null);
      built.set(name, c);
      if (isNew) {
        fresh.push([c, t, name]);
      }
    }
    for (const [name, c] of built)
      res.set(name, c);
    for (const [c, t, name] of fresh) {
      let cctx = ctx;
      if (identOf(t) !== ident) {
        cctx = new Map();
        for (const p of entriesOf(t).peers) {
          const r = ctx.get(p) ?? (p !== name ? built.get(p) : undefined);
          if (r) {
            cctx.set(p, r);
          }
        }
      }
      fill(c, t, cctx);
    }
    for (const [name, t] of list) {
      const c = t < 0 ? res.get(name) : built.get(name);
      if (c) {
        n.dependencies.add(c);
      }
    }
    for (const t of inner.get(k) ?? []) {
      const cctx = new Map<number, HoisterTree>();
      const parts: Array<string> = [];
      for (const p of entriesOf(t).peers) {
        const r = res.get(p);
        if (r)
          cctx.set(p, r);
        parts.push(`${p}=${r ? locIds.get(r) : `-`}`);
      }
      const [c, isNew] = create(aliasOfKey(g.keys[t]), t, `${identOf(t)}\u0001${parts.join(`,`)}`, 1, null);
      if (isNew)
        fill(c, t, cctx);
      n.dependencies.add(c);
    }
  };
  const [tree] = create(aliasOfKey(g.keys[g.root]), g.root, `${identOf(g.root)}\u0001`, 1, null);
  fill(tree, g.root, new Map());
  return {tree, nodes: nodes.size, amb};
}

/** populateNodeModulesTree's walk of a hoister result: [folder, locator] in the order it meets them (graph.ts) */
export function replayLayout(result: HoisterResult): Array<[string, string]> {
  const layout = new Map<string, string>();
  const seen = new Set<HoisterResult>();
  const wsPath = (ref: string) => {
    const p = ref.slice(ref.indexOf(`:`) + 1);
    return p === `.` ? `` : p;
  };
  // a soft link's folder (getTargetLocatorPath): a workspace's path, or a portal or link relative to its workspace
  const softTarget = (ref: string): string | null => {
    if (ref.startsWith(`workspace:`))
      return wsPath(ref);
    const m = /^(?:portal|link):(.*?)::locator=(.*)$/.exec(ref);
    if (!m)
      return null;
    const by = decodeURIComponent(m[2]);
    const at = by.indexOf(`@workspace:`, 1);
    if (at < 0)
      return null;
    const base = wsPath(by.slice(at + 1));
    return ppath.normalize(base ? ppath.join(base as PortablePath, m[1] as PortablePath) : m[1] as PortablePath).replace(/^\.$/, ``);
  };
  const walk = (pkg: HoisterResult, prefix: string) => {
    if (seen.has(pkg))
      return;
    seen.add(pkg);
    const pr = [...pkg.references].sort().join(`#`);
    for (const dep of pkg.dependencies) {
      const dr = [...dep.references].sort();
      if (dep.identName === pkg.identName.replace(WS, ``) && dr.join(`#`) === pr)
        continue;
      const reference = dr[0];
      const location = [prefix, `node_modules`, dep.name].filter(x => x).join(`/`);
      if (!dep.name.endsWith(WS) && !layout.has(location))
        layout.set(location, `${dep.identName}@${reference}`);
      walk(dep, softTarget(reference) ?? location);
    }
  };
  walk(result, ``);
  return [...layout];
}

/** hoist() on a rebuilt tree: its layout */
export function replayHoist(tree: HoisterTree): Array<[string, string]> {
  return replayLayout(hoist(tree, {hoistingLimits: new Map()}));
}

/** a locator as the layouts compare it: the part after the last `#` (virtual instances, patches) */
export const replayLocKey = (l: string) => {
  const at = l.indexOf(`@`, 1);
  const ref = l.slice(at + 1);
  return `${l.slice(0, at)}@${ref.slice(ref.lastIndexOf(`#`) + 1)}`;
};
