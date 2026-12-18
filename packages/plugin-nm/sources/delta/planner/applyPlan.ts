import {npath}                             from '@yarnpkg/fslib';
import {folderOf, aliasOfContainer}        from '../placer';
import {ScriptedWorkspace, nameOfIdent}    from '../state';
import {BinClash, BinOrderModel, pickByCreation} from '../binOrder';
import {BinChoice, applyDelta, ApplyGuard} from '../apply';
import {binClashRule}                      from '../binRule';
import {ruleHit}                           from '../rules';
import type {readChanges}                  from './changedFiles';
import {devirt, npmAliasNamesOf}           from './lockfile';
import {DEP_FIELDS, Guard}                 from './common';
import type {readSourceDelta}              from './sourceDelta';
import type {openState}                    from './stateFile';
import type {checkEntries}                 from './entryChecks';
import type {seedChanges}                  from './seeds';
import type {readManifestChanges}          from './manifestChanges';
import type {workingUses}                  from './uses';
import type {changePackages}               from './changedPackages';
import type {peerIdents}                   from './peerIdents';
import type {walkAtB}                      from './walkAtB';
import type {replayAtB}                    from './replayB';
import type {place}                        from './placement';
import type {treeDelta}                    from './treeDelta';
import type {Base, From}                   from './context';

export type ApplyPlanInput =
  Base<`apply` | `cleanups` | `counts` | `cwd` | `lap` | `plugins` | `report` | `result` | `timings`>
  & From<typeof readChanges, `headStart`>
  & From<typeof readSourceDelta, `fetchContext` | `localRewrite` | `lockB`>
  & From<typeof openState, `state`>
  & From<typeof checkEntries, `contentChanged`>
  & From<typeof seedChanges, `wsAdded` | `wsRemoved`>
  & From<typeof readManifestChanges, `rootManifestB` | `wsSelfBins`>
  & From<typeof workingUses, `hostOf` | `placed` | `rec`>
  & From<typeof changePackages, `goneContainers`>
  & From<typeof peerIdents, `wsBins`>
  & From<typeof walkAtB, `innerWsOrderB`>
  & From<typeof replayAtB, `replayB` | `replayWhyB`>
  & From<typeof place, `replayPlaced`>
  & From<typeof treeDelta, `entryOf`>;

