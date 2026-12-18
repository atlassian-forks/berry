import path                                                 from 'path';
import {folderOf, aliasOfContainer}                         from '../placer';
import {nameOfIdent, BakedVirtual, BakedBuild}              from '../state';
import {ruleHit}                                            from '../rules';
import type {FolderChange}                                  from '../apply';
import {LockEntry, Use, Guard}                              from './common';
import {entryStartAt, parseEntry, devirt, unquote, peersOf} from './lockfile';
import type {readSourceDelta}                               from './sourceDelta';
import type {openState}                                     from './stateFile';
import type {followExtensions}                              from './extensions';
import type {checkEntries}                                  from './entryChecks';
import type {seedChanges}                                   from './seeds';
import type {readManifestChanges}                           from './manifestChanges';
import type {workingUses}                                   from './uses';
import type {peerIdents}                                    from './peerIdents';
import type {Base, From}                                    from './context';

export type TreeDeltaInput =
  Base<`counts` | `cwd` | `lap` | `result`>
  & From<typeof readSourceDelta, `changedEntriesB` | `indexB` | `localRelink` | `localRewrite` | `lockB`>
  & From<typeof openState, `nodeChanged` | `state`>
  & From<typeof followExtensions, `extend`>
  & From<typeof checkEntries, `contentChanged`>
  & From<typeof seedChanges, `lookupB` | `wsAdded` | `wsRemoved`>
  & From<typeof readManifestChanges,
    `binChangedWorkspaces` | `binNamesOf` | `dependenciesMetaA` | `descriptorFor` | `ownBinsAtB` | `rootManifestB` |
    `wsSelfBins`>
  & From<typeof workingUses, `S` | `changedUsers` | `getUses` | `hostOf` | `oldHosts` | `placed` | `rec`>
  & From<typeof peerIdents, `wsAddedManifestsP` | `wsBinTargets` | `wsBinTargetsMovedP`>;

