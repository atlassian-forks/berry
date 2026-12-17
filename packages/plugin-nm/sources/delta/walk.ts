// Yarn's first-round walk from the project root, for `install --delta`.
//
// hoist.ts breaks a tie between idents of a name (same hoist priority, same number of users) by the
// order buildPreferenceMap's walk first meets them. That walk runs over the input package tree, so a
// change anywhere before a tied ident (a package that now depends on something met later, a workspace
// that moves in the workspace tree) can flip a tie of a name nothing else touches. The bake records the
// input tree at the level the walk needs (package keys and their ordered dependencies) and the
// workspace set; --delta applies B's changes and walks again.
//
// Pure data in, pure data out (no Yarn imports): it runs on the CI path.

/** `${alias}\0${ident}`: a node of the walk (virtual instances of a package share it) */
export type WalkKey = string;

export type WalkWorkspace = {
  /** folder relative to the project root (`` for the root) */
  path: string;
  name: string;
  /** the manifest's `workspaces` patterns */
  patterns: Array<string>;
};

export type WalkRecord = {
  v: 1;
  /** the bake reproduced Yarn's walk, workspace order and workspace tree from this record */
  ok: boolean;
  why?: string;
  names: Array<string>;
  keys: Array<WalkKey>;
  /**
   * per key, flat pairs [name index * 2 + peer, target key index (-1 for a peer, resolved from the
   * parent)], in Yarn's dependency order; every peer any instance of the key resolves (an instance is the key with
   * the peers its parent gives); the inner workspaces of a workspace are left out (rebuilt from the workspace tree)
   */
  e: Array<Array<number>>;
  root: number;
  /** workspaces in Yarn's project order */
  ws: Array<WalkWorkspace>;
  /** how that order comes about: sorted by folder (AFM's ap-yarn-state plugin) or Yarn's own */
  order?: `sorted` | `yarn`;
  /**
   * walkNested against Yarn's own first-round walk at every nested hoisting root of tree A (bake): ok (wsOk for
   * workspace folders) when every such root the simulation is sure about orders each name's idents as Yarn did
   * (absent in older bakes: not used); wsRight lists the workspace folders the simulation got right, wsWrongAt those
   * it got wrong (absent in older bakes, which trust only wsRight when any is wrong)
   */
  nestedCheck?: {ok: boolean, wsOk: boolean, roots: number, wsRoots: number, sure: number, exact: number, wrong: number, wsWrong: number, ms: number, wsRight?: Array<string>, wsWrongAt?: Array<string>};
  /** nestedCheck with walkNested's aliasSelf on (bakes listing `nestedAliasSelf`); nestedCheck stays the old walk's */
  nestedCheckAliasSelf?: WalkRecord[`nestedCheck`];
  /**
   * walkFirst's users per key against Yarn's root preference map (bake), for every key of a name with two idents or
   * more: `wrongNames` lists the names with a key whose number of dependents or of peer dependents is not Yarn's
   * (older bakes kept one instance's entries per key, missing the peers only other instances resolve), whose counts
   * are not used (absent in older bakes: none are)
   */
  usersCheck?: {keys: number, wrong: number, wrongNames: Array<string>, example?: string};
  /**
   * instances.ts's hoist priority of every virtual use outside a workspace folder against Yarn's (bake): `wrongNames`
   * lists the names it gets wrong, whose priority stays unknown at B where tree A's does not stand (absent in older
   * bakes: the model is not used)
   */
  prioCheck?: {uses: number, unknown: number, wrong: number, wrongNames: Array<string>, ms?: number, example?: string};
};

export type Entry = {name: string, target: WalkKey | null, peer: boolean};

export const keyOf = (alias: string, ident: string): WalkKey => `${alias}\u0000${ident}`;
export const aliasOfKey = (k: WalkKey) => k.slice(0, k.indexOf(`\u0000`));
export const identOfKey = (k: WalkKey) => k.slice(k.indexOf(`\u0000`) + 1);

const WS = `$wsroot$`;
export const wsrootKey = (name: string, path: string) => keyOf(`${name}${WS}`, `${name}${WS}@workspace:${path || `.`}`);

/** buildNodeModulesTree's order of a package's dependencies: Yarn's descriptor sort (`name@...`) */
export const descriptorOrder = (a: string, b: string) => {
  const x = `${a}@`;
  const y = `${b}@`;
  return x < y ? -1 : x > y ? 1 : 0;
};
/** a virtual package's regular dependencies come in name order */
export const nameOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Puts a dependency a package or workspace adds into its entries at B in Yarn's order: its own entry first, then
 * peers, then dependencies in descriptor order. A workspace's own link (`name$wsroot$` -> `name@workspace:`) is its
 * self entry; its list may lack one (cleared by focus-recursive, or selfReferences off). Returns false when the
 * entry lands where a package's own entry was taken to be at 0 would put it
 */
export function insertAddedEntry(k: WalkKey, l: Array<Entry>, e: Entry): boolean {
  const after = (j: number) => {
    while (j < l.length && (l[j].peer || descriptorOrder(l[j].name, e.name) < 0))
      j++;
    return j;
  };
  const alias = aliasOfKey(k);
  if (!alias.endsWith(WS)) {
    l.splice(after(1), 0, e);
    return true;
  }
  const own = alias.slice(0, -WS.length);
  const selfTarget = keyOf(own, identOfKey(k).replace(WS, ``));
  const old = after(1);
  let at: number;
  if (!e.peer && e.name === own && e.target === selfTarget)
    at = 0;
  else
    at = after(l.length > 0 && !l[0].peer && l[0].name === own && l[0].target === selfTarget ? 1 : 0);
  l.splice(at, 0, e);
  return at === old;
}

