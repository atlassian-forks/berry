import {aliasOfContainer}         from '../placer';
import {Use}                      from './common';
import {nameOfIdent}              from '../state';
import type {readSourceDelta}     from './sourceDelta';
import type {seedChanges}         from './seeds';
import type {readManifestChanges} from './manifestChanges';
import type {workingUses}         from './uses';
import type {From}                from './context';

export type WalkWindowsInput =
  From<typeof readSourceDelta, `manifests`>
  & From<typeof seedChanges, `wsAtB`>
  & From<typeof readManifestChanges, `productManifest` | `rootManifestB`>
  & From<typeof workingUses,
    `S` | `chainOf` | `containersB` | `entryByResolutionB` | `getUses` | `hostOf` | `hostsAOf` | `nodeDeps` | `rec`>;

// Where Yarn's first-round walk meets a package: tree A's recorded walks, and windows for packages new at B
export function walkWindows(input: WalkWindowsInput) {
  const {
    S, chainOf, containersB, entryByResolutionB, getUses, hostOf, hostsAOf, manifests, nodeDeps, productManifest, rec,
    rootManifestB, wsAtB,
  } = input;
  // The bake recorded Yarn's walk from each nested container of tree A. It is that container's walk at B while
  // the folder holds the same package (a workspace folder always does). When it holds another package, the
  // walk differs only where the node's dependencies differ (Yarn orders a node's dependencies by name@range and
  // names are unique, so the order is the names'): a dependency D that resolves differently is walked as D at
  // B instead of D at A. A key keeps its recorded order unless A first met it inside D's walk at A, or D at B
  // can reach it (its packages, and any name it touches as a peer). Other changes (peers, a missing record) make
  // the whole recorded walk unusable.
  const walkInfo = new Map<string, {why: string, keeps: ((n: string, i: string) => boolean) | null} | null>();
  const walkAt = (c: string): {why: string, keeps: ((n: string, i: string) => boolean) | null} | null => {
    if (c === `` || containersB.get(c)?.[2])
      return null;
    const alias = aliasOfContainer(c);
    if (alias === null)
      return null;
    const host = c.slice(0, c.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
    const atA = rec(alias)?.folders.find(f => f.f === c)?.i ?? null;
    const atB = hostOf(alias).get(host) ?? null;
    if (atA === atB)
      return null;
    const memoKey = `${c}\0${atA}\0${atB}`;
    if (walkInfo.has(memoKey))
      return walkInfo.get(memoKey)!;
    const why = `${c} holds ${atB ?? `nothing`} at B and ${atA ?? `nothing`} at A`;
    let out: {why: string, keeps: ((n: string, i: string) => boolean) | null} = {why, keeps: null};
    const na = atA !== null ? nodeDeps(alias, atA, false) : null;
    const nb = atB !== null ? nodeDeps(alias, atB, true) : null;
    if (na && nb && JSON.stringify([...na.peers].sort()) === JSON.stringify([...nb.peers].sort())) {
      const changedDeps = [...new Set([...na.deps.keys(), ...nb.deps.keys()])].filter(dn => na.deps.get(dn) !== nb.deps.get(dn));
      // A's windows of the changed dependencies' own walks from c, [first, end)
      const windowsA: Array<[number, number]> = [];
      let ok = true;
      for (const dn of changedDeps) {
        const ia = na.deps.get(dn);
        if (ia === undefined)
          continue;
        const t = (rec(dn)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === ia);
        // A's walk from c never met it: the root's pass had taken it out of c, nothing of it was walked there
        if (!Array.isArray(t))
          continue;
        // a key only touched there (walked before) has no walk of its own at c
        if (t[2] >= 0)
          windowsA.push([t[1], t[2]]);
      }
      // what the changed dependencies reach at B
      const reachIdents = new Set<string>();
      const reachPeerNames = new Set<string>();
      const queue: Array<[string, string]> = [];
      for (const dn of changedDeps) {
        const ib = nb.deps.get(dn);
        // the root holding it at B takes it out of c in the root's pass, before the walk from c
        if (ib !== undefined && hostOf(dn).get(``) !== ib)
          queue.push([dn, ib]);
      }
      while (ok && queue.length > 0) {
        const [dn, i] = queue.pop()!;
        if (reachIdents.has(i))
          continue;
        reachIdents.add(i);
        if (reachIdents.size > 20000) {
          ok = false;
          break;
        }
        const d = nodeDeps(dn, i, true);
        if (!d) {
          ok = false;
          break;
        }
        for (const p of d.peers)
          reachPeerNames.add(p);
        for (const [n2, i2] of d.deps)
          if (!reachIdents.has(i2))
            queue.push([n2, i2]);
      }
      if (ok) {
        const recordedAt = (n: string, i: string) => (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === i) as [string, number, number] | undefined;
        out = {
          why: `${why}, whose dependency ${changedDeps.join(`, `)} differs`,
          keeps: (n: string, i: string) => {
            if (reachIdents.has(i) || reachPeerNames.has(n))
              return false;
            const t = recordedAt(n, i);
            if (!t)
              return false;
            return !windowsA.some(([f, e]) => t[1] >= f && t[1] < e);
          },
        };
      }
    }
    walkInfo.set(memoKey, out);
    return out;
  };
  const walkChanged = (c: string): string | null => walkAt(c)?.why ?? null;
  // A workspace folder always holds the same package (walkAt), but Yarn's walk from it runs after the root's pass,
  // which takes out of it whatever the root holds by then. When the root's folder of a name changes, a package of
  // that name the root took out at A can stay inside the workspace at B (its ident was the root's at A), or one
  // that stayed can be taken out: the walk from the workspace then meets that package's subtree at another point
  // (post-office at 0928-00+1h: the root's @formatjs/intl goes 2.10.15 -> 3.1.8, post-office keeps its own 2.10.15
  // and the walk meets @formatjs/icu-skeleton-parser 1.8.8 through it, which decides the tie with 1.3.6). What
  // such a package reaches (and the names it touches as peers) is stale there unless A's walk met it before the
  // package's own position (recorded where A's walk touched it, else its first user's; a direct dependency of the
  // workspace comes first of all). An ident bump of a package the root takes on both sides is not one.
  const wsWalkInfo = new Map<string, {why: string, stale: (n: string, i: string) => boolean} | null>();
  const wsWalkAt = (c: string): {why: string, stale: (n: string, i: string) => boolean} | null => {
    const diff: Array<[string, string, number]> = [];
    // every hoisting root above c runs its pass before c's walk (hoist.ts hoistTo recurses after its own pass)
    const ups = chainOf(c).slice(1);
    const at = new Set<string>();
    for (const n of S) {
      const hA = hostsAOf(n);
      const hB = hostOf(n);
      const inside = (k: string) => k === c || k.startsWith(`${c}/`);
      const here = new Set<string>();
      for (const u of ups) {
        const rootA = hA.get(u);
        const rootB = hB.get(u);
        if (rootA === rootB)
          continue;
        for (const [k, i] of hB)
          if (inside(k) && i === rootA && hA.get(k) !== i)
            here.add(JSON.stringify([n, i, 1]));
        for (const [k, i] of hA)
          if (inside(k) && i === rootB && hB.get(k) !== i)
            here.add(JSON.stringify([n, i, 0]));
        if (here.size > 0)
          at.add(u);
      }
      for (const h of here)
        diff.push(JSON.parse(h));
    }
    if (diff.length === 0)
      return null;
    diff.sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
    const memoKey = `${c}\u0000${JSON.stringify(diff)}`;
    if (wsWalkInfo.has(memoKey))
      return wsWalkInfo.get(memoKey)!;
    const above = [...at].filter(u => u !== ``);
    const why = `the ${at.has(``) ? `root's` : ``}${at.has(``) && above.length > 0 ? ` and ` : ``}${above.length > 0 ? `${above.join(`, `)}'s` : ``} folder of ${[...new Set(diff.map(d => d[0]))].join(`, `)} changes, and with it what the root's pass leaves inside ${containersB.get(c)?.[2] ? `the workspace ` : ``}${c}`;
    const recordedAt = (n: string, i: string) => (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === i) as [string, number, number] | undefined;
    const from = new Map<string, number>();
    const fromPeer = new Map<string, number>();
    const own = new Set<string>();
    const lower = (m: Map<string, number>, k: string, v: number) => {
      if (!(m.get(k)! <= v))
        m.set(k, v);
    };
    // a package inside the workspace whose peer resolves to such a folder goes or stays with it (its instance
    // follows the peer: eslint-plugin-import 2.32.0 leaves confluence with its @typescript-eslint/parser 7.18.0
    // once the root holds 7.18.0, and the walk no longer meets its brace-expansion 1.1.21 early)
    const inside = (k: string) => k === c || k.startsWith(`${c}/`);
    const movers: Array<[string, string, number]> = [...diff];
    for (const [n, i, side] of diff) {
      for (const y of (side === 0 ? rec(n)?.uses ?? [] : getUses(n)) as Array<Use>) {
        if (!y.peer || y.i !== i || y.c === c || !inside(y.c))
          continue;
        const un = aliasOfContainer(y.c);
        if (un !== null && !movers.some(m => m[1] === y.u && m[2] === side))
          movers.push([un, y.u, side]);
      }
    }
    let ok = true;
    for (const [n, i, side] of movers) {
      own.add(`${n}\u0000${i}`);
      const mine = recordedAt(n, i);
      let point = mine ? mine[1] : Number.MAX_SAFE_INTEGER;
      if (!mine && side === 1) {
        for (const x of getUses(n)) {
          if (x.peer || x.i !== i || !(x.c === c || x.c.startsWith(`${c}/`)))
            continue;
          const ua = aliasOfContainer(x.c);
          const t = x.c === c || ua === null ? undefined : recordedAt(ua, x.u);
          point = Math.min(point, t ? t[1] : -1);
        }
      }
      if (point === Number.MAX_SAFE_INTEGER)
        point = -1;
      const queue: Array<[string, string]> = [[n, i]];
      const seen = new Set<string>();
      while (ok && queue.length > 0) {
        const [dn, di] = queue.pop()!;
        if (seen.has(di))
          continue;
        seen.add(di);
        lower(from, di, point);
        if (seen.size > 20000) {
          ok = false;
          break;
        }
        let d = nodeDeps(dn, di, side === 1);
        // a package with no dependencies has no record of them: a leaf, with the peer names its uses show
        if (!d) {
          const y = getUses(dn).find(z => !z.peer && z.i === di);
          if (y)
            d = {deps: new Map(), peers: y.pn ?? []};
        }
        if (!d) {
          ok = false;
          break;
        }
        for (const pn of d.peers)
          lower(fromPeer, pn, point);
        for (const [n2, i2] of d.deps)
          if (!seen.has(i2))
            queue.push([n2, i2]);
      }
    }
    const out = {
      why,
      stale: (n: string, i: string) => {
        if (!ok)
          return true;
        const f = Math.min(from.get(i) ?? Number.MAX_SAFE_INTEGER, fromPeer.get(n) ?? Number.MAX_SAFE_INTEGER);
        if (f === Number.MAX_SAFE_INTEGER)
          return false;
        const t = recordedAt(n, i);
        if (t === undefined)
          return true;
        // the package itself is met at its recorded position on both sides
        return !(t[1] < f || (t[1] === f && own.has(`${n}\u0000${i}`)));
      },
    };
    wsWalkInfo.set(memoKey, out);
    return out;
  };
  const walkStale = (c: string, n: string, i: string): string | null => {
    if (c === `` || !containersB.get(c))
      return null;
    const w = wsWalkAt(c);
    return w !== null && w.stale(n, i) ? w.why : null;
  };
  const walkKeeps = (c: string, n: string, i: string): boolean => {
    const w = walkAt(c);
    return w === null || (w.keeps !== null && w.keeps(n, i));
  };
  const recordedPos = (c: string, n: string, ident: string): [number, number] | null => {
    if (c !== `` && !walkKeeps(c, n, ident))
      return null;
    if (c === ``) {
      const p = rec(n)?.pref?.[ident] as Array<number> | undefined;
      return p && p.length >= 5 && p[4] >= 0 ? [p[0], p[4]] : null;
    }
    const t = (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === ident);
    return Array.isArray(t) ? [t[1], t[2]] : null;
  };
  const directDepWindow = (c: string, n: string): [number, number] | null => {
    if (!containersB.get(c)?.[2])
      return null;
    const m = c === `` ? rootManifestB : productManifest(c);
    if (!m)
      return null;
    // Yarn's walk order (WorkspaceResolver, Configuration.normalizePackage): dependencies (optional ones
    // among them) and devDependencies merged, devDependencies winning, sorted by `name@range` in code
    // units, the range normalised to `npm:` when it is a semver range or a tag
    const {semverUtils} = require(`@yarnpkg/core`);
    const orderOf = (manifest: any) => {
      const ranges = new Map<string, string>();
      for (const field of [`dependencies`, `optionalDependencies`, `devDependencies`])
        for (const [name, range] of Object.entries<any>(manifest?.[field] ?? {}))
          if (typeof range === `string`)
            ranges.set(name, range);
      const keyOf = (name: string) => {
        const range = ranges.get(name)!;
        return `${name}@${semverUtils.validRange(range) || /^(?!v)[a-z0-9._-]+$/i.test(range) ? `npm:${range}` : range}`;
      };
      return [...ranges.keys()].map(name => [name, keyOf(name)] as [string, string]);
    };
    const byKey = (x: [string, string], y: [string, string]) => x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0;
    const order = orderOf(m).sort(byKey).map(([name]) => name);
    const k = order.indexOf(n);
    if (k < 0)
      return null;
    // tree A's walk from c, in A's order: [first, end) of the key c's own dependency used there (`end` is the
    // key count when its walk finished); null when the bake has no position for it
    const manifestFile = c === `` ? `package.json` : `${c}/package.json`;
    const mA = manifests.has(manifestFile) ? manifests.get(manifestFile)!.a : m;
    const posAtA = (name: string): [number, number] | null => {
      const use = rec(name)?.uses.find(y => y.c === c && !y.peer);
      if (!use)
        return null;
      if (c === ``) {
        const p = rec(name)?.pref?.[use.i] as Array<number> | undefined;
        return p && p.length >= 5 ? [p[0], p[4]] : null;
      }
      const t = (rec(name)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === use.i);
      return Array.isArray(t) ? [t[1], t[2]] : null;
    };
    // X (n, new at B) is visited after every earlier dependency's walk is over: after the last key of each
    // (its end - 1). A key with no end was never walked from c (graph.ts sets the end of every key walked there):
    // that dependency was hoisted above c before c's walk, so c no longer lists it, and its first is a touch
    // elsewhere (as a peer, say) that says nothing of where X comes (1116-00+6h-rev: adminhub's babel-jest,
    // touched at 360 only, put B's new execa 5.0.0 after lint-staged's walk, so its human-signals lost the tie)
    let lo = -1;
    for (let j = 0; j < k; j++) {
      const t = posAtA(order[j]);
      if (t && t[1] >= 0)
        lo = Math.max(lo, t[1] - 1);
    }
    // and before a later dependency N's key, when A met that key at N's own visit: no earlier dependency of
    // A's order (every one with a position) touched it first, so its first is not below their ends
    const orderA = orderOf(mA).filter(([name]) => name !== n).sort(byKey).map(([name]) => name);
    let hi = Number.MAX_SAFE_INTEGER;
    let endBefore = -1;
    // what B's walk from c can meet inside the walks of dependencies A's walk did not walk from c (below)
    const reachB = new Set<string>();
    const reachPeerNamesB = new Set<string>();
    for (const name of orderA) {
      const t = posAtA(name);
      // a dependency A's walk has no position for, or never walked from c (no end, above): the root's pass had
      // taken it out of c before c's walk, so it is neither a direct visit nor a walk before the next one. That
      // holds at B while c's use of it resolves to the same package and c holds none of it (a workspace's link at
      // the root, say: 1116-00+6h-rev). Otherwise B's walk from c may walk it: a later key stays a direct visit
      // only where that walk cannot reach it (its packages, and any name it touches as a peer; 1116-00+12h-rev's
      // @types/fetch-mock)
      if (t === null || t[1] < 0) {
        if (t === null && !rec(name))
          continue;
        const ua = rec(name)?.uses.find(y => y.c === c && !y.peer)?.i;
        const ub = getUses(name).find(y => y.c === c && !y.peer)?.i;
        if (ua !== undefined && ua === ub && !hostOf(name).has(c))
          continue;
        if (ub === undefined && !hostOf(name).has(c))
          continue;
        if (ub === undefined)
          break;
        const queue: Array<[string, string]> = [[name, ub]];
        let ok = true;
        while (ok && queue.length > 0) {
          const [dn, i] = queue.pop()!;
          if (reachB.has(i))
            continue;
          reachB.add(i);
          if (reachB.size > 20000) {
            ok = false;
            break;
          }
          const d = nodeDeps(dn, i, true);
          if (!d) {
            ok = false;
            break;
          }
          for (const p of d.peers)
            reachPeerNamesB.add(p);
          for (const [n2, i2] of d.deps)
            if (!reachB.has(i2))
              queue.push([n2, i2]);
        }
        if (!ok)
          break;
        continue;
      }
      if (reachB.size > 0) {
        const ui = rec(name)?.uses.find(y => y.c === c && !y.peer)?.i;
        if (ui === undefined || reachB.has(ui) || reachPeerNamesB.has(name))
          break;
      }
      if (order.indexOf(name) > k && t[0] >= endBefore) {
        hi = t[0] - 0.5;
        break;
      }
      endBefore = Math.max(endBefore, t[1]);
    }
    // a workspace node lists its own dependencies first and its inner workspaces after them
    // (buildNodeModulesTree), so the walk of every direct dependency ends before the first
    // inner workspace's walk starts
    if (hi === Number.MAX_SAFE_INTEGER) {
      const w = firstInnerWorkspaceAt(c);
      if (w !== null)
        hi = w - 0.5;
    }
    // an empty or inverted window means the neighbours are not where this order says: unknown
    if (lo >= hi)
      return null;
    return [lo, hi];
  };
  // the earliest recorded position, in Yarn's walk from workspace container c, of a workspace
  // directly inside it (nearest enclosing workspace is c) that exists at B; null when none is recorded
  const innerWsFirst = new Map<string, number | null>();
  const firstInnerWorkspaceAt = (c: string): number | null => {
    if (innerWsFirst.has(c))
      return innerWsFirst.get(c)!;
    let best: number | null = null;
    for (const [p, {name}] of wsAtB) {
      if (p === c || p === `` || (c !== `` && !p.startsWith(`${c}/`)))
        continue;
      let q = p;
      let parent: string | null = null;
      while (parent === null) {
        const k = q.lastIndexOf(`/`);
        q = k < 0 ? `` : q.slice(0, k);
        if (q === `` || wsAtB.has(q))
          parent = q;
      }
      if (parent !== c)
        continue;
      const n = `${name}$wsroot$`;
      const pos = recordedPos(c, n, `${n}@workspace:${p}`);
      if (pos !== null && (best === null || pos[0] < best))
        best = pos[0];
    }
    innerWsFirst.set(c, best);
    return best;
  };
  // A dependency new at B of a package whose walk from c tree A recorded: Yarn walks a package's dependencies in
  // its lockfile order (Configuration.normalizePackage: sorted by `name@range`), each one's subtree before the
  // next, so the new one is met after the earlier dependencies' walks and before the first later one A's walk met
  // at this package's own visit. A dependency A's walk did not meet there was not below c then (hoisted above);
  // if it is below c at B its walk is unknown (null). Null too when sorting by name alone would order them
  // otherwise, or when the package's dependencies are not in B's lockfile.
  const packageDepWindow = (c: string, y: Use, alias: string, n: string): [number, number] | null => {
    const own = recordedPos(c, alias, y.u);
    if (own === null || own[1] < 0)
      return null;
    const entry = entryByResolutionB(y.u);
    if (!entry || !(n in entry.dependencies))
      return null;
    const keyed = Object.entries(entry.dependencies).map(([dn, r]) => [dn, `${dn}@${r}`] as [string, string]);
    const order = [...keyed].sort((x, z) => x[1] < z[1] ? -1 : x[1] > z[1] ? 1 : 0).map(x => x[0]);
    const byName = [...keyed].sort((x, z) => x[0] < z[0] ? -1 : x[0] > z[0] ? 1 : 0).map(x => x[0]);
    const k = order.indexOf(n);
    if (byName.indexOf(n) !== k || order.slice(0, k).some(x => byName.indexOf(x) > k))
      return null;
    const posAtA = (dn: string): [number, number] | null => {
      const u = rec(dn)?.uses.find(z => z.c === y.c && z.u === y.u && !z.peer);
      return u ? recordedPos(c, dn, u.i) : null;
    };
    const yChain = chainOf(y.c);
    const ci = yChain.indexOf(c);
    const staysAbove = (dn: string) => {
      const h = hostOf(dn);
      for (let j = 0; j < yChain.length; j++)
        if (h.has(yChain[j]))
          return j > ci;
      return false;
    };
    let lo = own[0];
    for (let j = 0; j < k; j++) {
      const t = posAtA(order[j]);
      if (t)
        lo = Math.max(lo, t[1] >= 0 ? t[1] - 1 : t[0]);
      else if (!staysAbove(order[j]))
        return null;
    }
    let hi = own[1];
    let endBefore = -1;
    for (let j = 0; j < order.length; j++) {
      if (j === k)
        continue;
      const t = posAtA(order[j]);
      if (t === null)
        continue;
      if (j > k && t[0] > own[0] && t[0] >= endBefore) {
        hi = Math.min(hi, t[0] - 0.5);
        break;
      }
      endBefore = Math.max(endBefore, t[1] >= 0 ? t[1] : t[0] + 1);
    }
    return lo < hi ? [lo, hi] : null;
  };
  const walkMemo = new Map<string, [number, number] | null>();
  const walkPos = (c: string, n: string, ident: string, depth: number): [number, number] | null => {
    const key = `${c}\0${n}\0${ident}`;
    if (walkMemo.has(key))
      return walkMemo.get(key)!;
    walkMemo.set(key, null);
    let out = recordedPos(c, n, ident);
    if (out === null && depth < 8) {
      let unknown = false;
      for (const y of getUses(n)) {
        if (y.peer || y.i !== ident)
          continue;
        if (y.c === c) {
          // a direct dependency of a workspace root is walked in the workspace's dependency order
          // (dependencies, then devDependencies): after the previous one's walk, before the next one
          const w = directDepWindow(c, n);
          if (w === null) {
            unknown = true;
            break;
          }
          if (out === null || w[0] < out[0])
            out = w;
          continue;
        }
        if (!(c === `` ? y.c !== `` : y.c.startsWith(`${c}/`)))
          continue;
        // a workspace user is its `$wsroot$` node in the walk
        const alias = y.u.includes(`$wsroot$@`) ? nameOfIdent(y.u) : aliasOfContainer(y.c);
        let p = alias === null ? null : walkPos(c, alias, y.u, depth + 1);
        // within a package A's walk recorded: between its dependencies
        if (p !== null && alias !== null && !y.u.includes(`$wsroot$@`) && !containersB.get(y.c)?.[2]) {
          const w = packageDepWindow(c, y, alias, n);
          if (w !== null)
            p = w;
        }
        if (p === null || p[1] < 0) {
          unknown = true;
          break;
        }
        if (out === null || p[0] < out[0])
          out = p;
      }
      if (unknown)
        out = null;
    }
    walkMemo.set(key, out);
    return out;
  };
  return {walkChanged, walkStale, walkKeeps, walkPos};
}
