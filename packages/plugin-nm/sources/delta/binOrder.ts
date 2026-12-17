// Which package `install --delta` links when two packages in one `node_modules` have the same bin name.
//
// Pure data in, pure data out (no Yarn imports), like placer.ts.
//
// Yarn's rule (NodeModulesLinker.ts createBinSymlinkMap over buildLocationTree): a workspace's own bins win
// in its `node_modules/.bin`; otherwise the children of `<container>/node_modules` are visited in the order
// buildLocationTree created them, and one child's bin overrides another's by the running Yarn's rule (binRule.ts:
// the last child wins in the fork, the first from Yarn 4.18; a scope directory counts as one child, its members in
// their own creation order). buildLocationTree walks the locator map in the order
// populateNodeModulesTree first met each locator (a DFS of the hoisted tree) and, per locator, its folders
// in descending path order; a child is created by the first folder at or below it. So a child's place is
// the first appearance, in that DFS, of any locator in its subtree.
//
// `install --delta` knows tree A's DFS order (bake) and the folder delta, not B's DFS. The model: folders
// that keep their ident keep their relative DFS order; a folder new at B, or whose ident changes (another
// locator, which the hoister may meet elsewhere), falls inside the subtree of its nearest container that keeps
// its ident; a folder whose ident does not change keeps
// its locator, so a folder new at B is met no later than one that keeps the same locator (a locator without
// `#`: no virtual instance or patch). Each child gets a range for its place at B, and a winner is only given when the ranges
// decide it; otherwise the caller falls back to a normal install.

import {ruleHit} from './rules';

// placer.ts hoisterIdentOf (the folder idents at B): the reference after its first `#`
const identOfLocator = (l: string) => {
  const at = l.indexOf(`@`, 1);
  const ref = l.slice(at + 1);
  const h = ref.indexOf(`#`);
  return h >= 0 ? `${l.slice(0, at)}@${ref.slice(h + 1)}` : l;
};

const hostOf = (folder: string) => {
  const idx = folder.lastIndexOf(`node_modules/`);
  return folder.slice(0, idx).replace(/\/$/, ``);
};

export class BinOrderModel {
  /** container -> [first, last] DFS index at A of the folders below it */
  private intervals = new Map<string, [number, number]>();
  private bByIdent = new Map<string, Array<string>>();
  private places = new Map<string, [number, number]>();
  private order: Map<string, number>;
  private locA: Map<string, string>;
  private changes: Set<string>;
  private foldersB: Map<string, string>;
  private rootOriginalsEnd: number | null;
  private rootOriginals: Set<string>;
  private wsWindows: Map<string, [number, number]> | null;
  private innerOrderB: Map<string, Array<string>> | null;
  private parentWsB: Map<string, string> | null = null;
  private firstWins: boolean;

  /**
   * @param order tree A's folders -> index in Yarn's DFS order
   * @param locA tree A's folders -> locator
   * @param changes folders whose ident differs at B (added, changed or removed)
   * @param foldersB every folder at B with its ident
   * @param rootOriginalsEnd tree A's last DFS index inside the subtrees of the root's own dependencies (the
   * root keeps those first, hoisted packages follow), or null
   * @param rootOriginals names the root depends on itself at B (a new folder of one may sit among them)
   * @param firstWins the running Yarn links the first provider in creation order, not the last (binRule.ts)
   */
  constructor(order: Map<string, number>, locA: Map<string, string>, changes: Set<string>, foldersB: Map<string, string>, {rootOriginalsEnd = null, rootOriginals = new Set(), wsWindows = null, innerOrderB = null, firstWins = false}: {rootOriginalsEnd?: number | null, rootOriginals?: Set<string>, wsWindows?: Map<string, [number, number]> | null, innerOrderB?: Map<string, Array<string>> | null, firstWins?: boolean} = {}) {
    this.firstWins = firstWins;
    this.wsWindows = wsWindows;
    this.innerOrderB = innerOrderB;
    this.rootOriginalsEnd = rootOriginalsEnd;
    this.rootOriginals = rootOriginals;
    this.order = order;
    this.locA = locA;
    this.changes = changes;
    this.foldersB = foldersB;
    for (const [f, i] of order) {
      let c = hostOf(f);
      for (;;) {
        const v = this.intervals.get(c);
        if (!v) {
          this.intervals.set(c, [i, i]);
        } else {
          v[0] = Math.min(v[0], i);
          v[1] = Math.max(v[1], i);
        }
        if (c === ``)
          break;
        c = hostOf(c);
      }
    }
    for (const [f, i] of foldersB) {
      let l = this.bByIdent.get(i);
      if (!l)
        this.bByIdent.set(i, l = []);
      l.push(f);
    }
  }

