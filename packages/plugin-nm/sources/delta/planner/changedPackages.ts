import {sourceKindOf}                 from '../apply';
import {nameOfIdent}                  from '../state';
import {LockEntry, Use, mkUse, stopOrDefer} from './common';
import {localPathOf}                  from './ranges';
import {ruleHit}                      from '../rules';
import {devirt, peersOf}              from './lockfile';
import type {readChanges}             from './changedFiles';
import type {readSourceDelta}         from './sourceDelta';
import type {checkEntries}            from './entryChecks';
import type {seedChanges}             from './seeds';
import type {readManifestChanges}     from './manifestChanges';
import type {workingUses}             from './uses';
import type {peerDecisions}           from './peerDecisions';
import type {editWorkspaces}          from './workspaceEdits';
import type {Base, From}              from './context';

export type ChangePackagesInput =
  Base<`counts` | `cwd` | `lap`>
  & From<typeof readChanges, `focusA`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB`>
  & From<typeof checkEntries,
    `checkSupportedEntry` | `isCompatible` | `isExternalSoft` | `isSoftEntry` | `isWorkspaceEntry`>
  & From<typeof seedChanges, `lookupB` | `userChanges` | `wsRecordAt`>
  & From<typeof readManifestChanges, `descriptorFor`>
  & From<typeof workingUses,
    `S` | `addSeed` | `containersB` | `depTemplates` | `getUses` | `noteUser` | `peerTemplates` | `rec` | `usesB`>
  & From<typeof peerDecisions, `peersOfIdent` | `withPeers`>
  & From<typeof editWorkspaces, `isWsB`>;

// Portals inside the project, and packages whose dependencies change
export function changePackages(input: ChangePackagesInput) {
  const {
    S, addSeed, changedEntriesA, changedEntriesB, checkSupportedEntry, containersB, counts, cwd, depTemplates,
    descriptorFor, focusA, getUses, isCompatible, isExternalSoft, isSoftEntry, isWorkspaceEntry, isWsB, lap, lookupB,
    noteUser, peerTemplates, peersOfIdent, rec, userChanges, usesB, withPeers, wsRecordAt,
  } = input;
  // A portal inside the project is workspace-like (buildNodeModulesTree's workspaceLikeLocators): a $wsroot$
  // node under the nearest workspace folder above it holds its dependencies (at hoisting priority 1, as a
  // workspace's), installed in the portal's folder; its link is a leaf (isWorkspaceDependency)
  const isPortal = (ident: string) => sourceKindOf(ident) === `portal` && !isExternalSoft(ident);
  const portalRootOf = (ident: string) => {
    const n = nameOfIdent(ident);
    return `${n}$wsroot$@${ident.slice(n.length + 1)}`;
  };
  const placePortal = (ident: string, entry: LockEntry) => {
    if (Object.keys(entry.dependencies).length === 0)
      return;
    const p = localPathOf(entry.rawResolution ?? ident, cwd)!;
    const root = portalRootOf(ident);
    // tree A's bake recorded the portal's $wsroot$ node like a workspace's (a portal there already)
    const recA = wsRecordAt(p);
    if (recA && recA.ident !== root) {
      stopOrDefer(`${ident}: a portal to a workspace's folder (Yarn keeps the workspace; not modelled)`, `portal-to-workspace`);
      return;
    }
    let parent = p;
    do {
      parent = parent.includes(`/`) ? parent.slice(0, parent.lastIndexOf(`/`)) : ``;
    } while (parent !== `` && !isWsB(parent));
    if (!containersB.has(parent)) {
      const recP = wsRecordAt(parent);
      if (!recP) {
        stopOrDefer(`${ident}: no record for the workspace ${parent || `<root>`} above the portal`, `portal-no-workspace-record`);
        return;
      }
      for (const [c, info] of Object.entries(recP.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
    }
    if (recA)
      for (const [c, info] of Object.entries(recA.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
    containersB.set(p, [parent, [root], 1]);
    goneContainers.delete(p);
    for (const [dn, range] of Object.entries(entry.dependencies)) {
      addSeed(dn);
      const descriptor = descriptorFor(null, dn, range, ident);
      const e = lookupB(descriptor);
      if (!e) {
        stopOrDefer(`${descriptor} (from portal ${ident}) is not in the lockfile at HEAD`, `portal-dep-missing`);
        continue;
      }
      if (!isCompatible(e)) {
        ruleHit(`platform-package-skipped`, e.resolution);
        continue;
      }
      const isWs = isWorkspaceEntry(e);
      const use: Use = mkUse({c: p, u: root, i: e.resolution, p: 1, r: descriptor});
      if (isWs || isSoftEntry(e))
        use.soft = 1;
      getUses(dn).push(isWs ? use : withPeers(use, dn, e));
      const known = isWs || (rec(dn)?.folders ?? []).some(f => devirt(f.loc) === e.resolution) || (rec(dn)?.uses ?? []).some(x => x.i === e.resolution);
      if (!known) {
        checkSupportedEntry(e);
        if (!userChanges.has(e.resolution))
          userChanges.set(e.resolution, {from: null, to: e});
      }
    }
    noteUser(root);
  };
  const goneContainers = new Set<string>();
  // per changed ident: the dependencies it also lists as peers (dropped from depTemplates), as B's lockfile resolves them
  const peerFallbacks = new Map<string, Array<{name: string, ident: string}>>();
  const dropPortal = (ident: string, entry: LockEntry) => {
    const root = portalRootOf(ident);
    const p = localPathOf(entry.rawResolution ?? ident, cwd);
    if (p !== null && Object.keys(entry.dependencies).length > 0)
      goneContainers.add(p);
    for (const dn of Object.keys(entry.dependencies)) {
      addSeed(dn);
      usesB.set(dn, getUses(dn).filter(x => x.u !== root));
    }
  };

  // Packages whose dependencies change (new versions, changed entries): their deps join
  for (const [ident, {from, to}] of userChanges) {
    if (from !== null)
      noteUser(ident);
    if (isPortal(ident)) {
      if (from !== null)
        ruleHit(`portal-drop`, ident);
      if (to !== null)
        ruleHit(`portal-place`, ident);
      if (to !== null)
        checkSupportedEntry(to);
      if (from !== null)
        dropPortal(ident, from);
      if (to !== null)
        placePortal(ident, to);
      // its link holds none of its dependencies
      if (to !== null)
        depTemplates.set(ident, []);
      addSeed(nameOfIdent(ident));
      continue;
    }
    // a package for another platform is not installed: nothing of it to place
    if (to !== null && !isCompatible(to)) {
      ruleHit(`platform-package-skipped`, ident);
      continue;
    }
    if (to !== null) {
      checkSupportedEntry(to);
      const deps: Array<{name: string, descriptor: string, ident: string, pn?: Array<string>}> = [];
      // the hoister's peer names: a known use's (AFM drops some declared peers, singletons among them), else the entry's
      const peers = peersOfIdent(nameOfIdent(ident), ident, to);
      for (const [dn, range] of Object.entries(to.dependencies)) {
        // a name the package lists as a dependency and a peer: Yarn's virtual package takes the peer
        if (peers.includes(dn)) {
          ruleHit(`dependency-is-peer`, ident);
          // what an instance whose parent does not provide the peer takes instead (peer-with-default; replayB.ts)
          const fe = lookupB(descriptorFor(null, dn, range, ident));
          if (fe && isCompatible(fe))
            (peerFallbacks.get(ident) ?? peerFallbacks.set(ident, []).get(ident)!).push({name: dn, ident: fe.resolution});
          continue;
        }
        const descriptor = descriptorFor(null, dn, range, ident);
        const e = lookupB(descriptor);
        if (!e) {
          stopOrDefer(`${descriptor} (from ${ident}) is not in the lockfile at HEAD`, `package-dep-missing`);
          continue;
        }
        // Yarn drops the edge to a package for another platform
        if (!isCompatible(e)) {
          ruleHit(`platform-package-skipped`, e.resolution);
          continue;
        }
        deps.push({name: dn, descriptor, ident: e.resolution, pn: peersOf(e)});
        // a dependency whose entry the lockfile has at A too can be new to tree A: focused, only cleared workspaces
        // used it; whole repo, only focused installs do (the npm copies of singletons, which a global install
        // links as workspaces: loc-emotion, compromise's efrt below @atlaskit/editor-plugin-autocomplete@23.0.0).
        // It joins as a new package, as any dependency the lockfile change brings does
        if (!isWorkspaceEntry(e) && !userChanges.has(e.resolution) && !(rec(dn)?.folders ?? []).some(f => devirt(f.loc) === e.resolution) && !(rec(dn)?.uses ?? []).some(x => x.i === e.resolution)) {
          checkSupportedEntry(e);
          userChanges.set(e.resolution, {from: null, to: e});
          ruleHit(focusA ? `focus-new-to-tree` : `unused-entry-new-to-tree`, e.resolution);
        }
      }
      depTemplates.set(ident, deps);
      for (const d of deps)
        addSeed(d.name);
      // its peers get peer uses from each folder it is in (hoist.ts counts them as peer dependents, and a
      // folder holding it does not take the peer's name)
      if (peers.length > 0) {
        peerTemplates.set(ident, peers);
        for (const p of peers)
          addSeed(p);
      }
    }
    if (from !== null) {
      const r = rec(nameOfIdent(ident));
      for (const dn of r?.deps[ident] ?? [])
        addSeed(dn);
    }
    addSeed(nameOfIdent(ident));
  }
  counts.seedNames = S.size;
  lap(`seedsMs`);

  // npm aliases (`x-v9@npm:x@^9`): the hoister's node for the alias folder (name x-v9, ident x) carries the
  // package's self-dependency as a node of its own (name x), which can never be hoisted out of the alias
  // folder (hoist.ts isSelfReference). That self-reference holds the name x in the alias folder, and Yarn
  // writes it as a folder `<alias folder>/node_modules/x` (with its own nested dependencies) when the alias
  // node's merged references differ from the self node's, which is when more than one virtual instance of x
  // lands in the alias folder (populateNodeModulesTree). Its dependencies are never hoisted into the alias
  // folder (hoist.ts runs no hoistTo below a node with the locator of one above).
  // the lockfile entries whose keys give the names a package is installed under (here and in keyNames below): the
  // changed ones, and the entries of packages new to tree A whose lockfile entry did not change (focus-new-to-tree,
  // unused-entry-new-to-tree): their alias keys are as new to the tree.
  // Without them a package new through an alias (charlie-table's `@tanstack/react-table-v9: root:*`, the entry
  // `@tanstack/react-table-v9@npm:@tanstack/react-table@^9.3.1` unchanged) had its alias folder placed but no host
  // for its dependency templates (userHostsOf), so none of its dependencies were placed
  const keyedEntries = [...changedEntriesB.values(), ...changedEntriesA.values()];
  {
    for (const {to} of userChanges.values()) {
      if (to !== null && !isWorkspaceEntry(to) && !changedEntriesB.has(to.keys.join(`, `))) {
        keyedEntries.push(to);
        if (to.keys.some(k => k.slice(0, k.indexOf(`@`, 1)) !== nameOfIdent(to.resolution)))
          ruleHit(`focus-new-alias`, to.resolution);
      }
    }
  }
  return {goneContainers, keyedEntries, peerFallbacks};
}
