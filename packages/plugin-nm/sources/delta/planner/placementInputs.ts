import {aliasOfContainer, PlacerUse, PlacerInput, PlacerLimit, placeName, ghostPlacerUses} from '../placer';
import {Use, mkUse, Guard}                                                    from './common';
import {ruleHit, setSink, rulesEnabled, newSink}                              from '../rules';
import {keyOf}                                                                from '../walk';
import {nameOfIdent}                                                          from '../state';
import type {seedChanges}                                                     from './seeds';
import type {workingUses}                                                     from './uses';
import type {walkWindows}                                                     from './walkWindows';
import type {peerDecisions}                                                   from './peerDecisions';
import type {changePackages}                                                  from './changedPackages';
import type {aliasSelfCopies}                                                 from './aliases';
import type {peerIdents}                                                      from './peerIdents';
import type {walkAtB}                                                         from './walkAtB';
import type {From}                                                            from './context';

export type PlacementInputsInput =
  From<typeof seedChanges, `userChanges`>
  & From<typeof workingUses,
    `S` | `cachedChain` | `chainOf` | `containersB` | `depTemplates` | `fixChains` | `getUses` | `hostOf` | `hostsAOf` |
    `newFolders` | `peerTemplates` | `rec` | `usesB`>
  & From<typeof walkWindows, `walkChanged` | `walkKeeps` | `walkPos` | `walkStale`>
  & From<typeof peerDecisions, `peerNamesOfContainer` | `peerRefresh`>
  & From<typeof changePackages, `keyedEntries`>
  & From<typeof aliasSelfCopies, `selfCopies`>
  & From<typeof peerIdents, `keyNames`>
  & From<typeof walkAtB, `dmWatchers` | `firstB` | `nestedB` | `rootUsersB` | `rootWalkKnownBefore`>;