// 9. Apply: workspace entries of .yarn-state.yml, bin clashes, and writing the folders
export async function applyPlan(input: ApplyPlanInput) {
  const {
    apply, cleanups, contentChanged, counts, cwd, entryOf, fetchContext, goneContainers, headStart, hostOf,
    innerWsOrderB, lap, localRewrite, lockB, placed, plugins, rec, replayB, replayPlaced, replayWhyB, report, result,
    rootManifestB, state, timings, wsAdded, wsBins, wsRemoved, wsSelfBins,
  } = input;
  // Workspace entries of node_modules/.yarn-state.yml at B (afm reads them): removed ones go, added ones get
  // the folders their links are in
  const wsEntryChanges = new Map<string, Array<string>>();
  for (const w of wsRemoved)
    wsEntryChanges.set(`${w.name}@workspace:${w.path || `.`}`, []);
  for (const w of wsAdded) {
    const key = `${w.name}@workspace:${w.path || `.`}`;
    const locs: Array<string> = [];
    for (const [c, i] of placed.get(w.name) ?? hostOf(w.name))
      if (i === key)
        locs.push(folderOf(c, w.name));
    wsEntryChanges.set(key, locs);
  }

  // the plan's folders at B against Yarn's own tree B (planner/replayB.ts): every folder, with its ident
  let replayMatch: boolean | undefined;
  let planWhy: string | null = null;
  const replayMatches = (): boolean => {
    if (replayMatch !== undefined)
      return replayMatch;
    replayMatch = false;
    const r = replayB();
    if (r === null)
      return false;
    const bo = state.get<{layout: Array<[string, string]>}>(`\u0000binorder`);
    const changed = new Map(result.folders.filter(f => f.from !== f.to).map(f => [f.folder, f.to]));
    const planB = new Map<string, string>();
    for (const [f, l] of bo?.layout ?? [])
      if (!changed.has(f))
        planB.set(f, devirt(l));
    for (const [f, to] of changed)
      if (to !== null)
        planB.set(f, to);
    let why: string | null = null;
    if (r.layout.length !== planB.size) {
      const inReplay = new Set(r.layout.map(([f]) => f));
      const extra = [...planB.keys()].filter(f => !inReplay.has(f));
      const missing = r.layout.filter(([f]) => !planB.has(f)).map(([f]) => f);
      why = `the replay gives ${r.layout.length} folders, the plan ${planB.size} (plan only: ${extra.length}${extra.length ? `, ${extra.slice(0, 3).join(` `)}` : ``}; replay only: ${missing.length}${missing.length ? `, ${missing.slice(0, 3).join(` `)}` : ``})`;
    }
    for (const [f, l] of r.layout) {
      if (why !== null)
        break;
      const p = planB.get(f);
      if (p !== devirt(l))
        why = `the replay holds ${devirt(l)} at ${f}, the plan ${p ?? `nothing`}`;
    }
    counts.replayPlanDiffers = why === null ? 0 : 1;
    if (why !== null)
      ruleHit(`replay-b-unused`, why);
    replayMatch = why === null;
    planWhy = why;
    return replayMatch;
  };
  // a placement the replay answered (placement.ts) holds only when the whole plan is the replay's tree B
  if (replayPlaced.size > 0 && !replayMatches())
    throw new Guard(`${[...replayPlaced][0]}: a placement tree B's replay answered, but the plan is not the replay's tree B (${replayWhyB() ?? planWhy ?? `the replay's folders differ from the plan`})`);
  // read before the state file closes
  const scripted = state.get<Array<ScriptedWorkspace>>(`\u0000scripts`) ?? [];
  // `.bin` names two packages share in one node_modules: the bake's records (older states have none)
  const binClashes = state.get<Array<BinClash>>(`\u0000bins`);
  let bins: BinChoice | null = null;
  if (binClashes !== null) {
    // which of two providers the running Yarn links (binRule.ts); only the writer asks
    const binRule = apply ? await binClashRule(npath.toPortablePath(cwd)) : null;
    const identChanged = result.folders.filter(f => f.from !== f.to);
    const changedFolders = new Set(identChanged.map(f => f.folder));
    const touchedIdents = new Set<string>();
    for (const f of identChanged)
      for (const i of [f.from, f.to])
        if (i !== null)
          touchedIdents.add(i);
    // the folders at or above a changed one, up to its container's node_modules
    const changedBelow = new Set<string>();
    for (const f of changedFolders)
      for (let p = f; p.includes(`node_modules/`) && !changedBelow.has(p); p = p.slice(0, p.lastIndexOf(`/`)))
        changedBelow.add(p);
    const atA = new Map<string, Array<string>>();
    const forced = new Map<string, Set<string>>();
    for (const k of binClashes) {
      atA.set(`${k.c}\u0000${k.n}`, k.p);
      // a provider, or a folder that orders it, changes: Yarn's pick may move
      const provider = k.p.some(f => changedFolders.has(f));
      const touched = k.ids.some(i => touchedIdents.has(i));
      // a folder that comes, goes or changes below a provider (or its scope, against a provider outside it): k.ids
      // holds only tree A's idents there, and a locator new to the subtree creates the provider's folder in
      // buildLocationTree when it first appears, which may be before the other provider's (townsquare
      // 1104-12+12h-c465: folders new below node_modules/oas-resolver at B make Yarn create it before
      // node_modules/resolve, so resolve's bin is linked, last wins; tree A's oas-resolver link was left)
      let below = false;
      if (!provider && !touched) {
        const nm = k.c ? `${k.c}/node_modules` : `node_modules`;
        const scopeOf = (f: string) => f.startsWith(`${nm}/@`) ? f.slice(0, f.indexOf(`/`, nm.length + 2)) : null;
        below = k.p.some(f => {
          const s = scopeOf(f);
          return changedBelow.has(s !== null && k.p.some(q => scopeOf(q) !== s) ? s : f);
        });
        if (below)
          ruleHit(`bin-clash-subtree-changed`, `${k.c || `<root>`}/node_modules/.bin/${k.n}`);
      }
      if (provider || touched || below) {
        let m = forced.get(k.c);
        if (!m)
          forced.set(k.c, m = new Set());
        m.add(k.n);
      }
    }
    counts.binClashesRechecked = [...forced.values()].reduce((n, m) => n + m.size, 0);
    // a workspace's own bins (createBinSymlinkMap gives them to its node_modules/.bin, over its dependencies')
    for (const [wsPath, names] of wsSelfBins) {
      let m = forced.get(wsPath);
      if (!m)
        forced.set(wsPath, m = new Set());
      for (const n of names)
        m.add(n);
    }
    let model: BinOrderModel | null = null;
    // tree A's folders and the plan's folders at B
    const binorder = () => {
      const bo = state.get<{layout: Array<[string, string]>, rootOriginalsEnd: number | null, wsWindows?: Record<string, [number, number]> | null}>(`\u0000binorder`);
      const layoutA = bo?.layout ?? [];
      const foldersB = new Map<string, string>();
      for (const [f, l] of layoutA)
        if (!changedFolders.has(f))
          foldersB.set(f, devirt(l));
      for (const f of identChanged)
        if (f.to !== null)
          foldersB.set(f.folder, f.to);
      return {bo, layoutA, foldersB};
    };
    // Yarn's own creation order at B (planner/replayB.ts), once the plan's folders are its folders
    const replayCreated = (): Map<string, number> | null => {
      const r = replayB();
      if (r === null || !replayMatches())
        return null;
      return r.created;
    };
    // tree A's workspace bins (the bake records every workspace that has one; older states have no record)
    const wsBinsA = wsBins === null ? null : new Map(wsBins.map(w => [`${w.name}@workspace:${w.path || `.`}`, new Map(Object.entries(w.bins))] as const));
    bins = {
      providersAtA: (c, n) => atA.get(`${c}\u0000${n}`) ?? null,
      forced,
      wsBinsAtA: ident => wsBinsA === null ? null : wsBinsA.get(ident) ?? new Map(),
      winner: (c, n, providers) => {
        if (binRule === null)
          return {why: `which provider the running Yarn links is not known (binRule.ts)`};
        counts.binPicks = (counts.binPicks ?? 0) + 1;
        // Yarn's own creation order at B (planner/replayB.ts): first where the replay already placed names, else
        // only once tree A's order cannot tell (a fast plan never replays)
        const fromReplay = (): {folder: string} | {why: string} | null => {
          const created = replayCreated();
          if (created === null)
            return null;
          const picked = pickByCreation(created, c, providers, binRule === `first`);
          if (picked === null)
            return {why: `a provider of ${n} in ${c || `<root>`}/node_modules is not in the replayed tree B`};
          ruleHit(`bin-order-replay`, `${c || `<root>`}/node_modules/.bin/${n}`);
          return {folder: picked};
        };
        if (replayPlaced.size > 0) {
          const picked = fromReplay();
          if (picked !== null)
            return picked;
        }
        if (model === null) {
          const tm = Date.now();
          const {bo, layoutA, foldersB} = binorder();
          const order = new Map<string, number>();
          const locA = new Map<string, string>();
          layoutA.forEach(([f, l], i) => {
            order.set(f, i);
            locA.set(f, l);
          });
          const rootOriginals = new Set<string>();
          for (const field of DEP_FIELDS)
            for (const n of Object.keys(rootManifestB[field] ?? {}))
              rootOriginals.add(n);
          model = new BinOrderModel(order, locA, changedFolders, foldersB, {rootOriginalsEnd: bo?.rootOriginalsEnd ?? null, rootOriginals, wsWindows: bo?.wsWindows ? new Map(Object.entries(bo.wsWindows)) : null, innerOrderB: innerWsOrderB, firstWins: binRule === `first`});
          timings.binOrderModelMs = Date.now() - tm;
          counts.binFirstWins = binRule === `first` ? 1 : 0;
        }
        const folder = model.winner(c, providers);
        counts.binPicks = (counts.binPicks ?? 0) + 1;
        if (folder !== null)
          return {folder};
        return fromReplay() ?? {why: `Yarn's order of ${model.describe(c, providers)} at B cannot be told from tree A`, subcase: providers.some(p => changedFolders.has(p)) ? `bin-provider-changed` : `bin-providers-unchanged`};
      },
    };
  }

  // 9. Apply (iteration 2): write the folders and their .bin links (none: the head start's downloads stop)
  if (result.folders.length === 0)
    headStart.stop();
  if (apply && result.folders.length > 0) {
    const touched = new Set(result.folders.map(f => f.folder));
    const copies = new Map<string, string>();
    // the names B's lockfile installs a package under besides its own (npm aliases: `<alias>: "npm:<name>@<range>"`):
    // Yarn hardlinks every copy of a locator from one, whatever folder name it has
    let lockAliases: Map<string, Set<string>> | null = null;
    const lockAliasNamesOf = (name: string): Set<string> => {
      lockAliases ??= npmAliasNamesOf(lockB.toString(`utf8`));
      return lockAliases.get(name) ?? new Set();
    };
    for (const f of result.folders) {
      if (f.to === null || copies.has(f.to) || contentChanged.has(f.to))
        continue;
      const alias = aliasOfContainer(f.folder)!;
      for (const name of new Set([alias, nameOfIdent(f.to)])) {
        for (const fo of rec(name)?.folders ?? []) {
          if (devirt(fo.loc) === f.to && !touched.has(fo.f) && !copies.has(f.to))
            copies.set(f.to, fo.f);
        }
      }
      if (copies.has(f.to))
        continue;
      for (const name of lockAliasNamesOf(nameOfIdent(f.to))) {
        for (const fo of rec(name)?.folders ?? []) {
          if (devirt(fo.loc) === f.to && !touched.has(fo.f) && !copies.has(f.to)) {
            copies.set(f.to, fo.f);
            ruleHit(`copy-from-alias-folder`, f.to);
          }
        }
      }
    }
    // a local package resolved again to other files: its new resolution, its archive made without a checksum (the
    // lockfile Yarn would write then has the new one)
    const checksumOf = (ident: string) => localRewrite.has(ident) ? null : entryOf(ident)?.checksum ?? null;
    const integrityOf = (ident: string) => localRewrite.has(ident) ? null : entryOf(ident)?.integrity ?? null;
    const resolutionOf = (ident: string) => {
      const local = localRewrite.get(ident);
      if (local)
        return local.raw;
      const e = entryOf(ident);
      return e ? e.rawResolution ?? e.resolution : null;
    };
    try {
      // Yarn's add list (persistNodeModulesWith): the folders that held another package at A first, in the order of
      // the state it read, then the new ones, per locator of B's map in descending path order. Known here: a single
      // folder that held another package, or only new ones of a package without peers (one locator at B)
      const firstOf = (ident: string, fs: Array<{folder: string, from: string | null}>) => {
        const held = fs.filter(f => f.from !== null);
        if (held.length === 1)
          return held[0].folder;
        const e = held.length === 0 ? entryOf(ident) : null;
        if (e !== null && Object.keys(e.peerDependencies).length === 0 && e.peerMeta.length === 0)
          return fs.reduce((x, y) => y.folder > x.folder ? y : x).folder;
        return null;
      };
      // apply.ts narrows the head start's fetches to what it writes and queues the rest (none queued yet: it stops,
      // and apply.ts queues its own)
      const fetchQueue = headStart.queue();
      if (fetchQueue === null)
        headStart.stop();
      const fetches = report.counter();
      try {
        result.applied = await applyDelta({cwd, folders: result.folders, copyOf: ident => copies.get(ident) ?? null, firstOf, checksumOf, integrityOf, resolutionOf, plugins, timings, bins, fetchContext, goneContainers, fetchQueue, background: cleanup => cleanups.push(cleanup), onFetched: fetches.set});
      } finally {
        fetches.stop();
      }
    } catch (error) {
      if (error instanceof ApplyGuard)
        throw new Guard(`cannot apply: ${error.message}`, error.subcase);
      throw error;
    }
    lap(`applyTotalMs`);
  }
  return {wsEntryChanges, scripted};
}
