import {npath}                             from '@yarnpkg/fslib';
import {folderOf, aliasOfContainer}        from '../placer';
import {ScriptedWorkspace, nameOfIdent}    from '../state';
import {BinClash, BinOrderModel}           from '../binOrder';
import {BinChoice, applyDelta, ApplyGuard} from '../apply';
import {binClashRule}                      from '../binRule';
import {ruleHit}                           from '../rules';
import {devirt}                            from './lockfile';
import {DEP_FIELDS, Guard}                 from './common';
import type {readSourceDelta}              from './sourceDelta';
import type {prefetchArchives}             from './prefetchArchives';
import type {openState}                    from './stateFile';
import type {checkEntries}                 from './entryChecks';
import type {seedChanges}                  from './seeds';
import type {readManifestChanges}          from './manifestChanges';
import type {workingUses}                  from './uses';
import type {changePackages}               from './changedPackages';
import type {peerIdents}                   from './peerIdents';
import type {walkAtB}                      from './walkAtB';
import type {treeDelta}                    from './treeDelta';
import type {Base, From}                   from './context';

export type ApplyPlanInput =
  Base<`apply` | `cleanups` | `counts` | `cwd` | `lap` | `plugins` | `result` | `timings`>
  & From<typeof readSourceDelta, `localRewrite` | `lockB`>
  & From<typeof prefetchArchives, `applyFetchContext` | `prefetch`>
  & From<typeof openState, `state`>
  & From<typeof checkEntries, `contentChanged`>
  & From<typeof seedChanges, `wsAdded` | `wsRemoved`>
  & From<typeof readManifestChanges, `rootManifestB` | `wsSelfBins`>
  & From<typeof workingUses, `hostOf` | `placed` | `rec`>
  & From<typeof changePackages, `goneContainers`>
  & From<typeof peerIdents, `wsBins`>
  & From<typeof walkAtB, `innerWsOrderB`>
  & From<typeof treeDelta, `entryOf`>;

// 9. Apply: workspace entries of .yarn-state.yml, bin clashes, and writing the folders
export async function applyPlan(input: ApplyPlanInput) {
  const {
    apply, applyFetchContext, cleanups, contentChanged, counts, cwd, entryOf, goneContainers, hostOf, innerWsOrderB, lap,
    localRewrite, lockB, placed, plugins, prefetch, rec, result, rootManifestB, state, timings, wsAdded, wsBins, wsRemoved,
    wsSelfBins,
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
    // tree A's workspace bins (the bake records every workspace that has one; older states have no record)
    const wsBinsA = wsBins === null ? null : new Map(wsBins.map(w => [`${w.name}@workspace:${w.path || `.`}`, new Map(Object.entries(w.bins))] as const));
    bins = {
      providersAtA: (c, n) => atA.get(`${c}\u0000${n}`) ?? null,
      forced,
      wsBinsAtA: ident => wsBinsA === null ? null : wsBinsA.get(ident) ?? new Map(),
      winner: (c, n, providers) => {
        if (binRule === null)
          return {why: `which provider the running Yarn links is not known (binRule.ts)`};
        if (model === null) {
          const tm = Date.now();
          const rec = state.get<{layout: Array<[string, string]>, rootOriginalsEnd: number | null, wsWindows?: Record<string, [number, number]> | null}>(`\u0000binorder`);
          const layoutA = rec?.layout ?? [];
          const order = new Map<string, number>();
          const locA = new Map<string, string>();
          const foldersB = new Map<string, string>();
          layoutA.forEach(([f, l], i) => {
            order.set(f, i);
            locA.set(f, l);
            if (!changedFolders.has(f))
              foldersB.set(f, devirt(l));
          });
          for (const f of identChanged)
            if (f.to !== null)
              foldersB.set(f.folder, f.to);
          const rootOriginals = new Set<string>();
          for (const field of DEP_FIELDS)
            for (const n of Object.keys(rootManifestB[field] ?? {}))
              rootOriginals.add(n);
          model = new BinOrderModel(order, locA, changedFolders, foldersB, {rootOriginalsEnd: rec?.rootOriginalsEnd ?? null, rootOriginals, wsWindows: rec?.wsWindows ? new Map(Object.entries(rec.wsWindows)) : null, innerOrderB: innerWsOrderB, firstWins: binRule === `first`});
          timings.binOrderModelMs = Date.now() - tm;
          counts.binFirstWins = binRule === `first` ? 1 : 0;
        }
        const folder = model.winner(c, providers);
        counts.binPicks = (counts.binPicks ?? 0) + 1;
        return folder !== null ? {folder} : {why: `Yarn's order of ${model.describe(c, providers)} at B cannot be told from tree A`};
      },
    };
  }

  // 9. Apply (iteration 2): write the folders and their .bin links
  if (apply && result.folders.length > 0) {
    const touched = new Set(result.folders.map(f => f.folder));
    const copies = new Map<string, string>();
    // the names B's lockfile installs a package under besides its own (npm aliases: `<alias>: "npm:<name>@<range>"`):
    // Yarn hardlinks every copy of a locator from one, whatever folder name it has
    let lockAliases: Map<string, Set<string>> | null = null;
    const lockAliasNamesOf = (name: string): Set<string> => {
      if (lockAliases === null) {
        lockAliases = new Map();
        const re = /^ +"?([^"\s:]+)"?: "?npm:((?:@[^/@"\s]+\/)?[^@"\s]+)@/gm;
        const text = lockB.toString(`utf8`);
        for (let m = re.exec(text); m !== null; m = re.exec(text)) {
          if (m[1] === m[2])
            continue;
          let l = lockAliases.get(m[2]);
          if (!l)
            lockAliases.set(m[2], l = new Set());
          l.add(m[1]);
        }
      }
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
    // a package whose only copies at A are folders this delta clears or removes (a hoisting move): apply.ts hardlinks
    // one into its staging folder before anything goes, and copies it from there
    const moved = new Map<string, string>();
    for (const f of result.folders) {
      if (f.to === null || copies.has(f.to) || moved.has(f.to) || contentChanged.has(f.to))
        continue;
      const names = new Set([aliasOfContainer(f.folder)!, nameOfIdent(f.to), ...lockAliasNamesOf(nameOfIdent(f.to))]);
      for (const name of names) {
        for (const fo of rec(name)?.folders ?? []) {
          if (devirt(fo.loc) === f.to && touched.has(fo.f) && !moved.has(f.to)) {
            moved.set(f.to, fo.f);
          }
        }
      }
    }
    // a local package resolved again to other files: its new resolution, its archive made without a checksum (the
    // lockfile Yarn would write then has the new one)
    const checksumOf = (ident: string) => localRewrite.has(ident) ? null : entryOf(ident)?.checksum ?? null;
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
      result.applied = await applyDelta({cwd, folders: result.folders, copyOf: ident => copies.get(ident) ?? null, movedCopyOf: ident => moved.get(ident) ?? null, firstOf, checksumOf, resolutionOf, plugins, timings, bins, fetchContext: await applyFetchContext, prefetch: await prefetch, goneContainers, background: cleanup => cleanups.push(cleanup)});
    } catch (error) {
      if (error instanceof ApplyGuard)
        throw new Guard(`cannot apply: ${error.message}`);
      throw error;
    }
    lap(`applyTotalMs`);
  }
  return {wsEntryChanges, scripted};
}