/**
 * The walk graph: the record's flat arrays, with the keys B changes or adds kept aside (the CI path edits a few
 * hundred keys of about 40,000, so nothing is unpacked that is not read)
 */
export class WalkGraph {
  keys: Array<WalkKey>;
  names: Array<string>;
  root: number;
  private flat: Array<Array<number>>;
  private over = new Map<number, Array<number>>();
  private keyIdx: Map<WalkKey, number>;
  private nameIdx: Map<string, number>;
  private identIdx: Map<string, Array<number>> | null = null;

  constructor(rec: WalkRecord) {
    this.keys = [...rec.keys];
    this.names = [...rec.names];
    this.flat = rec.e;
    this.root = rec.root;
    this.keyIdx = new Map(this.keys.map((k, i) => [k, i]));
    this.nameIdx = new Map(this.names.map((n, i) => [n, i]));
  }

  idOf(k: WalkKey) {
    return this.keyIdx.get(k);
  }
  /** a key's index, added (without entries) when new */
  intern(k: WalkKey) {
    let i = this.keyIdx.get(k);
    if (i === undefined) {
      i = this.keys.length;
      this.keys.push(k);
      this.keyIdx.set(k, i);
      this.identIdx?.get(identOfKey(k))?.push(i) ?? this.identIdx?.set(identOfKey(k), [i]);
    }
    return i;
  }
  nameId(n: string) {
    let i = this.nameIdx.get(n);
    if (i === undefined) {
      i = this.names.length;
      this.names.push(n);
      this.nameIdx.set(n, i);
    }
    return i;
  }
  /** flat entries of a key, undefined when nothing describes it */
  list(i: number): Array<number> | undefined {
    return this.over.get(i) ?? this.flat[i];
  }
  has(k: WalkKey) {
    const i = this.keyIdx.get(k);
    return i !== undefined && this.list(i) !== undefined;
  }
  get(k: WalkKey): Array<Entry> | undefined {
    const i = this.keyIdx.get(k);
    const l = i === undefined ? undefined : this.list(i);
    if (!l)
      return undefined;
    const out: Array<Entry> = [];
    for (let j = 0; j < l.length; j += 2)
      out.push({name: this.names[l[j] >> 1], peer: (l[j] & 1) === 1, target: l[j + 1] < 0 ? null : this.keys[l[j + 1]]});
    return out;
  }
  set(k: WalkKey, l: Array<Entry>) {
    const i = this.intern(k);
    const flat: Array<number> = [];
    for (const x of l)
      flat.push(this.nameId(x.name) * 2 + (x.peer ? 1 : 0), x.target === null ? -1 : this.intern(x.target));
    this.over.set(i, flat);
  }
  byIdent(ident: string): Array<WalkKey> {
    if (this.identIdx === null) {
      this.identIdx = new Map();
      for (let i = 0; i < this.keys.length; i++) {
        const id = identOfKey(this.keys[i]);
        const a = this.identIdx.get(id);
        if (a)
          a.push(i);
        else
          this.identIdx.set(id, [i]);
      }
    }
    return (this.identIdx.get(ident) ?? []).map(i => this.keys[i]);
  }
}

/**
 * buildPreferenceMap's users of each key (by key index): the idents of the nodes that have it as a regular
 * dependency (`dependents`) and those it resolves a peer of (`peerDependents`, the input tree's: the peer the
 * instance's parent gives it, whatever the layout makes of it)
 */
export type WalkUsers = Map<number, {d: Set<string>, p: Set<string>}>;

const countUsers = (out: WalkUsers, g: WalkGraph, k: number, list: Array<number>, res: Map<number, number>) => {
  const u = identOfKey(g.keys[k]);
  for (let j = 0; j < list.length; j += 2) {
    const peer = (list[j] & 1) === 1;
    const t = res.get(list[j] >> 1);
    if (t === undefined)
      continue;
    let e = out.get(t);
    if (!e)
      out.set(t, e = {d: new Set(), p: new Set()});
    (peer ? e.p : e.d).add(u);
  }
};

/**
 * buildPreferenceMap's walk from the root (first round), at the key level: the first index of every key.
 * A virtual instance is a key with its peers resolved from its parent; two instances are the same node
 * when they resolve the same peers (Yarn's virtual dedupe), and each distinct one is walked again.
 * `inner` gives the inner workspaces of a workspace key (the hoister adds them after its dependencies).
 */