  /** range of a folder's DFS place at B, in tree A's indices (x.5: between two of A's folders) */
  pos(f: string): [number, number] {
    // a folder whose ident changes holds another locator at B, which Yarn's hoister may meet elsewhere: placed as new
    const o = this.order.get(f);
    if (typeof o !== `undefined` && !this.changes.has(f))
      return [o, o];
    let c = hostOf(f);
    for (;;) {
      const oc = this.order.get(c);
      if (typeof oc !== `undefined` && !this.changes.has(c))
        return [oc + 0.5, (this.intervals.get(c)?.[1] ?? oc) + 0.5];
      if (c === ``) {
        // below a root folder that is new at B: a hoisted one comes after the root's own dependencies
        const top = /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f);
        if (top !== null && this.rootOriginalsEnd !== null && !this.rootOriginals.has(top[1]))
          return [this.rootOriginalsEnd + 0.5, Infinity];
        return [-0.5, Infinity];
      }
      if (!c.includes(`node_modules`)) {
        // a workspace folder: its subtree is one stretch of the DFS, known from the bake even when it holds no
        // folder at A ([first, end) of A's indices); older states: the span of its folders at A
        const w = this.wsWindows?.get(c);
        if (w)
          return [w[0] - 0.5, w[1] - 0.5];
        const nw = this.newWorkspaceRange(c);
        if (nw !== null)
          return nw;
        const iv = this.intervals.get(c);
        if (iv && this.wsWindows === null)
          return [iv[0] - 0.5, iv[1] + 0.5];
        // a workspace new at B, or a folder that is no workspace: the nearest workspace folder above
        c = c.includes(`/`) ? c.slice(0, c.lastIndexOf(`/`)) : ``;
        continue;
      }
      c = hostOf(c);
    }
  }

  /**
   * A workspace new at B (no stretch at A): a workspace node lists its own dependencies, then its inner workspaces
   * in Yarn's order (walk.ts innerWorkspaces at B), so its stretch sits between those of its neighbours there
   */
  private newWorkspaceRange(c: string): [number, number] | null {
    if (this.wsWindows === null || this.innerOrderB === null)
      return null;
    if (this.parentWsB === null) {
      this.parentWsB = new Map();
      for (const [p, l] of this.innerOrderB)
        for (const x of l)
          this.parentWsB.set(x, p);
    }
    const parent = this.parentWsB.get(c);
    if (typeof parent === `undefined`)
      return null;
    const sibs = this.innerOrderB.get(parent)!;
    const at = sibs.indexOf(c);
    let lo: number | null = null;
    let hi: number | null = null;
    for (let j = at - 1; j >= 0 && lo === null; j--) {
      const w = this.wsWindows.get(sibs[j]);
      if (w)
        lo = w[1] - 0.5;
    }
    for (let j = at + 1; j < sibs.length && hi === null; j++) {
      const w = this.wsWindows.get(sibs[j]);
      if (w)
        hi = w[0] - 0.5;
    }
    const pw = parent === `` ? null : (this.wsWindows.get(parent) ?? null);
    const pr = parent === `` || pw !== null ? null : this.newWorkspaceRange(parent);
    if (lo === null)
      lo = parent === `` ? -0.5 : pw !== null ? pw[0] - 0.5 : pr !== null ? pr[0] : -0.5;
    if (hi === null)
      hi = parent === `` ? (this.rootOriginalsEnd !== null ? this.rootOriginalsEnd + 0.5 : Infinity) : pw !== null ? pw[1] - 0.5 : pr !== null ? pr[1] : Infinity;
    return lo <= hi ? [lo, hi] : null;
  }

  /** range of the first appearance at B of the locator in folder `g` at B */
  firstOf(g: string): [number, number] {
    const same = this.bByIdent.get(this.foldersB.get(g)!)!;
    let lo = Infinity;
    let hi = Infinity;
    if (!this.changes.has(g)) {
      const L = this.locA.get(g);
      for (const f of same) {
        if (this.changes.has(f))
          lo = Math.min(lo, this.pos(f)[0]);
        else if (this.locA.get(f) === L)
          hi = Math.min(hi, this.order.get(f)!);
      }
      lo = Math.min(lo, hi);
    } else {
      hi = this.pos(g)[1];
      // a folder that keeps the locator g gets at B (its ident: no virtual instance, no patch) is met no later
      const ident = this.foldersB.get(g)!;
      for (const f of same) {
        if (this.changes.has(f)) {
          lo = Math.min(lo, this.pos(f)[0]);
        } else {
          lo = Math.min(lo, this.order.get(f)!);
          if (this.locA.get(f) === ident && !ident.includes(`@workspace:`))
            hi = Math.min(hi, this.order.get(f)!);
        }
      }
    }
    return [lo, hi];
  }

  /** range of the creation place at B of `root` (a package folder or a scope directory) */
  placeOf(root: string): [number, number] {
    const m = this.places.get(root);
    if (m)
      return m;
    let lo = Infinity;
    let hi = Infinity;
    const prefix = `${root}/`;
    for (const f of this.foldersB.keys()) {
      if (f !== root && !f.startsWith(prefix))
        continue;
      const [l, h] = this.firstOf(f);
      lo = Math.min(lo, l);
      hi = Math.min(hi, h);
    }
    const r: [number, number] = [lo, hi];
    this.places.set(root, r);
    return r;
  }

  private rootFor(nm: string, p: string, q: string) {
    const scopeOf = (x: string) => {
      const k = x.slice(nm.length + 1);
      return k.startsWith(`@`) ? k.split(`/`)[0] : null;
    };
    const sp = scopeOf(p);
    return sp !== null && sp !== scopeOf(q) ? `${nm}/${sp}` : p;
  }

  private folderAt: Array<string> | null = null;

  /**
   * Two roots whose places are both exactly tree A's index k are created while buildLocationTree handles the one
   * locator L of A's folder k (no folder of either subtree is met before it): each at its first folder of L in
   * descending path order. The greatest path of L at B under `root`, or null when a folder new or changed there
   * holds L's package and its locator is not known (a virtual instance or a patch)
   */
  private lastOfLocator(root: string, k: number): string | null {
    if (this.folderAt === null) {
      this.folderAt = [];
      for (const [f, i] of this.order)
        this.folderAt[i] = f;
    }
    const at = this.folderAt[k];
    const L = at === undefined ? undefined : this.locA.get(at);
    if (L === undefined)
      return null;
    const ident0 = identOfLocator(L);
    const prefix = `${root}/`;
    let best: string | null = null;
    for (const [f, ident] of this.foldersB) {
      if (f !== root && !f.startsWith(prefix))
        continue;
      let holds: boolean;
      if (!this.changes.has(f))
        holds = this.locA.get(f) === L;
      else if (ident !== ident0)
        holds = false;
      else if (ident0 === L)
        holds = true;
      else
        return null;
      if (holds && (best === null || f > best))
        best = f;
    }
    return best;
  }

  /** Yarn's pick among the provider folders of one bin name in `<container>/node_modules` at B, or null: the one
   * whose place comes after (last wins) or before (first wins) every other's, whatever their places in the ranges */
  winner(container: string, providers: Array<string>): string | null {
    const nm = container ? `${container}/node_modules` : `node_modules`;
    const beats = (w: string, q: string) => {
      const rw = this.rootFor(nm, w, q);
      const rq = this.rootFor(nm, q, w);
      const pw = this.placeOf(rw);
      const pq = this.placeOf(rq);
      if (this.firstWins ? pw[1] < pq[0] : pw[0] > pq[1])
        return true;
      // both created by one locator's folders: the one whose last folder of it comes first in descending order is
      // created first
      if (pw[0] === pw[1] && pq[0] === pq[1] && pw[0] === pq[0] && Number.isInteger(pw[0])) {
        const lw = this.lastOfLocator(rw, pw[0]);
        const lq = this.lastOfLocator(rq, pq[0]);
        if (lw !== null && lq !== null && lw !== lq) {
          const wFirst = lw > lq;
          const wins = this.firstWins ? wFirst : !wFirst;
          if (wins)
            ruleHit(`bin-tie-one-locator`, `${nm}/.bin: ${w.slice(nm.length + 1)} over ${q.slice(nm.length + 1)}`);
          return wins;
        }
      }
      return false;
    };
    for (const w of providers)
      if (providers.every(q => q === w || beats(w, q)))
        return w;
    return null;
  }

  describe(container: string, providers: Array<string>) {
    const nm = container ? `${container}/node_modules` : `node_modules`;
    return providers.map(p => {
      const r = providers.length > 1 ? this.rootFor(nm, p, providers.find(q => q !== p)!) : p;
      return `${p.slice(nm.length + 1)} [${this.placeOf(r).join(`, `)}]`;
    }).join(`, `);
  }
}

