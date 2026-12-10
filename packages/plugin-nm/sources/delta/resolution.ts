// `install --delta`: the resolution check on the planned tree B.
//
// Every planner rule exists because some plan once made a package load another version than the lockfile names: a
// nested copy missing, so the user falls through to another version above; a folder holding another version; an
// extra copy shadowing the right one. This check looks at the result, not at the rules: for the packages whose
// lookups the plan can change, it resolves each dependency Node's way (the user's own node_modules, then each folder
// up) in the planned tree and compares the folder found with the ident B's yarn.lock gives (regular dependencies),
// or with the version the package's parent finds (peer dependencies; by version, not copy). These are the promises hoist.ts selfCheck
// keeps ("broken require promise", "broken peer promise").
//
// Expected idents come from B's lockfile (the caller's `expected`, through its lockfile index), never from the
// planner's uses. Yarn's own trees break a few promises on purpose (hoisting limits, self references, peer edge
// cases), so tree A is checked the same way from the bake's record of Yarn's graph (`usesA`: Yarn's own targets) and
// a broken promise counts only when tree A keeps every promise of that user and name.
//
// Which users can change: a folder the plan writes (every dependency and peer), a workspace whose manifest changed
// or that was added (every dependency), and every user tree A records of a name whose folders or lockfile entries
// change (that dependency; and the peers of that name's folders, whose parents may now find another one).
// No Yarn imports: ci.ts calls it.

import {hoisterIdentOf, hostOfFolder, aliasOfContainer, folderOf} from './placer';

const nameOfIdent = (ident: string) => ident.slice(0, ident.indexOf(`@`, 1));

export type RcUse = {c: string, u: string, i: string, peer?: 1, self?: 1 | 2, r?: string, root?: 1};

export type RcConsumer = {
  /** hoister ident of the package in the folder (a workspace: `<name>@workspace:<path>`) */
  ident: string;
  /** dependencies by name (alias), with the range its lockfile entry or manifest lists */
  deps: Map<string, string>;
  /** whether it depends on the name as Yarn reads it (a focused install drops some of a workspace's entry) */
  provides: (n: string) => boolean;
  /** peer names (Yarn's: declared, meta-only and implicit @types) */
  peers: Array<string>;
};

/**
 * tree A's descriptor for a dependency (Yarn's own reduceDependency at A): `r` as tree A's use records it, `root` when
 * listed with `root:`; `rangeA`, for a folder that holds another version at B, the range tree A's package listed (the
 * descriptor carries over only when the new version lists the same range)
 */
export type RcHint = {r?: string, root?: 1, rangeA?: string | null};

export type RcViolation = {
  /** the user's folder (container) */
  c: string;
  u: string;
  n: string;
  kind: `missing` | `wrong` | `peer`;
  want: string;
  got: string | null;
  /** peer: the parent's folder */
  p?: string;
  /** an npm alias folder's reference to its own real name */
  self?: true;
};

export type RcInput = {
  /** names whose folders or lockfile entries change */
  names: Iterable<string>;
  /** folders the plan writes with a package (to not null), with the ident tree A had there (null: none) */
  written: Map<string, string | null>;
  /** the range tree A's lockfile entry of a package lists for a dependency (undefined: not known) */
  rangeA: (ident: string, n: string) => string | undefined;
  /** workspace paths whose manifest (as Yarn reads it) changed, or that were added */
  workspaces: Iterable<string>;
  /** ident in `<c>/node_modules/<n>` in tree A / tree B */
  holderA: (c: string, n: string) => string | undefined;
  holderB: (c: string, n: string) => string | undefined;
  /** tree B's folders of a name: container -> ident */
  foldersB: (n: string) => Iterable<[string, string]>;
  /** the bake's uses of a name in tree A (Yarn's graph: the user at its folder, the target ident) */
  usesA: (n: string) => Array<RcUse>;
  /** a workspace folder at B */
  isWsB: (p: string) => boolean;
  /** a workspace of tree A that B keeps with the same manifest (as Yarn reads it) */
  wsKept: (p: string) => boolean;
  /** the package (or workspace) at a folder of tree B, with its dependencies from B's lockfile (or manifest) */
  consumer: (c: string) => RcConsumer | null;
  /**
   * the ident B's lockfile resolves the user's dependency `n` to; `r`: the descriptor tree A's record has for it (Yarn's
   * own, used while it still applies), `root`: listed with `root:`. null: not checked (not a dependency at B, not
   * installed on this platform, or the descriptor cannot be read)
   */
  expected: (c: string, cons: RcConsumer, n: string, hint: RcHint | null) => string | null;
  /** NM_DELTA_RESOLUTION_TRACE=<name>[,<name>]: every check of those dependency names, to stderr */
  trace?: (n: string, msg: string) => void;
};