export function walkFirst(g: WalkGraph, inner: Map<number, Array<number>>, ctxOut?: Map<number, Array<Map<number, number> | null>>, usersOut?: WalkUsers): {pos: Map<WalkKey, number>, missing: Set<WalkKey>} {
  const first = new Int32Array(g.keys.length).fill(-1);
  let n = 0;
  const missing = new Set<WalkKey>();
  const touch = (k: number) => {
    if (first[k] < 0)
      first[k] = n++;
  };
  const seenPlain = new Uint8Array(g.keys.length);
  const seenCtx = new Set<string>();
  const listOf = (k: number): Array<number> => {
    const l = g.list(k);
    if (!l) {
      missing.add(g.keys[k]);
      return [];
    }
    const extra = inner.get(k);
    if (!extra || extra.length === 0)
      return l;
    const out = [...l];
    for (const t of extra)
      out.push(g.nameId(aliasOfKey(g.keys[t])) * 2, t);
    return out;
  };
  // name -> key the instance resolves (its dependencies, its peers from the parent)
  const resolve = (list: Array<number>, ctx: Map<number, number> | null) => {
    const res = new Map<number, number>();
    for (let j = 0; j < list.length; j += 2) {
      const name = list[j] >> 1;
      const t = (list[j] & 1) === 1 ? (ctx?.get(name) ?? -1) : list[j + 1];
      if (t >= 0)
        res.set(name, t);
    }
    return res;
  };
  const ctxFor = (t: number, parentRes: Map<number, number>) => {
    let ctx: Map<number, number> | null = null;
    const l = g.list(t);
    if (l) {
      for (let j = 0; j < l.length; j += 2) {
        if ((l[j] & 1) !== 1)
          continue;
        const r = parentRes.get(l[j] >> 1);
        if (r !== undefined)
          (ctx ??= new Map()).set(l[j] >> 1, r);
      }
    }
    return ctx;
  };
  type Frame = {list: Array<number>, res: Map<number, number>, j: number};
  const stack: Array<Frame> = [];
  const enter = (k: number, ctx: Map<number, number> | null) => {
    touch(k);
    if (ctx === null) {
      if (seenPlain[k])
        return;
      seenPlain[k] = 1;
    } else {
      const id = `${k}:${[...ctx].map(([a, b]) => `${a}=${b}`).sort().join(`,`)}`;
      if (seenCtx.has(id))
        return;
      seenCtx.add(id);
    }
    if (ctxOut) {
      const l = ctxOut.get(k);
      if (l)
        l.push(ctx);
      else
        ctxOut.set(k, [ctx]);
    }
    const list = listOf(k);
    const res = resolve(list, ctx);
    if (usersOut)
      countUsers(usersOut, g, k, list, res);
    stack.push({list, res, j: 0});
  };
  const rootList = listOf(g.root);
  seenPlain[g.root] = 1;
  const rootRes = resolve(rootList, null);
  if (usersOut)
    countUsers(usersOut, g, g.root, rootList, rootRes);
  for (let r = 0; r < rootList.length; r += 2) {
    if ((rootList[r] & 1) === 1 || rootList[r + 1] < 0)
      continue;
    const t0 = rootList[r + 1];
    enter(t0, ctxFor(t0, rootRes));
    while (stack.length > 0) {
      const f = stack[stack.length - 1];
      if (f.j >= f.list.length) {
        stack.pop();
        continue;
      }
      const name = f.list[f.j] >> 1;
      const peer = (f.list[f.j] & 1) === 1;
      f.j += 2;
      const t = f.res.get(name);
      if (t === undefined)
        continue;
      touch(t);
      if (!peer)
        enter(t, ctxFor(t, f.res));
    }
  }
  const pos = new Map<WalkKey, number>();
  for (let k = 0; k < first.length; k++)
    if (first[k] >= 0)
      pos.set(g.keys[k], first[k]);
  return {pos, missing};
}

// ---------------------------------------------------------------------------
// Workspaces: Yarn's project order, buildWorkspaceMap's discovery order and the workspace tree