export type BinClash = {
  /** container: `<c>/node_modules/.bin` */
  c: string;
  /** bin name */
  n: string;
  /** provider folders at A */
  p: Array<string>;
  /** Yarn's pick at A (null: the workspace's own bin) */
  w: string | null;
  /** idents of tree A's folders that decide the order (the providers' subtrees, or their scopes') */
  ids: Array<string>;
};

/**
 * Bake: every bin name that two packages in one `node_modules` share (or that a workspace shares with one
 * of its dependencies), with Yarn's pick, from tree A's folders in DFS order (graph.ts `layout`)
 */
export function bakeBinClashes(layout: Array<[string, string]>, {binsOf, selfBinsOf, identOf}: {
  /** bin names a locator links (targets that exist), or null */
  binsOf: (locator: string, folders: Array<string>) => Set<string> | null;
  /** a workspace folder's own bin names, or null */
  selfBinsOf: (container: string) => Set<string> | null;
  identOf: (locator: string) => string;
}): Array<BinClash> {
  // buildLocationTree: locators in first-seen order, each with its folders in descending order
  const byLoc = new Map<string, Array<string>>();
  for (const [f, l] of layout) {
    let a = byLoc.get(l);
    if (!a)
      byLoc.set(l, a = []);
    a.push(f);
  }
  const created = new Map<string, number>();
  let seq = 0;
  for (const folders of byLoc.values()) {
    for (const f of [...folders].sort((a, b) => a === b ? 0 : b > a ? 1 : -1)) {
      const segs = f.split(`/`);
      const nm = segs.indexOf(`node_modules`);
      let dir = segs.slice(0, nm).join(`/`);
      for (let i = nm; i < segs.length; i++) {
        const k = dir ? `${dir}/${segs[i]}` : segs[i];
        if (!created.has(k))
          created.set(k, seq++);
        dir = k;
      }
    }
  }

  const providers = new Map<string, Map<string, Array<string>>>(); // container -> name -> folders
  for (const [l, folders] of byLoc) {
    const bins = binsOf(l, folders);
    if (bins === null || bins.size === 0)
      continue;
    for (const f of folders) {
      const c = hostOf(f);
      let m = providers.get(c);
      if (!m)
        providers.set(c, m = new Map());
      for (const n of bins) {
        let p = m.get(n);
        if (!p)
          m.set(n, p = []);
        p.push(f);
      }
    }
  }

  const out: Array<BinClash> = [];
  for (const [c, m] of providers) {
    const nm = c ? `${c}/node_modules` : `node_modules`;
    const self = !c.includes(`node_modules`) ? selfBinsOf(c) : null;
    const key = (f: string): [number, number] => {
      const k = f.slice(nm.length + 1);
      if (k.startsWith(`@`))
        return [created.get(`${nm}/${k.split(`/`)[0]}`)!, created.get(f)!];
      return [created.get(f)!, -1];
    };
    for (const [n, p] of m) {
      const selfWins = self !== null && self.has(n);
      if (p.length < 2 && !selfWins)
        continue;
      const sorted = [...p].sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        return ka[0] - kb[0] || ka[1] - kb[1];
      });
      const ids = new Set<string>();
      for (const f of p) {
        const k = f.slice(nm.length + 1);
        const top = k.startsWith(`@`) ? `${nm}/${k.split(`/`)[0]}` : f;
        const prefix = `${top}/`;
        for (const [g, l] of layout)
          if (g === top || g.startsWith(prefix))
            ids.add(identOf(l));
      }
      out.push({c, n, p: sorted, w: selfWins ? null : sorted[sorted.length - 1], ids: [...ids].sort()});
    }
  }
  return out;
}