// a builtin compat patch's hash is the running Yarn's (its patch file), not always the one yarn.lock lists: Yarn
// regenerates it, so the lockfile's `&hash=` names the same package
const compatKey = (i: string) => i.replace(/(builtin<compat\/[^>]+>::version=[^&]+)&hash=[0-9a-f]+/, `$1`);
export const sameIdent = (a: string, b: string) => {
  if (a === b)
    return true;
  const ha = hoisterIdentOf(a);
  const hb = hoisterIdentOf(b);
  return ha === hb || (ha.includes(`builtin<compat/`) && compatKey(ha) === compatKey(hb));
};
const normUser = (u: string) => hoisterIdentOf(u.replace(`$wsroot$@`, `@`));
const isPackageFolder = (c: string) => c.includes(`node_modules/`);
/** the next folder up whose node_modules Node reads: the host of a package folder, the parent directory of another */
export const upOf = (c: string): string | null => {
  if (c === ``)
    return null;
  if (isPackageFolder(c))
    return hostOfFolder(c);
  const k = c.lastIndexOf(`/`);
  return k < 0 ? `` : c.slice(0, k);
};
export const describeViolation = (v: RcViolation) => v.kind === `peer`
  ? `${v.c || `<root>`} (${v.u}) peer ${v.n}: its parent${v.p !== undefined ? ` ${v.p || `<root>`}` : ``} finds ${v.want}, it finds ${v.got ?? `nothing`}`
  : `${v.c || `<root>`} (${v.u}) needs ${v.self ? `itself as ` : ``}${v.n} ${v.want}, finds ${v.got ?? `nothing`}`;