// 5-6. Patch and place, until nothing more moves: what placement reads (derived refusals, placer inputs at A and
// B, hoisting passes and the loop's indexes)
export function placementInputs(input: PlacementInputsInput) {
  const {
    S, cachedChain, chainOf, containersB, depTemplates, dmWatchers, firstB, fixChains, getUses, hostOf, hostsAOf,
    keyNames, keyedEntries, nestedB, newFolders, peerNamesOfContainer, peerRefresh, peerTemplates, rec,
    rootUsersB, rootWalkKnownBefore, selfCopies, userChanges, usesB, walkChanged, walkKeeps, walkPos, walkStale,
  } = input;
  // NM_DELTA_TRACE: comma-separated names whose placement is traced to stderr (development)
  const traceNames = new Set((process.env.NM_DELTA_TRACE ?? ``).split(`,`).filter(x => x));

  // A package new at B below a folder tree A had (a container) reached that folder by hoisting from where its
  // users put it. In Yarn's first round its dependencies try the root along those users' paths, and a user
  // there that depends on the name directly with another ident shadows them; by the next round the container
  // holds what it hoisted from such users, so the refusal stays (graph.ts records it as `mmb` for tree A, and
  // a new folder has no record). Derived here for the uses of a new folder whose container holds another ident of
  // the name: refusals at every folder above the container when each of the package's user paths inside the
  // container is shadowed, nothing otherwise (a mix depends on which path Yarn's walk takes first).
  const folderIsNew = (c: string) => {
    const info = containersB.get(c);
    const alias = aliasOfContainer(c);
    if (c === `` || !info || info[2] || alias === null)
      return false;
    const host = info[0] ?? ``;
    return hostsAOf(alias).get(host) !== hostOf(alias).get(host);
  };
  // the container of a derived refusal below the root (placer.ts placeName stops when it, or a folder above it below
  // a refused one, takes the use's own ident)
  const mmsContainer = new Map<Use, string>();
  const derivedShadows = (name: string, uses: Array<Use>, x: Use): Array<string> | null => {
    const chain = chainOf(x.c);
    let k = 1;
    while (k < chain.length && folderIsNew(chain[k]))
      k++;
    // the container: the first folder up that tree A had; only one below the root can hold another ident.
    // Every folder up to the root new at B (a package now installed from the registry with its own subtree, where
    // it was a workspace: @post-office/graphql-client), and the root holding the use's ident: Yarn's first round
    // refuses the root on every shadowed user path too (optimism@0.18.0's @wry/trie@0.4.3 below
    // @apollo/client@3.13.9, which takes 0.5.0). That refusal holds only while a folder between holds another
    // ident after placement (`mms`, placer.ts placeName).
    const atRoot = k >= chain.length - 1;
    const container = atRoot ? `` : chain[k];
    // below the root, the refusal outlasts the first round only where the container holds another ident of the
    // name. A container that holds no folder of it yet (the subtree below moved there at B: update-notifier's
    // latest-version 5.1.0 once the root takes 7.0.0, its got 9.6.0 and responselike holding lowercase-keys 1.0.1,
    // its cacheable-request 2.0.0) is decided by this placement: Yarn's round 1 refuses the root all the same, and
    // the container's own pass then takes what the uses below it prefer. The placer keeps a derived refusal only
    // while a folder between still holds another ident once placed (placeName), so the refusal is offered and
    // checked there
    const held = hostOf(name).get(container);
    // a container copy of the use's ident new at B may be the one this placement made from the refusal (the placer
    // decides that copy through laterRoundMerge): only tree A's copy ends the derivation
    if (atRoot ? held !== x.i : held === x.i && hostsAOf(name).get(container) === x.i)
      return null;
    if (!atRoot && held === x.i)
      ruleHit(`derived-refusal-own-copy`, name);
    const ownOther = (c: string, u: string) => uses.some(z => !z.peer && z.c === c && z.u === u && z.i !== x.i);
    let shadowedPaths = 0;
    let openPaths = 0;
    const seen = new Set<string>();
    const walk = (folder: string, ident: string, depth: number) => {
      if (seen.has(folder) || depth > 16) {
        openPaths++;
        return;
      }
      seen.add(folder);
      const alias = aliasOfContainer(folder);
      const host = containersB.get(folder)?.[0] ?? null;
      if (alias === null || host === null) {
        openPaths++;
        return;
      }
      // a user up the path whose folder is at the root: Yarn's first round hoists it to the root before it reaches
      // the dependencies below it, so the users above it no longer stand between them and the root
      // (@forge/bundler, new at B below @forge/cli, which holds ajv@8: schema-utils@2.7.1 below its babel-loader
      // still takes the root's ajv@6, 0902-12+c189)
      if (atRoot && depth > 0 && host === ``) {
        openPaths++;
        return;
      }
      let users = 0;
      for (const y of getUses(alias)) {
        if (y.peer || y.i !== ident)
          continue;
        const yc = chainOf(y.c);
        // users whose lookup lands on this folder, inside the container
        if (!yc.includes(host) || !yc.includes(container) || y.c === folder)
          continue;
        let land: string | null = null;
        for (const c of yc) {
          if (hostOf(alias).has(c)) {
            land = c;
            break;
          }
        }
        if (land !== host)
          continue;
        users++;
        if (ownOther(y.c, y.u))
          shadowedPaths++;
        else if (y.c !== container && folderIsNew(y.c))
          walk(y.c, y.u, depth + 1);
        else
          openPaths++;
      }
      if (users === 0)
        openPaths++;
    };
    walk(x.c, x.u, 0);
    // a mix depends on which path Yarn's walk takes first: left to the placement as before
    if (shadowedPaths === 0 || openPaths > 0)
      return null;
    if (atRoot) {
      ruleHit(`derived-shadow-refusal-root`, name);
      return [``];
    }
    if (held === undefined)
      ruleHit(`derived-shadow-refusal-open-container`, name);
    mmsContainer.set(x, container);
    return chain.slice(k + 1);
  };
  const toPlacerUses = (uses: Array<Use>): Array<PlacerUse> => uses.map(x => ({
    chain: chainOf(x.c),
    u: x.u,
    i: x.i,
    p: x.p,
    peer: !!x.peer,
    pn: x.pn,
    self: !!x.self,
    selfFolder: x.self === 2,
    peers: x.pr,
    dm: x.dm,
    mmb: x.mmb,
    ph: x.ph,
    pu: !!x.pu,
  }));
  // The idents of peer `n` the instances of package u get in Yarn's input tree: each user's own dependency on it
  // (`n|`; `-` gives an instance without the peer), or, for a user that passes it on (`t|`), what that user's
  // instances get. Placement-free: the decisions name a folder's ident, but the user's own regular use of the
  // name gives the same one. null when a user has no decision or the pass-on loops
  const peerIdentsOfUser = (n: string, u: string, seen: Set<string>, own: Map<string, string> = ownUsesOf(n), memo = new Map<string, Set<string> | null>()): Set<string> | null => {
    if (memo.has(u))
      return memo.get(u)!;
    if (seen.has(u) || seen.size > 32)
      return null;
    const r = peerIdentsOfUserOnce(n, u, seen, own, memo);
    memo.set(u, r);
    return r;
  };
  const peerIdentsOfUserOnce = (n: string, u: string, seen: Set<string>, own: Map<string, string>, memo: Map<string, Set<string> | null>): Set<string> | null => {
    seen.add(u);
    const out = new Set<string>();
    for (const x of getUses(nameOfIdent(u))) {
      if (x.peer || x.i !== u)
        continue;
      const d = x.pr?.[n];
      if (d === undefined)
        return null;
      if (d.startsWith(`n|`)) {
        const id = own.get(`${x.u}\u0000${x.c}`) ?? d.slice(d.indexOf(`|`, 2) + 1);
        if (id !== `-` && id !== ``)
          out.add(id);
      } else if (d.startsWith(`t|`)) {
        const up = peerIdentsOfUser(n, x.u, seen, own, memo);
        if (up === null)
          return null;
        for (const i of up)
          out.add(i);
      } else {
        return null;
      }
    }
    seen.delete(u);
    return out.size > 0 ? out : null;
  };
  // user and folder -> the ident of the user's own (regular) use of name n there
  const ownUsesOf = (n: string) => {
    const own = new Map<string, string>();
    for (const z of getUses(n))
      if (!z.peer)
        own.set(`${z.u}\u0000${z.c}`, z.i);
    return own;
  };
  const placerInputB = (name: string, placerUses: Array<PlacerUse>, traced: boolean): PlacerInput => {
    const r = rec(name);
    const peerIdentMemo = new Map<string, Set<string> | null>();
    let ownIndex: Map<string, string> | null = null;
    const first: Record<string, number> = {};
    if (firstB !== null) {
      // the root's order at B (walk.ts)
      // (one lookup per ident, not per use)
      const seen = new Set<string>();
      for (const x of placerUses) {
        if (seen.has(x.i))
          continue;
        seen.add(x.i);
        const f = firstB.get(keyOf(name, x.i));
        if (f !== undefined)
          first[x.i] = f;
      }
    } else {
      for (const [ident, [f]] of Object.entries(r?.pref ?? {}))
        first[ident] = f;
    }
    return {
      name,
      uses: placerUses,
      first,
      nested: r?.nested,
      posOf: (c, n, ident) => walkPos(c, n, ident, 0),
      rootWindows: Object.values<any>(r?.pref ?? {}).some(p => p.length >= 5),
      walkChanged,
      firstAtB: firstB !== null,
      rootKnownBefore: rootWalkKnownBefore,
      walkKeeps: (c: string, ident: string) => walkKeeps(c, name, ident),
      walkStale: (c: string, ident: string) => walkStale(c, name, ident),
      walkB: c => nestedB.at(c, name),
      rootUsers: () => rootUsersB(name),
      hostsA: hostsAOf(name),
      trace: traced ? (msg: string) => process.stderr.write(`[nm-delta trace ${name}] ${msg}\n`) : undefined,
      // (the placer asks for the folders of its chains, whose cached records are found by identity)
      locs: c => {
        const cached = cachedChain(c);
        return cached !== undefined ? cached.locs : containersB.get(c)?.[1];
      },
      locsUnknown: c => newFolders.has(c),
      selfCopyHost: c => selfCopies.get(c),
      passOf: passOfB,
      resolvedOf: (n, f) => resolvedOfB(n, f, name),
      peerNamesOf: peerNamesOfContainer,
      userParents: (u, folder) => {
        const un = nameOfIdent(u);
        const at = folder.lastIndexOf(`node_modules/`);
        if (at < 0 || folder.slice(at + `node_modules/`.length) !== un)
          return null;
        const hu = hostOf(un);
        const out: Array<{u: string, c: string}> = [];
        for (const y of getUses(un)) {
          if (y.peer || y.self || y.i !== u)
            continue;
          let res: string | null = null;
          for (const c of chainOf(y.c)) {
            if (hu.has(c)) {
              res = `${c ? `${c}/` : ``}node_modules/${un}`;
              break;
            }
          }
          if (res === null)
            return null;
          if (res === folder)
            out.push({u: y.u, c: y.c});
        }
        return out;
      },
      provides: (c, n) => getUses(n).some(x => !x.peer && x.c === c),
      peerGivers: (u, n) => {
        const out = new Set<string>();
        for (const x of getUses(nameOfIdent(u))) {
          if (x.peer || x.i !== u)
            continue;
          const d = x.pr?.[n];
          const at = d === undefined ? -1 : d.indexOf(`|`, 2);
          if (d === undefined || !d.startsWith(`n|`) || at < 0)
            return null;
          // a user that gives none makes an instance without the peer, which counts for no ident
          if (d.slice(at + 1) !== `-`)
            out.add(d.slice(at + 1));
        }
        return out.size > 0 ? out : null;
      },
      peerIdentsOfUser: u => peerIdentsOfUser(name, u, new Set(), ownIndex ??= ownUsesOf(name), peerIdentMemo),
      holder: (c, n) => {
        // the dependency-mismatch rule reads another name's current folders; if that name is
        // still to be placed, `name` is placed again once it moves (dmWatchers)
        let w = dmWatchers.get(n);
        if (!w) {
          w = new Set();
          dmWatchers.set(n, w);
        }
        w.add(name);
        const h = hostOf(n);
        return h.get(c) ?? ((usesB.get(n) ?? rec(n)?.uses ?? []).some(x => x.self && x.c === c) ? `self` : null);
      },
    };
  };
  // Hoisting passes per name and container (placer `passes`, read by the placement of the names that peer on
  // it): a name placed here has its placement's; any other is placed once on its current uses
  const passesB = new Map<string, Map<string, number> | null>();
  // and tree A's: each name placed on tree A's own uses, folders and walk order (its peers' passes and
  // placements tree A's too), to tell a pass at B that changed (see below). A placement that cannot be made
  // stops; one the placer is not sure of reads as not known
  const passesA = new Map<string, Map<string, number> | null>();
  const resolvedA = new Map<string, Map<string, string> | null>();
  const placeA = (n: string) => {
    if (passesA.has(n))
      return;
    // a name still being placed (a peer cycle) reads as not known
    passesA.set(n, null);
    resolvedA.set(n, null);
    const r = rec(n);
    if (!r || r.unsupported || r.uses.length === 0 || n.endsWith(`$wsroot$`))
      return;
    const prevSink = setSink(null);
    try {
      getUses(n);
      const usesA = [...toPlacerUses((r.uses as Array<Use>).map(mkUse)), ...ghostUsesOf(n)];
      const first: Record<string, number> = {};
      for (const [ident, [f]] of Object.entries<any>(r.pref ?? {}))
        first[ident] = f;
      const res = placeName({
        ...placerInputB(n, usesA, false),
        first,
        firstAtB: false,
        walkB: undefined,
        // tree A's root users: the bake's counts of Yarn's preference map (when B's are known too, so both sides
        // count alike)
        rootUsers: () => {
          if (rootUsersB(n) === null)
            return null;
          const m = new Map<string, number>();
          for (const [ident, p] of Object.entries<any>(r.pref ?? {}))
            if (Array.isArray(p) && p.length >= 4)
              m.set(ident, p[2] + p[3]);
          return m;
        },
        passOf: (c, m) => {
          placeA(m);
          return passesA.get(m)?.get(c);
        },
        resolvedOf: (m, f) => {
          placeA(m);
          return resolvedA.get(m)?.get(f);
        },
        provides: (c, m) => (rec(m)?.uses ?? []).some(x => !x.peer && x.c === c),
        holder: (c, m) => hostsAOf(m).get(c) ?? ((rec(m)?.uses ?? []).some(x => x.self && x.c === c) ? `self` : null),
      });
      if (!res.unsupported) {
        passesA.set(n, res.passes);
        resolvedA.set(n, res.resolved);
      }
    } catch (e) {
      throw new Guard(`${n}: the hoisting passes of tree A cannot be told (${(e as Error).message})`, `passes-at-a-unknown`);
    } finally {
      setSink(prevSink);
    }
  };
  const passesAOf = (n: string): Map<string, number> | null => {
    placeA(n);
    return passesA.get(n) ?? null;
  };
  // where each placed name's uses went (placer `resolved`), read by the names whose users list it as a peer;
  // those are placed again when it changes
  const resolvedB = new Map<string, Map<string, string> | null>();
  const resolvedWatchers = new Map<string, Set<string>>();
  function resolvedOfB(n: string, f: string, reader: string): string | undefined {
    let w = resolvedWatchers.get(n);
    if (!w) {
      w = new Set();
      resolvedWatchers.set(n, w);
    }
    w.add(reader);
    if (!resolvedB.has(n))
      passOfB(``, n);
    return resolvedB.get(n)?.get(f);
  }
  function passOfB(c: string, n: string): number | undefined {
    if (!passesB.has(n)) {
      passesB.set(n, null);
      resolvedB.set(n, null);
      const r = rec(n);
      let out: Map<string, number> | null = null;
      if (r && !r.unsupported && r.uses.length > 0 && !n.endsWith(`$wsroot$`)) {
        // (rules.ts: a side placement for another name's peer passes records nothing)
        const prevSink = setSink(rulesEnabled() ? newSink() : null);
        try {
          const res = placeName(placerInputB(n, [...toPlacerUses(getUses(n)), ...ghostUsesOf(n)], false));
          if (!res.unsupported) {
            out = res.passes;
            resolvedB.set(n, res.resolved);
          }
        } catch (e) {
          if (!(e instanceof Guard))
            throw e;
        } finally {
          setSink(prevSink);
        }
      }
      passesB.set(n, out);
    }
    return passesB.get(n)?.get(c);
  }
  const histPlaced = new Set<string>();
  // uses of nodes Yarn merged away (bake `gh`, placer.ts GhostUse): a name is placed with them, and they are checked
  // once placement settles
  const ghostPlaced = new Set<string>();
  function ghostUsesOf(name: string): Array<PlacerUse> {
    const r = rec(name);
    if (!r?.gh || r.gh.length === 0)
      return [];
    const prio = new Map(r.uses.map(x => [x.i, x.p]));
    return ghostPlacerUses(r.gh, c => chainOf(c), i => prio.get(i) ?? 0);
  }
  const unsettled = new Map<string, PlacerLimit>();
  const pending = new Set(S);
  fixChains();
  // what the loop below reads of the seeds, which it does not change: per name the users whose dependency
  // templates name it, the users that go, and per ident the names the lockfile installs it as
  const templateUsers = new Map<string, Array<string>>();
  for (const [ident, deps] of depTemplates) {
    for (const n of new Set(deps.map(d => d.name))) {
      let l = templateUsers.get(n);
      if (!l) {
        l = [];
        templateUsers.set(n, l);
      }
      l.push(ident);
    }
  }
  // and the changed users whose peers name it (their peer uses), and the unchanged ones whose peer uses of it
  // follow a changed provider (providerChanged)
  for (const [ident, peers] of [...peerTemplates, ...peerRefresh]) {
    for (const n of peers) {
      let l = templateUsers.get(n);
      if (!l) {
        l = [];
        templateUsers.set(n, l);
      }
      if (!l.includes(ident))
        l.push(ident);
    }
  }
  const goneUsers: Array<string> = [];
  for (const [ident, {from, to}] of userChanges)
    if (from !== null && to === null)
      goneUsers.push(ident);
  const goneIndex = new Map(goneUsers.map((ident, k) => [ident, k]));
  // the name of a user ident, kept (not a new slice per user and placement)
  const userNames = new Map<string, string>();
  const userNameOf = (ident: string) => {
    let n = userNames.get(ident);
    if (n === undefined) {
      n = nameOfIdent(ident);
      userNames.set(ident, n);
    }
    return n;
  };
  // virtual-instance priority inputs: tree A's per name, and per peer-decision object its signature and JSON
  const virtualFromBake = new Map<string, {wsA: Map<string, Set<string>>, bakeP: Map<string, number>}>();
  // uses an unchanged user lost in an earlier round because its folder stopped holding it (name, user, folder,
  // ident): if the folder holds the user again, the use is the one it had, history and all (optimism@0.18.0 in
  // @post-office/message-template-contracts, gone for one round while the package's new @apollo/client was placed)
  const awayUses = new Map<string, Use>();
  const awayKey = (name: string, u: string, c: string, i: string) => `${name}\u0000${u}\u0000${c}\u0000${i}`;
  // the same uses (peer ones too) per name and user: once the user has left every folder it had a use of the name
  // in, the name's uses no longer name it, and the user's folder coming back (its move places the name again)
  // finds them here (cpu-features@0.0.10, gone for one round while ssh2 1.17.0 replaced ssh2 1.15.0, its only
  // user, at dockerode: buildcheck and its nested node-gyp lost their only user)
  const awayByName = new Map<string, Map<string, Map<string, Use>>>();
  const putAway = (name: string, x: Use) => {
    let byU = awayByName.get(name);
    if (!byU)
      awayByName.set(name, byU = new Map());
    let l = byU.get(x.u);
    if (!l)
      byU.set(x.u, l = new Map());
    l.set(`${x.c}\u0000${x.i}\u0000${x.peer ?? 0}`, x);
  };
  const peerSigs = new WeakMap<Record<string, string>, string>();
  const peerJsons = new WeakMap<Record<string, string>, string>();
  for (const e of keyedEntries) {
    let l = keyNames.get(e.resolution);
    if (!l) {
      l = [];
      keyNames.set(e.resolution, l);
    }
    for (const k of e.keys)
      l.push(k.slice(0, k.indexOf(`@`, 1)));
  }
  return {
    traceNames, folderIsNew, mmsContainer, derivedShadows, placerInputB, passesB, passesAOf, resolvedB,
    resolvedWatchers, histPlaced, ghostPlaced, ghostUsesOf, unsettled, pending, templateUsers, goneIndex, userNameOf,
    virtualFromBake, awayUses, awayKey, awayByName, putAway, peerSigs, peerJsons, peerIdentsOfUser,
  };
}