/** fast-glob's match of a `workspaces` pattern against a path relative to the workspace (dot: false) */
export function globToRegExp(pattern: string): RegExp | null {
  if (/[{}[\]!()+@]/.test(pattern.replace(/^\.\//, ``)))
    return null;
  const segs = pattern.replace(/^\.\//, ``).replace(/\/+$/, ``).split(`/`);
  let re = ``;
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s];
    const last = s === segs.length - 1;
    if (seg === `**`) {
      // zero or more segments, none starting with a dot
      re += last ? `(?:[^/.][^/]*(?:/[^/.][^/]*)*)?` : `(?:[^/.][^/]*/)*`;
      continue;
    }
    let part = ``;
    for (const ch of seg) {
      if (ch === `*`)
        part += `[^/]*`;
      else if (ch === `?`)
        part += `[^/]`;
      else
        part += ch.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`);
    }
    // a wildcard does not match a leading dot
    if (seg.startsWith(`*`) || seg.startsWith(`?`))
      part = `(?!\\.)${part}`;
    re += part + (last ? `` : `/`);
  }
  return new RegExp(`^${re}$`);
}

// Workspace.ts isLiteralPath: such a pattern is checked as a folder, not globbed
const NON_LITERAL_SEGMENTS = new Set([``, `.`, `node_modules`, `.git`, `.yarn`]);
const isLiteral = (p: string) => /^[a-zA-Z0-9_@.\-/]+$/.test(p) && p.split(`/`).every(seg => !NON_LITERAL_SEGMENTS.has(seg));

/** posix relative path from `from` to `to` (both relative to the project root) */
export function relativePath(from: string, to: string) {
  const a = from === `` ? [] : from.split(`/`);
  const b = to === `` ? [] : to.split(`/`);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i])
    i++;
  return [...a.slice(i).map(() => `..`), ...b.slice(i)].join(`/`);
}

const joinPath = (base: string, rel: string) => {
  const out = base === `` ? [] : base.split(`/`);
  for (const seg of rel.split(`/`)) {
    if (seg === `` || seg === `.`)
      continue;
    if (seg === `..`)
      out.pop();
    else
      out.push(seg);
  }
  return out.join(`/`);
};

/**
 * Workspace.setup's workspacesCwds: folders matching the patterns (literal ones as written) that hold a
 * workspace, sorted by the path relative to the workspace. Null when a pattern is beyond this matcher.
 */
export function workspaceCwds(ws: WalkWorkspace, all: Set<string>): Array<string> | null {
  if (ws.patterns.length === 0)
    return [];
  if (ws.patterns.some(p => p.startsWith(`!`)))
    return null;
  const rels: Array<string> = [];
  const literal = ws.patterns.filter(isLiteral);
  const globs: Array<RegExp> = [];
  for (const p of ws.patterns.filter(p => !isLiteral(p))) {
    const re = globToRegExp(p);
    if (re === null)
      return null;
    // a glob reaching above the workspace is matched as fast-glob writes it (`../x/...`)
    globs.push(re);
  }
  const seen = new Set<string>();
  for (const p of literal) {
    const abs = joinPath(ws.path, p);
    if (all.has(abs) && !seen.has(p)) {
      seen.add(p);
      rels.push(p);
    }
  }
  if (globs.length > 0) {
    for (const cand of all) {
      if (cand === ws.path)
        continue;
      const rel = relativePath(ws.path, cand);
      if (seen.has(rel))
        continue;
      if (globs.some(re => re.test(rel))) {
        seen.add(rel);
        rels.push(rel);
      }
    }
  }
  rels.sort();
  const out: Array<string> = [];
  const dedupe = new Set<string>();
  for (const r of rels) {
    const abs = joinPath(ws.path, r);
    if (!dedupe.has(abs)) {
      dedupe.add(abs);
      out.push(abs);
    }
  }
  return out;
}

/** AFM's ap-yarn-state plugin: project.workspaces sorted by relativeCwd, the root first */
export function sortedWorkspaceOrder(paths: Iterable<string>): Array<string> {
  const rest = [...paths].filter(p => p !== ``).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return [``, ...rest];
}

/** Project.setupWorkspaces: claimed level by level, added depth-first */
export function projectOrder(byPath: Map<string, WalkWorkspace>, cwdsOf: (ws: WalkWorkspace) => Array<string> | null): Array<string> | null {
  const children = new Map<string, Array<string>>();
  const claimed = new Set<string>([``]);
  let level = [``];
  while (level.length > 0) {
    const next: Array<string> = [];
    for (const p of level) {
      const ws = byPath.get(p);
      if (!ws)
        return null;
      const cwds = cwdsOf(ws);
      if (cwds === null)
        return null;
      const owned: Array<string> = [];
      for (const c of cwds) {
        if (claimed.has(c))
          continue;
        claimed.add(c);
        owned.push(c);
        next.push(c);
      }
      children.set(p, owned);
    }
    level = next;
  }
  const out: Array<string> = [];
  const add = (p: string) => {
    out.push(p);
    for (const c of children.get(p) ?? [])
      add(c);
  };
  add(``);
  return out;
}

/**
 * The folder buildWorkspaceMap files a soft package under in its workspace tree: a workspace's, or an internal
 * portal's (`portal:<rel>::locator=<workspace>`, relative to the workspace that lists it; isExternalSoftLink leaves
 * out one outside the project). Null for anything else, or a portal whose folder cannot be told from its ident.
 */
export function workspaceLikePath(ident: string): string | null {
  const w = ident.indexOf(`@workspace:`, 1);
  if (w >= 0) {
    const p = ident.slice(w + `@workspace:`.length);
    return p === `.` ? `` : p;
  }
  const at = ident.indexOf(`@portal:`, 1);
  if (at < 0)
    return null;
  const m = /^([^:]*)::locator=([^&]+)$/.exec(ident.slice(at + `@portal:`.length));
  if (!m || m[1].startsWith(`/`))
    return null;
  let parent: string;
  try {
    parent = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  const pw = parent.indexOf(`@workspace:`, 1);
  if (pw < 0)
    return null;
  const base = parent.slice(pw + `@workspace:`.length);
  const out = base === `.` || base === `` ? [] : base.split(`/`);
  for (const seg of m[1].split(`/`)) {
    if (seg === `` || seg === `.`)
      continue;
    if (seg === `..`) {
      if (out.length === 0)
        return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join(`/`);
}

/** an internal portal's `$wsroot$` key: the node buildPackageTree makes for it as an inner workspace of its parent */
export const portalRootKey = (ident: string): WalkKey => {
  const name = nameOfIdent(ident);
  return keyOf(`${name}${WS}`, `${name}${WS}${ident.slice(name.length)}`);
};

/**
 * buildWorkspaceMap's discovery: a depth-first visit from every workspace in project order through
 * regular dependencies (a workspace's own dependencies are those of its `$wsroot$` key); the order a
 * workspace folder, or an internal portal's (a workspace-like folder: 0904 to 0930 have
 * confluence/eslint-plugin-check-bifrost), is first met in. `portals` gets the `$wsroot$` key of each folder only a
 * portal holds (a workspace at the same folder wins, as in buildWorkspaceMap)
 */
export function discoveryOrder(g: WalkGraph, order: Array<string>, nameOf: (path: string) => string | undefined, portals?: Map<string, WalkKey>): Array<string> {
  const out: Array<string> = [];
  const found = new Set<string>();
  const seen = new Set<string>();
  // a key's ident, sliced once per key (the visit crosses every edge)
  const identAt: Array<string | undefined> = [];
  const identOf = (t: number) => identAt[t] ??= identOfKey(g.keys[t]);
  const wsPathOfIdent = (ident: string) => {
    const at = ident.indexOf(`@workspace:`);
    if (at < 0)
      return null;
    const p = ident.slice(at + `@workspace:`.length);
    return p === `.` ? `` : p;
  };
  const portalKeys = new Map<string, WalkKey>();
  const listOfIdent = (i: string, p: string | null): Array<number> | undefined => {
    if (p !== null) {
      const k = p === `` ? g.root : g.idOf(wsrootKey(nameOfIdent(i), p));
      return k === undefined ? undefined : g.list(k);
    }
    const own = g.idOf(keyOf(nameOfIdent(i), i));
    if (own !== undefined && g.list(own))
      return g.list(own);
    const any = g.byIdent(i).map(k => g.idOf(k)!).find(k => g.list(k));
    return any === undefined ? undefined : g.list(any);
  };
  const stack: Array<{list: Array<number>, j: number}> = [];
  const open = (i: string) => {
    if (seen.has(i))
      return;
    seen.add(i);
    const p = wsPathOfIdent(i);
    if (p !== null && !found.has(p)) {
      found.add(p);
      out.push(p);
    }
    if (p === null && i.includes(`@portal:`)) {
      const pp = workspaceLikePath(i);
      if (pp !== null) {
        if (!found.has(pp)) {
          found.add(pp);
          out.push(pp);
        }
        if (!portalKeys.has(pp))
          portalKeys.set(pp, portalRootKey(i));
      }
    }
    stack.push({list: listOfIdent(i, p) ?? [], j: 0});
  };
  for (const p of order) {
    open(`${nameOf(p)}@workspace:${p || `.`}`);
    while (stack.length > 0) {
      const f = stack[stack.length - 1];
      if (f.j >= f.list.length) {
        stack.pop();
        continue;
      }
      const peer = (f.list[f.j] & 1) === 1;
      const t = f.list[f.j + 1];
      f.j += 2;
      if (peer || t < 0)
        continue;
      open(identOf(t));
    }
  }
  if (portals)
    for (const [pp, k] of portalKeys)
      if (nameOf(pp) === undefined)
        portals.set(pp, k);
  return out;
}

/** the `$wsroot$` key of a workspace-like folder: its workspace's, else the portal's (discoveryOrder `portals`) */
export const workspaceLikeKey = (p: string, nameOf: (path: string) => string | undefined, portals: Map<string, WalkKey>): WalkKey | null => {
  const n = nameOf(p);
  if (n !== undefined)
    return wsrootKey(n, p);
  return portals.get(p) ?? null;
};

const nameOfIdent = (ident: string) => ident.slice(0, ident.indexOf(`@`, 1));

/** buildWorkspaceMap's tree: path segments in discovery order, each workspace under its nearest workspace above */
export function innerWorkspaces(discovered: Array<string>): Map<string, Array<string>> {
  type Node = {children: Map<string, Node>, ws?: string};
  const top: Node = {children: new Map()};
  for (const p of discovered) {
    let n = top;
    for (const seg of p === `` ? [] : p.split(`/`)) {
      let c = n.children.get(seg);
      if (!c) {
        c = {children: new Map()};
        n.children.set(seg, c);
      }
      n = c;
    }
    n.ws = p;
  }
  const out = new Map<string, Array<string>>();
  const add = (n: Node, parent: string) => {
    if (n.ws !== undefined && n !== top) {
      let l = out.get(parent);
      if (!l) {
        l = [];
        out.set(parent, l);
      }
      l.push(n.ws);
    }
    for (const c of n.children.values())
      add(c, n.ws !== undefined ? n.ws : parent);
  };
  for (const c of top.children.values())
    add(c, top.ws ?? ``);
  return out;
}

// ---------------------------------------------------------------------------
// Yarn's first-round walk from a nested hoisting root, from the layout

export type NestedWalk = {
  /** key -> [first, end]: the first index the walk met the key at, and the key count when its first walk ended */
  pos: Map<WalkKey, [number, number]>;
  /** what the layout could not answer (each makes the walk unsure) */
  anomalies: Record<string, number>;
  example?: string;
  /** nodes walked */
  instances: number;
  /** keys the walk graph does not describe (the caller may describe them and walk again) */
  missing: Set<WalkKey>;
  /** alias folders' self-references met (in place only with aliasSelf on) */
  aliasSelf: number;
};

export type NestedWalkInput = {
  g: WalkGraph;
  /** the hoisting root's container */
  c: string;
  startKey: WalkKey;
  /**
   * the nearest container on a folder's chain (the folder itself first) whose node_modules holds the name, with
   * the ident there (the final layout)
   */
  resolve: (folder: string, name: string) => [string, string] | null;
  /** the hoisting root's own peers (name index -> key index), see rootPeerCandidates */
  rootPeers: Map<number, number>;
  /** a workspace key's inner workspaces (walkFirst's `inner`) */
  inner?: Map<number, Array<number>>;
  limit?: number;
  /**
   * the name being placed, whose tie the walk orders: its folders inside c are still tree A's or a placement
   * round's, so an ident there that differs from the walk graph's is not an anomaly (planner/walkAtB.ts checks the order again
   * on the settled layout, without this)
   */
  laxName?: string;
  /**
   * the container above c (its parent in the layout): a dependency with peers found inside c whose ident the nearest
   * holder above c also has, and whose peers the round above took, was merged there in that round
   */
  above?: string | null;
  /**
   * a package's dependency on itself under its own name, from a folder of it under another name (an npm alias: the
   * input tree's self-reference): hoist.ts never hoists a self-reference, so the walk meets it in place below the
   * alias. Off: walked as any dependency, as bakes without `nestedAliasSelf` in the header's `records` checked it
   */
  aliasSelf?: boolean;
};

/**
 * buildPreferenceMap's walk from the hoisting root at container `c` (first round). hoistTo(c) runs once the
 * hoisting roots above c have hoisted what they can, so its walk sees c's subtree without what they took:
 * hoisting only moves a package up, and what the roots at and below c hoist comes after the walk, so a
 * dependency that ends up inside c's subtree in the final layout was still in place then. One that ends
 * up outside it was taken in the first round, unless a node on its path to c held another ident of its name
 * (hoist.ts will not hoist it past that node, which shadows it; the move comes in a later round, once hoisting
 * at c has taken the user out from under that node). hoist.ts decouples (clones) every node it descends into
 * while hoisting, so the subtree is a tree, one node per path, and no node is walked once for all its users
 * as at the root. A node whose aliased locator is already on the path is not descended into: it is still
 * the input tree's node, with all its dependencies, shared (walked as walkFirst walks).
 */
export function walkNested({g, c, startKey, resolve, rootPeers, inner, limit = 2_000_000, laxName, above, aliasSelf = false}: NestedWalkInput): NestedWalk {
  // a workspace's inner workspaces come after its dependencies (walkFirst's `inner`)
  const listOf = (k: number): Array<number> | undefined => {
    const l = g.list(k);
    const extra = inner?.get(k);
    if (!l || !extra || extra.length === 0)
      return l;
    const out = [...l];
    for (const t of extra)
      out.push(g.nameId(aliasOfKey(g.keys[t])) * 2, t);
    return out;
  };
  const anomalies: Record<string, number> = {};
  let example: string | undefined;
  const missing = new Set<WalkKey>();
  const flag = (what: string, detail: string) => {
    anomalies[what] = (anomalies[what] ?? 0) + 1;
    example ??= `${what}: ${detail}`;
    if (what === `missing` || what === `start`)
      missing.add(detail);
  };
  const first = new Map<number, [number, number]>();
  let n = 0;
  const touch = (k: number) => {
    if (!first.has(k))
      first.set(k, [n++, -1]);
  };
  const ended = (k: number) => {
    const e = first.get(k)!;
    if (e[1] < 0)
      e[1] = n;
  };
  const inside = (container: string) => container === c || container.startsWith(`${c}/`);
  const folderOfDep = (container: string, name: string) => container === `` ? `node_modules/${name}` : `${container}/node_modules/${name}`;
  let instances = 0;
  let selfMet = 0;
  const start = g.idOf(startKey);
  if (start === undefined || !listOf(start)) {
    flag(`start`, startKey);
    return {pos: new Map(), anomalies, example, instances, missing, aliasSelf: 0};
  }

  // the input tree's own nodes (original mode): shared, walked once per node (a key and its peers)
  const seenPlain = new Set<number>();
  const seenCtx = new Set<string>();
  const resolveList = (list: Array<number>, ctx: Map<number, number> | null) => {
    const res = new Map<number, number>();
    for (let j = 0; j < list.length; j += 2) {
      const name = list[j] >> 1;
      const t = (list[j] & 1) === 1 ? (ctx?.get(name) ?? -1) : list[j + 1];
      if (t >= 0)
        res.set(name, t);
    }
    return res;
  };
  const ctxFor = (t: number, parentRes: Map<number, number>) => {
    let ctx: Map<number, number> | null = null;
    const l = g.list(t);
    if (l) {
      for (let j = 0; j < l.length; j += 2) {
        if ((l[j] & 1) !== 1)
          continue;
        const r = parentRes.get(l[j] >> 1);
        if (r !== undefined)
          (ctx ??= new Map()).set(l[j] >> 1, r);
      }
    }
    return ctx;
  };
  const walkOriginal = (k0: number, ctx0: Map<number, number> | null) => {
    type Frame = {k: number, list: Array<number>, res: Map<number, number>, j: number};
    const stack: Array<Frame> = [];
    const enter = (k: number, ctx: Map<number, number> | null) => {
      touch(k);
      const id = ctx === null ? null : `${k}:${[...ctx].map(([a, b]) => `${a}=${b}`).sort().join(`,`)}`;
      if (id === null ? seenPlain.has(k) : seenCtx.has(id))
        return;
      if (id === null)
        seenPlain.add(k);
      else
        seenCtx.add(id);
      instances++;
      const list = listOf(k);
      if (!list) {
        flag(`missing`, g.keys[k]);
        ended(k);
        return;
      }
      stack.push({k, list, res: resolveList(list, ctx), j: 0});
    };
    enter(k0, ctx0);
    while (stack.length > 0) {
      const f = stack[stack.length - 1];
      if (f.j >= f.list.length) {
        ended(f.k);
        stack.pop();
        continue;
      }
      const name = f.list[f.j] >> 1;
      const peer = (f.list[f.j] & 1) === 1;
      f.j += 2;
      const t = f.res.get(name);
      if (t === undefined)
        continue;
      touch(t);
      if (!peer)
        enter(t, ctxFor(t, f.res));
    }
  };

  const startList = listOf(start)!;

  // the decoupled tree (tree mode): a node per path, at its folder in the final layout
  type TFrame = {k: number, folder: string, list: Array<number>, j: number, id: string, res: Map<number, number>};
  const onPath = new Map<string, number>();
  const idOf = (k: number, res: Map<number, number>, list: Array<number>) => {
    // the aliased locator: the key and, for a virtual instance, the peers it resolves
    let id = `${k}`;
    for (let j = 0; j < list.length; j += 2)
      if ((list[j] & 1) === 1)
        id += `,${list[j] >> 1}=${res.get(list[j] >> 1) ?? -1}`;
    return id;
  };
  // a node's dependencies by name as the input tree has them: its own, and its peers from its parent's (a peer
  // the parent does not have is not there, whatever the layout resolves it to)
  const resOf = (list: Array<number>, parentRes: Map<number, number>) => {
    const res = new Map<number, number>();
    for (let j = 0; j < list.length; j += 2) {
      const name = list[j] >> 1;
      if ((list[j] & 1) === 1) {
        const t = parentRes.get(name);
        if (t !== undefined)
          res.set(name, t);
      } else if (list[j + 1] >= 0) {
        res.set(name, list[j + 1]);
      }
    }
    return res;
  };
  const stack: Array<TFrame> = [];
  // frames met in place outside c (shadowed on the way)
  let outside = 0;
  const push = (k: number, folder: string, list: Array<number>, id: string, res: Map<number, number>) => {
    if (!inside(folder))
      outside++;
    instances++;
    onPath.set(id, (onPath.get(id) ?? 0) + 1);
    stack.push({k, folder, list, j: 0, id, res});
  };
  // the hoisting root is in buildPreferenceMap's seen set from the start: met again, it is only touched
  const rootRes = resOf(startList, rootPeers);
  const rootId = idOf(start, rootRes, startList);
  push(start, c, startList, rootId, rootRes);
  // whether a node on the path from c to the current node's parent holds another ident of the name, kept there
  const shadowed = (nameIdx: number, ident: string) => {
    const name = g.names[nameIdx];
    for (let s = 0; s < stack.length - 1; s++) {
      const fr = stack[s];
      const t = fr.res.get(nameIdx);
      if (t === undefined || identOfKey(g.keys[t]) === ident)
        continue;
      const r = resolve(fr.folder, name);
      if (r !== null && r[1] === identOfKey(g.keys[t]))
        return true;
    }
    return false;
  };
  // whether the node that gives the walked package its peer is still inside c: the nearest frame (the parent first)
  // that is that package or has it as its own dependency (a frame that passes it on as a peer of its own defers to
  // its parent); a frame is a node in place inside c, and so is a dependency the layout keeps inside c
  const peerPinned = (pn: number) => {
    for (let s = stack.length - 1; s >= 0; s--) {
      const fr = stack[s];
      if (aliasOfKey(g.keys[fr.k]) === g.names[pn])
        return true;
      let own = false;
      let passed = false;
      for (let j = 0; j < fr.list.length; j += 2) {
        if ((fr.list[j] >> 1) !== pn)
          continue;
        if ((fr.list[j] & 1) === 1)
          passed = true;
        else
          own = true;
      }
      if (own) {
        const r = resolve(fr.folder, g.names[pn]);
        return r !== null && inside(r[0]);
      }
      if (!passed)
        return false;
    }
    return false;
  };
  // hoist.ts moves a package with peers above c only with each peer its parent gives it (the peer promise): not while
  // the node giving a peer is still inside c, nor when a peer resolves to another ident from above
  const mayMergeAbove = (k: number, parentRes: Map<number, number>, from: string) => {
    const l = g.list(k)!;
    for (let j = 0; j < l.length; j += 2) {
      if ((l[j] & 1) !== 1)
        continue;
      const t = parentRes.get(l[j] >> 1);
      if (t === undefined)
        continue;
      if (peerPinned(l[j] >> 1))
        return false;
      const up = resolve(from, g.names[l[j] >> 1]);
      if (up === null || up[1] !== identOfKey(g.keys[t]))
        return false;
    }
    return true;
  };
  // a package with peers has an instance per peer context: two folders of its ident can hold different ones
  const hasPeers = (k: number) => {
    const l = g.list(k);
    if (!l)
      return false;
    for (let j = 0; j < l.length; j += 2)
      if ((l[j] & 1) === 1)
        return true;
    return false;
  };
  while (stack.length > 0) {
    if (instances > limit) {
      flag(`limit`, `${instances} nodes`);
      break;
    }
    const f = stack[stack.length - 1];
    if (f.j >= f.list.length) {
      if (stack.length > 1)
        ended(f.k);
      const left = (onPath.get(f.id) ?? 1) - 1;
      if (left > 0)
        onPath.set(f.id, left);
      else
        onPath.delete(f.id);
      if (!inside(f.folder))
        outside--;
      stack.pop();
      continue;
    }
    const top = stack.length === 1;
    const nameIdx = f.list[f.j] >> 1;
    const peer = (f.list[f.j] & 1) === 1;
    const target = f.list[f.j + 1];
    f.j += 2;
    const name = g.names[nameIdx];
    if (peer) {
      // the hoisting root's own peers are not walked; another node's are met (never hoisted away)
      if (top)
        continue;
      const t = f.res.get(nameIdx);
      if (t !== undefined)
        touch(t);
      continue;
    }
    if (target < 0)
      continue;
    // a package's dependency on itself: the node itself, met again
    if (target === f.k && name === aliasOfKey(g.keys[f.k])) {
      touch(target);
      continue;
    }
    const ident = identOfKey(g.keys[target]);
    // an inner workspace (walkFirst's `inner`): its `$wsroot$` node stays under its parent workspace's node (the
    // hoister never hoists a workspace) and has no node_modules folder, it is walked at the workspace's own folder
    if (name.endsWith(WS)) {
      const path = workspaceLikePath(ident);
      if (path === null || !inside(path)) {
        flag(`unresolved`, `${name} from ${f.folder}`);
        continue;
      }
      touch(target);
      const list = listOf(target);
      if (!list) {
        flag(`missing`, g.keys[target]);
        continue;
      }
      const res = resOf(list, f.res);
      const id = idOf(target, res, list);
      if (onPath.has(id))
        continue;
      push(target, path, list, id, res);
      continue;
    }
    const r = resolve(f.folder, name);
    if (r === null) {
      // a workspace's link to a workspace (its own package among them: populateNodeModulesTree makes no folder for
      // it) is a leaf in the hoister's tree
      if (ident.includes(`@workspace:`) && !(g.list(target)?.length)) {
        touch(target);
        continue;
      }
      flag(`unresolved`, `${name} from ${f.folder}`);
      continue;
    }
    let folder = folderOfDep(r[0], name);
    // a node met in place outside c (shadowed on the way, moved up in a later round) took the dependencies the layout
    // keeps inside its own folder along with it: they were in place too
    const moved = outside > 0 && !inside(r[0]) && stack.some(fr => !inside(fr.folder) && (r[0] === fr.folder || r[0].startsWith(`${fr.folder}/`)));
    // an alias folder's self-reference (the layout resolves the name to the folder itself): never hoisted
    const isAliasSelf = r[0] === f.folder && r[1] === ident && ident === identOfKey(g.keys[f.k]);
    if (isAliasSelf)
      selfMet++;
    if (aliasSelf && isAliasSelf) {
      // met in place
    } else if (moved) {
      if (r[1] !== ident && name !== laxName)
        flag(`ident`, `${name} from ${f.folder}: layout ${r[1]}, walk graph ${ident}`);
    } else if (!inside(r[0]) && name === laxName && r[1] !== ident) {
      // the name being placed, whose folders are not placed yet: a holder above c with another ident did not take
      // it, so the walk met it under its parent
      folder = folderOfDep(f.folder, name);
    } else if (!inside(r[0])) {
      // taken in the first round, unless shadowed on the way
      if (!shadowed(nameIdx, ident))
        continue;
    } else if (r[1] !== ident && name !== laxName) {
      flag(`ident`, `${name} from ${f.folder}: layout ${r[1]}, walk graph ${ident}`);
    } else if (above !== undefined && above !== null && name !== laxName && hasPeers(target)) {
      const up = resolve(above, name);
      // the nearest holder above c has its ident, and every peer it gets is given by a node the round above took
      // (to the same idents there): that round merged this instance there too; the folder inside c holds another
      if (up !== null && up[1] === ident && mayMergeAbove(target, f.res, above)) {
        if (!shadowed(nameIdx, ident))
          continue;
      }
    }
    touch(target);
    const list = listOf(target);
    if (!list) {
      flag(`missing`, g.keys[target]);
      continue;
    }
    const res = resOf(list, f.res);
    const id = idOf(target, res, list);
    if (onPath.has(id)) {
      // hoist.ts did not descend into it: the input tree's own node
      if (id !== rootId)
        walkOriginal(target, ctxFor(target, f.res));
      continue;
    }
    push(target, folder, list, id, res);
  }
  const pos = new Map<WalkKey, [number, number]>();
  for (const [k, v] of first)
    pos.set(g.keys[k], v);
  return {pos, anomalies, example, instances, missing, aliasSelf: selfMet};
}

/**
 * The peers the input tree gives the node at container c: those of an instance of its key (walkFirst's ctxOut)
 * whose provided peers the layout resolves the same way from c's parent (Yarn's peer promise). Distinct
 * candidates, or the layout's own answer when no instance fits (`fits` false).
 */
export function rootPeerCandidates(g: WalkGraph, c: string, startKey: WalkKey, resolve: (folder: string, name: string) => [string, string] | null, rootCtxs: Array<Map<number, number> | null> | undefined): {candidates: Array<Map<number, number>>, fits: boolean} {
  const start = g.idOf(startKey);
  const list = start === undefined ? undefined : g.list(start);
  if (!list)
    return {candidates: [new Map()], fits: true};
  const peerNames: Array<number> = [];
  for (let j = 0; j < list.length; j += 2)
    if ((list[j] & 1) === 1)
      peerNames.push(list[j] >> 1);
  if (peerNames.length === 0)
    return {candidates: [new Map()], fits: true};
  const parent = c.slice(0, c.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
  const layoutOf = new Map<number, number | null>();
  for (const p of peerNames) {
    const r = resolve(parent, g.names[p]);
    layoutOf.set(p, r === null ? null : g.intern(keyOf(g.names[p], r[1])));
  }
  const out = new Map<string, Map<number, number>>();
  for (const ctx of rootCtxs ?? []) {
    if (!peerNames.every(p => ctx?.get(p) === undefined || ctx.get(p) === layoutOf.get(p)))
      continue;
    const m = new Map<number, number>();
    for (const p of peerNames) {
      const v = ctx?.get(p);
      if (v !== undefined)
        m.set(p, v);
    }
    out.set([...m].map(([a, b]) => `${a}=${b}`).join(`,`), m);
  }
  if (out.size > 0)
    return {candidates: [...out.values()], fits: true};
  const m = new Map<number, number>();
  for (const [p, t] of layoutOf)
    if (t !== null)
      m.set(p, t);
  return {candidates: [m], fits: false};
}