export function resolutionCheck(input: RcInput) {
  const {holderA, holderB} = input;
  const resolveIn = (holder: (c: string, n: string) => string | undefined, from: string, n: string): string | null => {
    for (let c: string | null = from; c !== null; c = upOf(c))
      if (holder(c, n) !== undefined)
        return c;
    return null;
  };
  const atB = (from: string, n: string) => resolveIn(holderB, from, n);
  const atA = (from: string, n: string) => resolveIn(holderA, from, n);

  // a folder of tree B that holds tree A's package (the folders above may change: only its lookups through them can)
  const keptMemo = new Map<string, boolean>();
  const kept = (c: string): boolean => {
    let v = keptMemo.get(c);
    if (v === undefined) {
      if (!isPackageFolder(c)) {
        v = input.isWsB(c) && input.wsKept(c);
      } else {
        const h = hostOfFolder(c);
        const n = aliasOfContainer(c)!;
        const ia = holderA(h, n);
        v = ia !== undefined && ia === holderB(h, n) && liveB(h);
      }
      keptMemo.set(c, v);
    }
    return v;
  };
  const whyNotKept = (c: string): string => {
    for (let f: string | null = c; f !== null && isPackageFolder(f); f = hostOfFolder(f)) {
      const h = hostOfFolder(f);
      const n = aliasOfContainer(f)!;
      if (holderA(h, n) !== holderB(h, n))
        return `${f}: ${holderA(h, n) ?? `none`} at A, ${holderB(h, n) ?? `none`} at B`;
      if (!isPackageFolder(h))
        return `${h || `<root>`}: workspace ${input.isWsB(h) ? `kept ${input.wsKept(h)}` : `gone`}`;
    }
    return `workspace ${input.isWsB(c) ? `kept ${input.wsKept(c)}` : `gone`}`;
  };
  const liveMemo = new Map<string, boolean>();
  const liveB = (c: string): boolean => {
    let v = liveMemo.get(c);
    if (v === undefined) {
      if (!isPackageFolder(c)) {
        v = input.isWsB(c);
      } else {
        const h = hostOfFolder(c);
        v = holderB(h, aliasOfContainer(c)!) !== undefined && liveB(h);
      }
      liveMemo.set(c, v);
    }
    return v;
  };
  const consMemo = new Map<string, RcConsumer | null>();
  const consumer = (c: string) => {
    let v = consMemo.get(c);
    if (v === undefined) {
      v = input.consumer(c);
      consMemo.set(c, v);
    }
    return v;
  };

  const broken: Array<RcViolation> = [];
  const brokenKeys = new Set<string>();
  const note = (v: RcViolation) => {
    const k = `${v.c}\u0000${v.n}\u0000${v.kind}`;
    if (!brokenKeys.has(k)) {
      brokenKeys.add(k);
      broken.push(v);
    }
  };
  let checked = 0;
  let skipped = 0;
  const done = new Set<string>();
  // users at B that changed, per `<name>\0<folder they find it in>`: parents for the peer checks
  const newParents = new Map<string, Array<string>>();
  const peerChecks: Array<[string, RcConsumer, string]> = [];

  const regular = (c: string, cons: RcConsumer, n: string, hint: RcHint | null, isNew: boolean, self = false) => {
    const k = `${c}\u0000${n}`;
    if (done.has(k))
      return;
    done.add(k);
    // a self reference (Yarn gives every package its own name): only an npm alias folder can miss it, when neither
    // its own self copy nor a folder above holds the same package
    const want = self ? cons.ident : input.expected(c, cons, n, hint);
    if (want === null) {
      skipped++;
      input.trace?.(n, `${c || `<root>`} (${cons.ident}): not checked (no expected ident; hint ${hint?.r ?? `-`})`);
      return;
    }
    if (!self && sameIdent(want, cons.ident))
      return;
    checked++;
    const at = atB(c, n);
    if (isNew && at !== null) {
      const pk = `${n}\u0000${at}`;
      let l = newParents.get(pk);
      if (!l)
        newParents.set(pk, l = []);
      l.push(c);
    }
    const got = at === null ? null : holderB(at, n)!;
    input.trace?.(n, `${c || `<root>`} (${cons.ident})${self ? ` self` : ``}: wants ${want}, finds ${got ?? `nothing`} at ${at ?? `-`}`);
    if (got === null || !sameIdent(got, want))
      note({c, u: cons.ident, n, kind: got === null ? `missing` : `wrong`, want, got, ...(self ? {self: true as const} : {})});
  };
  const queuePeer = (c: string, cons: RcConsumer, n: string) => {
    const k = `${c}\u0000${n}\u0000peer`;
    if (done.has(k))
      return;
    done.add(k);
    peerChecks.push([c, cons, n]);
  };

  const selfOf = (f: string, cons: RcConsumer) => {
    const real = nameOfIdent(cons.ident);
    if (isPackageFolder(f) && aliasOfContainer(f) !== real && !cons.ident.includes(`@workspace:`))
      regular(f, cons, real, null, false, true);
  };
  const names = [...new Set(input.names)].sort();
  const written = input.written;
  // tree A's use of `n` by the package tree A had at a folder, with its descriptor
  const carried = (f: string, from: string | null, n: string): RcHint | null => {
    if (from === null)
      return null;
    const u = normUser(from);
    const x = input.usesA(n).find(x => x.c === f && !x.peer && normUser(x.u) === u);
    return x ? {r: x.r, root: x.root, rangeA: input.rangeA(from, n) ?? null} : null;
  };
  // 1. folders the plan writes: every dependency and peer
  for (const f of [...written.keys()].sort()) {
    if (!liveB(f))
      continue;
    const cons = consumer(f);
    if (!cons)
      continue;
    for (const n of cons.deps.keys())
      regular(f, cons, n, carried(f, written.get(f)!, n), true);
    for (const p of cons.peers)
      queuePeer(f, cons, p);
    selfOf(f, cons);
  }
  // 2. workspaces whose manifest changed or that were added: every dependency
  for (const p of [...new Set(input.workspaces)].sort()) {
    if (!input.isWsB(p))
      continue;
    const cons = consumer(p);
    if (!cons)
      continue;
    for (const n of cons.deps.keys())
      regular(p, cons, n, null, true);
  }
  // 3. tree A's users of a changed name, where tree B keeps them; and the peers of the name's folders at B
  for (const n of names) {
    for (const x of input.usesA(n)) {
      if (!kept(x.c) || written.has(x.c)) {
        input.trace?.(n, `use by ${x.u} at ${x.c || `<root>`}: ${written.has(x.c) ? `written` : `not kept (${whyNotKept(x.c)})`}`);
        continue;
      }
      const cons = consumer(x.c);
      if (!cons) {
        input.trace?.(n, `use by ${x.u} at ${x.c || `<root>`}: no consumer`);
        continue;
      }
      if (x.self)
        selfOf(x.c, cons);
      else if (x.peer)
        queuePeer(x.c, cons, n);
      else
        regular(x.c, cons, n, {r: x.r, root: x.root}, false);
    }
    for (const [c] of input.foldersB(n)) {
      const f = folderOf(c, n);
      if (written.has(f) || !liveB(f))
        continue;
      const cons = consumer(f);
      if (!cons)
        continue;
      for (const p of cons.peers)
        queuePeer(f, cons, p);
      selfOf(f, cons);
    }
  }
  // 4. peers: what the folder finds against what each parent (a user finding this folder) finds
  const parentsMemo = new Map<string, Map<string, Array<string>>>();
  const parentsOf = (m: string, host: string): Array<string> => {
    let byHost = parentsMemo.get(m);
    if (!byHost) {
      byHost = new Map();
      for (const x of input.usesA(m)) {
        if (x.peer || x.self || !kept(x.c) || written.has(x.c))
          continue;
        // a kept workspace may drop the dependency at B
        if (!consumer(x.c)?.deps.has(m))
          continue;
        const at = atB(x.c, m);
        if (at === null)
          continue;
        let l = byHost.get(at);
        if (!l)
          byHost.set(at, l = []);
        l.push(x.c);
      }
      parentsMemo.set(m, byHost);
    }
    return [...byHost.get(host) ?? [], ...newParents.get(`${m}\u0000${host}`) ?? []];
  };
  for (const [c, cons, n] of peerChecks) {
    const m = aliasOfContainer(c);
    if (m === null)
      continue;
    const at = atB(c, n);
    for (const g of new Set(parentsOf(m, hostOfFolder(c)))) {
      const pc = consumer(g);
      // a parent that neither depends on the name nor passes its own peer on leaves the peer unprovided
      if (!pc || !(pc.provides(n) || pc.peers.includes(n)))
        continue;
      const pAt = atB(g, n);
      if (pAt === null)
        continue;
      checked++;
      // by version, as for regular dependencies: two copies of one version (Yarn's own trees have them, a parent's
      // nested copy beside a hoisted one) are not a wrong version
      if (at === null || !sameIdent(holderB(at, n)!, holderB(pAt, n)!)) {
        note({c, u: cons.ident, n, kind: `peer`, want: holderB(pAt, n)!, got: at === null ? null : holderB(at, n)!, p: g});
        break;
      }
    }
  }

  // tree A: the users of a name whose promises Yarn itself breaks there (its uses' targets are Yarn's graph), read only
  // for the names of promises B breaks
  const tA = Date.now();
  const brokenAtA = brokenUsersAtA(input);
  // a peer promise tree A breaks the same way: the folder held the name at A, the same parent found it there, and the
  // two found different versions of the peer (Yarn merges virtual instances, so A's uses alone do not show it)
  const peerBrokenAtA = (v: RcViolation) => {
    if (v.p === undefined)
      return false;
    const m = aliasOfContainer(v.c);
    if (m === null || holderA(hostOfFolder(v.c), m) === undefined || atA(v.p, m) !== hostOfFolder(v.c))
      return false;
    const pm = aliasOfContainer(v.p);
    if (pm !== null && holderA(hostOfFolder(v.p), pm) === undefined)
      return false;
    const at = atA(v.c, v.n);
    const pAt = atA(v.p, v.n);
    return at !== null && pAt !== null && !sameIdent(holderA(at, v.n)!, holderA(pAt, v.n)!);
  };
  // an alias folder's self reference does not count: Yarn's own trees break it at B too (hoist.ts places no self copy
  // when the real name's folder above takes another version, e.g. node_modules/@jest/react-is-18 finding react-is 16)
  const fresh = broken.filter(v => !v.self && !brokenAtA(v.n).has(normUser(v.u)) && !brokenAtA(v.n).has(`\u0000${v.c}`) && !(v.kind === `peer` && peerBrokenAtA(v)));
  const msA = Date.now() - tA;
  for (const v of broken)
    input.trace?.(v.n, `broken: ${describeViolation(v)}${fresh.includes(v) ? `` : ` (tree A breaks it too)`}`);
  return {checked, skipped, broken, fresh, self: broken.filter(v => v.self).length, users: brokenAtA, msA};
}