// 8. Tree delta: the folders that change, workspace bins, builds and renames
export async function treeDelta(input: TreeDeltaInput) {
  const {
    S, binChangedWorkspaces, binNamesOf, changedEntriesB, changedUsers, contentChanged, counts, cwd, dependenciesMetaA,
    descriptorFor, extend, getUses, hostOf, indexB, lap, localRelink, localRewrite, lockB, lookupB, nodeChanged,
    oldHosts, ownBinsAtB, placed, rec, result, rootManifestB, state, wsAdded, wsAddedManifestsP, wsBinTargets,
    wsBinTargetsMovedP, wsRemoved, wsSelfBins,
  } = input;
  // the replay path (replayRoute.ts) gives the folder changes themselves: tree B's replay against tree A
  const {replayFolders} = input as {replayFolders?: Array<FolderChange>};
  if (replayFolders)
    result.folders.push(...replayFolders);
  for (const name of replayFolders ? [] : [...S].sort()) {
    const before = oldHosts.get(name) ?? hostOf(name);
    const after = placed.get(name) ?? before;
    const keys = new Set([...before.keys(), ...after.keys()]);
    for (const c of keys) {
      const from = before.get(c) ?? null;
      const to = after.get(c) ?? null;
      if (from !== to)
        result.folders.push({folder: folderOf(c, name), from, to});
    }
  }
  for (const ident of contentChanged) {
    // under its own name and every alias the lockfile installs it as
    const names = new Set([nameOfIdent(ident)]);
    for (const e of [...changedEntriesB.values(), ...[...localRewrite.values()].map(x => x.entry), ...localRelink.values()])
      if (e.resolution === ident)
        for (const k of e.keys)
          names.add(k.slice(0, k.indexOf(`@`, 1)));
    for (const n of names) {
      for (const [c, i] of placed.get(n) ?? hostOf(n)) {
        const folder = folderOf(c, n);
        if (i === ident && !result.folders.some(f => f.folder === folder))
          result.folders.push({folder, from: ident, to: ident});
      }
    }
  }
  counts.contentChanged = contentChanged.size;
  // A workspace bin is linked only when its target exists: a target added or removed at B (prebuilt output
  // in git) links or unlinks it, as a bin field change does (bake record; older states have none)
  if (wsBinTargetsMovedP !== null) {
    const targetOf = wsBinTargets;
    const moved = (await wsBinTargetsMovedP).toString().split(`\0`).filter(x => x);
    for (const t of moved) {
      for (const w of targetOf.get(t) ?? []) {
        // every workspace still at B, not only those whose manifest or lockfile entry changed (wsAtB)
        if (wsRemoved.some(r => r.path === w.path))
          continue;
        binChangedWorkspaces.set(w.name, w.path);
        ruleHit(`ws-bin-changed`, w.name);
        if (!ownBinsAtB(w.path))
          continue;
        let m = wsSelfBins.get(w.path);
        if (!m)
          wsSelfBins.set(w.path, m = new Set());
        m.add(w.bin);
      }
    }
    counts.wsBinTargetsMoved = moved.length;
  }
  const wsAddedManifests = await wsAddedManifestsP;
  for (const [k, w] of wsAdded.entries()) {
    try {
      const body = wsAddedManifests[k];
      if (body === null)
        continue;
      const raw = JSON.parse(body.toString(`utf8`));
      const names = binNamesOf(raw);
      if (names.size > 0 && ownBinsAtB(w.path))
        wsSelfBins.set(w.path, names);
      else if (names.size > 0)
        ruleHit(`focus-ws-cleared-no-own-bins`, w.path);
    } catch {}
  }
  for (const [wsName, wsPath] of binChangedWorkspaces) {
    const ident = `${wsName}@workspace:${wsPath || `.`}`;
    for (const [c, i] of placed.get(wsName) ?? hostOf(wsName)) {
      const folder = folderOf(c, wsName);
      if (i === ident && !result.folders.some(f => f.folder === folder))
        result.folders.push({folder, from: ident, to: ident});
    }
  }
  result.folders.sort((x, y) => x.folder < y.folder ? -1 : x.folder > y.folder ? 1 : 0);
  // B's lockfile entry for a folder ident: the ident is the resolution, except where the reference has a
  // `#` (a patch, a `file:` package, a git commit) and the package has no peers: the ident keeps only what follows
  // it (hoisterIdent)
  const entryOf = (ident: string): LockEntry | null => {
    for (const e of changedEntriesB.values())
      if (e.resolution === ident)
        return e;
    const name = nameOfIdent(ident);
    const ref = ident.slice(name.length + 1);
    const isPatch = !/^[a-z]+:/.test(ref) || ref.includes(`::version=`) && !ref.startsWith(`npm:`);
    // the resolution line `"<ident>"` first: a patched package with peers keeps its whole reference in its ident
    // (always a virtual copy, see parseEntry), so the ident is the resolution as written
    const quoted = JSON.stringify(ident);
    let idx = !quoted.includes(`\\`) ? indexB.resolutionLine(quoted.slice(1, -1)) : lockB.indexOf(`  resolution: ${quoted}\n`);
    // else, for a patch cut down to its selector, the first resolution line `"<name>@patch:...#<ref>"`
    if (idx >= 0 || !isPatch) {
      // found, or not a patch
    } else if (!ref.includes(`"`) && !ref.includes(`\\`)) {
      idx = indexB.patchLine(name, ref);
    } else {
      const tail = `#${ref}"\n`;
      for (let from = 0; ;) {
        const k = lockB.indexOf(tail, from);
        if (k < 0)
          break;
        const lineStart = lockB.lastIndexOf(10, k) + 1;
        const line = lockB.toString(`utf8`, lineStart, k + tail.length - 1);
        if (line.startsWith(`  resolution: "${name}@patch:`)) {
          idx = lineStart;
          break;
        }
        from = k + 1;
      }
    }
    if (idx < 0 && isPatch) {
      // an ident cut after the first `#` of a reference that is not a patch (a `file:` folder or archive, a git
      // commit): the resolution of the same name that ends with it
      const tail = `#${ref}"\n`;
      for (let from = 0; ;) {
        const k = lockB.indexOf(tail, from);
        if (k < 0)
          break;
        const lineStart = lockB.lastIndexOf(10, k) + 1;
        if (lockB.toString(`utf8`, lineStart, k).startsWith(`  resolution: "${name}@`)) {
          idx = lineStart;
          break;
        }
        from = k + 1;
      }
    }
    if (idx < 0)
      return null;
    const start = entryStartAt(lockB, lockB.lastIndexOf(10, idx - 1) + 1);
    return start >= 0 ? extend(parseEntry(lockB, start).entry) : null;
  };
  // `enableScripts: false`, except the packages the root `dependenciesMeta` marks `built: true`. Yarn builds
  // such a package in every folder of it whenever its build hash changes, and the hash covers every folder
  // it is in: so a folder of it added, changed or removed rebuilds it in all its folders at B
  // Project.getDependencyMeta: the `name` entry, then the `name@<exact version>` one over it
  const builtIn = (dependenciesMeta: Record<string, any>, ident: string) => {
    const n = nameOfIdent(ident);
    if (!Object.keys(dependenciesMeta).some(k => k === n || k.startsWith(`${n}@`)))
      return false;
    const meta: Record<string, any> = {...(dependenciesMeta[n] ?? {})};
    const version = entryOf(ident)?.version;
    if (typeof version === `string` && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) && dependenciesMeta[`${n}@${version}`])
      Object.assign(meta, dependenciesMeta[`${n}@${version}`]);
    return meta.built === true;
  };
  const dependenciesMetaB: Record<string, any> = rootManifestB.dependenciesMeta ?? {};
  const isBuilt = (ident: string) => builtIn(dependenciesMetaB, ident);
  const builds = new Map<string, Set<string>>(); // ident -> its folders at B
  for (const f of result.folders)
    for (const i of [f.from, f.to])
      if (i !== null && !i.includes(`@workspace:`) && isBuilt(i))
        builds.set(i, new Set());
  // a package that turns `built: true` has no build state at A: Yarn builds it in every folder of it. One that
  // stops being built keeps what its last build wrote
  if (dependenciesMetaA !== null) {
    const metaA = dependenciesMetaA ?? {};
    // every name whose meta changed (a `name@<version>` entry can turn one version on or off)
    const names = new Set([...new Set([...Object.keys(metaA), ...Object.keys(dependenciesMetaB)])]
      .filter(k => JSON.stringify(metaA[k]) !== JSON.stringify(dependenciesMetaB[k]))
      .map(k => k.indexOf(`@`, 1) > 0 ? k.slice(0, k.indexOf(`@`, 1)) : k));
    for (const n of names) {
      const idents = new Set([...(rec(n)?.folders ?? []).map(fo => devirt(fo.loc)), ...result.folders.filter(f => f.to !== null && nameOfIdent(f.to) === n).map(f => f.to!)]);
      for (const i of idents)
        if (!i.includes(`@workspace:`) && isBuilt(i) && !builtIn(metaA, i))
          builds.set(i, new Set());
    }
  }
  // Yarn's build hash of a built package covers the locators of its whole dependency tree (Project.ts
  // getBaseHash): a package in it whose dependencies change (a changed user) rebuilds it in all its folders. So
  // does a virtual instance in it that gets another name (BakedVirtual): Yarn's peer-pass order, which picks the
  // name, is not known here, so a possible rename rebuilds it too (the build writes what it wrote before; Yarn
  // would have rerun it or kept the same output)
  const normUser = (u: string) => u.replace(`$wsroot$@`, `@`);
  const renameable = (v: BakedVirtual) => {
    if (!S.has(v.name))
      return false;
    if (v.pr === null || v.parent === null)
      return true;
    const sameInstance = (x: Use) => x.i === v.i && JSON.stringify(x.pr ?? {}) === v.pr;
    const usersA = new Set((rec(v.name)?.uses ?? []).filter(x => sameInstance(x as Use)).map(x => normUser(x.u)));
    const usersB = new Set(getUses(v.name).filter(sameInstance).map(x => normUser(x.u)));
    return !usersB.has(v.parent) || [...usersB].some(u => !usersA.has(u));
  };
  for (const b of state.get<Array<BakedBuild>>(`\u0000builds`) ?? []) {
    const ident = devirt(b.ident);
    if (!isBuilt(ident) || builds.has(ident))
      continue;
    if (nodeChanged) {
      builds.set(ident, new Set());
      counts.packageRebuildsByNode = (counts.packageRebuildsByNode ?? 0) + 1;
    } else if (changedUsers.has(b.ident) || b.reach.some(i => changedUsers.has(i))) {
      builds.set(ident, new Set());
      counts.packageRebuildsByTree = (counts.packageRebuildsByTree ?? 0) + 1;
      ruleHit(`build-tree-rebuild`, ident);
    } else if (b.virtuals.some(renameable)) {
      builds.set(ident, new Set());
      counts.packageRebuildsByRename = (counts.packageRebuildsByRename ?? 0) + 1;
      ruleHit(`build-rename-rebuild`, ident);
    }
  }
  for (const [ident, locs] of builds) {
    for (const fo of rec(nameOfIdent(ident))?.folders ?? [])
      if (devirt(fo.loc) === ident)
        locs.add(fo.f);
    for (const f of result.folders) {
      if (f.from === ident && f.to !== ident)
        locs.delete(f.folder);
      if (f.to === ident)
        locs.add(f.folder);
    }
    if (locs.size === 0)
      builds.delete(ident);
  }
  counts.packageBuilds = [...builds.values()].reduce((n, l) => n + l.size, 0);
  // Counted, not handled (needs a bake record of Yarn's state order): a package gaining a folder is hardlinked from
  // the first copy that stays in the order of the state Yarn reads (a DFS of tree A's location tree); the writer
  // takes the record's first. Only copies that differ (a build, or anything writing into one copy) tell them apart
  {
    const touched = new Set(result.folders.map(f => f.folder));
    const seen = new Set<string>();
    for (const f of result.folders) {
      if (f.to === null || f.from === f.to || seen.has(f.to))
        continue;
      seen.add(f.to);
      const stay = new Set<string>();
      for (const name of new Set([aliasOfContainer(f.folder)!, nameOfIdent(f.to)]))
        for (const fo of rec(name)?.folders ?? [])
          if (devirt(fo.loc) === f.to && !touched.has(fo.f))
            stay.add(fo.f);
      if (stay.size >= 2) {
        counts.copySourceUnsure = (counts.copySourceUnsure ?? 0) + 1;
        if (isBuilt(f.to))
          counts.copySourceUnsureBuilt = (counts.copySourceUnsureBuilt ?? 0) + 1;
      }
    }
  }

  // What Yarn's build step puts in a build's environment besides the base (scriptUtils makeScriptEnv for the
  // package's locator): where Yarn finds the package (npm_package_json) and the binaries of the package and
  // of its dependencies, each at where Yarn finds that package. Read here, while the state file is open, for
  // the plan (result.builds); the build itself runs with the fast path's own lookup (runPackageBuilds).
  // NodeModulesLinker.findPackageLocation: the B install state lists a locator's folders in descending path
  // order; the shallowest one inside <startingCwd>/node_modules, else the shallowest one
  const startingCwd = process.cwd();
  const yarnLocation = (folders: Iterable<string>) => {
    const sorted = [...folders]
      .sort((x, y) => x < y ? 1 : x > y ? -1 : 0)
      .sort((x, y) => x.split(`/`).length - y.split(`/`).length);
    const startingModules = `${path.join(startingCwd, `node_modules`)}/`;
    return sorted.find(f => path.join(cwd, f).startsWith(startingModules)) ?? sorted[0] ?? null;
  };
  // folder -> ident of every folder named `name` at B
  const foldersAtB = (name: string) => {
    const m = new Map<string, string>();
    for (const fo of rec(name)?.folders ?? [])
      m.set(fo.f, devirt(fo.loc));
    for (const f of result.folders) {
      if (aliasOfContainer(f.folder) !== name)
        continue;
      if (f.to === null)
        m.delete(f.folder);
      else
        m.set(f.folder, f.to);
    }
    return m;
  };
  const binsOf = (e: LockEntry | null) => {
    const out: Array<[string, string]> = [];
    for (const o of e?.other ?? []) {
      if (!o.startsWith(`bin:`))
        continue;
      const m = o.slice(`bin:`.length).match(/^("(?:[^"\\]|\\.)*"|[^:]+):\s*(.*)$/);
      if (m)
        out.push([unquote(m[1]), unquote(m[2])]);
    }
    return out;
  };
  for (const [ident, locs] of builds) {
    const self = entryOf(ident);
    const packageLocation = yarnLocation(locs)!;
    const binaries: Array<[string, string]> = [];
    const addBins = (e: LockEntry | null, loc: string) => {
      for (const [binName, target] of binsOf(e))
        binaries.push([binName, path.resolve(cwd, loc, target)]);
    };
    // getPackageAccessibleBinaries: the package itself, then its dependencies in order of name (a virtual
    // copy's peers among them); one Yarn does not install (another platform's) has none
    addBins(self, packageLocation);
    const deps = self?.dependencies ?? {};
    const names = [...new Set([...Object.keys(deps), ...(self ? peersOf(self) : [])])].sort();
    const firstLoc = [...locs].sort()[0];
    for (const n of names) {
      let depIdent: string | null = null;
      let depEntry: LockEntry | null = null;
      if (typeof deps[n] === `string`) {
        // the lockfile keys the range after Yarn's reduceDependency (root resolutions, compat patches)
        let descriptor = `${n}@${deps[n]}`;
        try {
          descriptor = descriptorFor(null, n, deps[n], ident);
        } catch (error) {
          if (!(error instanceof Guard))
            throw error;
        }
        depEntry = lookupB(descriptor) ?? lookupB(`${n}@${deps[n]}`);
        depIdent = depEntry?.resolution ?? null;
        if (depEntry === null || binsOf(depEntry).length === 0)
          continue;
      }
      const at = foldersAtB(n);
      if (depIdent === null) {
        // a peer: the copy its parent gives it, which is what Node finds from the package's folder
        for (let d = firstLoc; ; d = path.posix.dirname(d)) {
          if (path.posix.basename(d) !== `node_modules`) {
            const found = at.get(path.posix.join(d, `node_modules`, n));
            if (found !== undefined) {
              depIdent = found;
              break;
            }
          }
          if (d === `.` || d === ``)
            break;
        }
        if (depIdent === null || depIdent.includes(`@workspace:`))
          continue;
        depEntry = entryOf(depIdent);
      }
      const loc = yarnLocation([...at].filter(([, i]) => i === depIdent).map(([f]) => f));
      if (loc !== null)
        addBins(depEntry, loc);
    }
    result.builds.push({ident, folders: [...locs].sort(), packageLocation, binaries: binaries.map(([n, b]) => `${n}=${path.relative(cwd, b)}`)});
  }
  lap(`diffMs`);
  return {entryOf, builds};
}