/**
 * per name: the users (hoister idents), and the folders (`\0<folder>`), whose dependency on it tree A resolves to
 * another ident than Yarn's graph names: a promise B breaks counts when tree A keeps it for that package and folder
 * (a new version in the same folder often breaks the same peer promise as the old one: Yarn's own edge cases)
 */
export function brokenUsersAtA(input: Pick<RcInput, `holderA` | `usesA`>) {
  const memo = new Map<string, Set<string>>();
  return (n: string): Set<string> => {
    let s = memo.get(n);
    if (!s) {
      s = new Set();
      for (const x of input.usesA(n)) {
        let got: string | undefined;
        for (let c: string | null = x.c; c !== null && got === undefined; c = upOf(c))
          got = input.holderA(c, n);
        if (got === undefined || !sameIdent(got, x.i)) {
          s.add(normUser(x.u));
          s.add(`\u0000${x.c}`);
        }
      }
      memo.set(n, s);
    }
    return s;
  };
}

/** every promise tree A breaks (NM_DELTA_RESOLUTION_CHECK=all): Yarn's own baseline, for the record */
export function treeABroken(input: Pick<RcInput, `holderA` | `usesA`>, names: Iterable<string>) {
  let uses = 0;
  let broken = 0;
  const examples: Array<string> = [];
  for (const n of names) {
    for (const x of input.usesA(n)) {
      uses++;
      let at: string | null = null;
      for (let c: string | null = x.c; c !== null && at === null; c = upOf(c))
        if (input.holderA(c, n) !== undefined)
          at = c;
      const got = at === null ? null : input.holderA(at, n)!;
      if (got === null || !sameIdent(got, x.i)) {
        broken++;
        if (examples.length < 8)
          examples.push(`${x.c || `<root>`} (${x.u}) ${x.peer ? `peer ` : ``}${n} ${x.i}, finds ${got ?? `nothing`}`);
      }
    }
  }
  return {uses, broken, examples};
}
