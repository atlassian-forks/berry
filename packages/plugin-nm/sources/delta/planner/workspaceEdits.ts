import {StateWorkspaceRecord}             from '../state';
import {Guard, mkUse, Use, workspaceDeps, deferToReplay, stopOrDefer} from './common';
import {devirt}                           from './lockfile';
import {ruleHit, rulesEnabled}            from '../rules';
import type {readSourceDelta}             from './sourceDelta';
import type {openState}                   from './stateFile';
import type {checkEntries}                from './entryChecks';
import type {seedChanges}                 from './seeds';
import type {readManifestChanges}         from './manifestChanges';
import type {workingUses}                 from './uses';
import type {peerDecisions}               from './peerDecisions';
import type {From}                        from './context';

export type EditWorkspacesInput =
  From<typeof readSourceDelta, `focusAddedClass` | `manifests`>
  & From<typeof openState, `state`>
  & From<typeof checkEntries, `checkSupportedEntry` | `isSoftEntry` | `isWorkspaceEntry`>
  & From<typeof seedChanges, `addedScripted` | `lookupB` | `userChanges` | `wsAdded` | `wsRecordAt` | `wsRemoved`>
  & From<typeof readManifestChanges, `descriptorFor` | `otherCopiesOfName` | `selfRefGained` | `selfRefLost` | `wsChanges`>
  & From<typeof workingUses, `addSeed` | `containersB` | `getUses` | `noteUser` | `rec` | `replaceUses`>
  & From<typeof peerDecisions, `peerSpecFor` | `peersOfIdent` | `providerChanged` | `withPeers`>;

// Workspace manifest edits, and workspaces removed, added and moved
export function editWorkspaces(input: EditWorkspacesInput) {
  const {
    addSeed, addedScripted, checkSupportedEntry, containersB, descriptorFor, focusAddedClass, getUses, isSoftEntry,
    isWorkspaceEntry, lookupB, manifests, noteUser, otherCopiesOfName, peerSpecFor, peersOfIdent, providerChanged, rec,
    replaceUses, selfRefGained, selfRefLost, state, userChanges, withPeers, wsAdded, wsChanges, wsRecordAt, wsRemoved,
  } = input;
  // focused: a workspace that stops being cleared links to itself again, as an added workspace does (its own name
  // used from its folder, placed like any use: Yarn hoists it to the root unless something holds the name)
  for (const [wsPath, name] of selfRefGained) {
    const ws = state.get<StateWorkspaceRecord>(`\u0000ws:${wsPath}`);
    if (!ws) {
      stopOrDefer(`workspace ${wsPath} is not in the state file`, `ws-record-missing-self-ref`);
      continue;
    }
    if (otherCopiesOfName(name, `${name}@workspace:${wsPath || `.`}`)) {
      stopOrDefer(`focus: ${wsPath} links to itself at B, and tree A holds other packages named ${name}`, `focus-self-link-name-taken`);
      continue;
    }
    for (const [c, info] of Object.entries(ws.containers))
      if (!containersB.has(c))
        containersB.set(c, info);
    const self = `${name}@workspace:${wsPath || `.`}`;
    addSeed(name);
    const uses = getUses(name);
    if (!uses.some(x => !x.peer && x.c === wsPath && x.u === ws.ident && x.i === self))
      uses.push(mkUse({c: wsPath, u: ws.ident, i: self, p: 1, soft: 1}));
    noteUser(ws.ident);
  }

  // focused: a workspace that becomes cleared stops linking to itself (its own name used from its folder)
  for (const [wsPath, name] of selfRefLost) {
    const ws = state.get<StateWorkspaceRecord>(`\u0000ws:${wsPath}`);
    if (!ws)
      throw new Guard(`workspace ${wsPath} is not in the state file`, `ws-record-missing-cleared`);
    for (const [c, info] of Object.entries(ws.containers))
      if (!containersB.has(c))
        containersB.set(c, info);
    const self = `${name}@workspace:${wsPath || `.`}`;
    addSeed(name);
    const uses = getUses(name);
    const kept = uses.filter(x => !(!x.peer && x.c === wsPath && x.u === ws.ident && x.i === self));
    if (kept.length === uses.length)
      throw new Guard(`focus: ${wsPath} becomes cleared at B, and tree A has no link of it to itself`, `focus-cleared-no-self-link`);
    replaceUses(name, uses, kept, kept.length);
    noteUser(ws.ident);
    providerChanged(wsPath, ws.ident, name);
  }

  // Workspace manifest edits
  for (const [wsPath, changes] of wsChanges) {
    const ws = state.get<StateWorkspaceRecord>(`\u0000ws:${wsPath}`);
    if (!ws) {
      stopOrDefer(`workspace ${wsPath} is not in the state file`, `ws-record-missing-edit`);
      continue;
    }
    for (const [c, info] of Object.entries(ws.containers))
      if (!containersB.has(c))
        containersB.set(c, info);
    for (const [name, {to}] of changes) {
      addSeed(name);
      const uses = getUses(name);
      const kept = uses.filter(x => !(x.c === wsPath && x.u === ws.ident && !x.peer));
      const keptBase = kept.length;
      let removed = uses.length - kept.length;
      if (to !== null) {
        const descriptor = descriptorFor(wsPath, name, to, ws.ident);
        const entry = lookupB(descriptor);
        if (!entry) {
          stopOrDefer(`${descriptor} is not in the lockfile at HEAD`, `workspace-dep-missing`);
          continue;
        }
        const isWs = isWorkspaceEntry(entry);
        const known = isWs || (rec(name)?.folders ?? []).some(f => devirt(f.loc) === entry.resolution) || (rec(name)?.uses ?? []).some(x => x.i === entry.resolution);
        if (!known)
          checkSupportedEntry(entry);
        const use: Use = mkUse({c: wsPath, u: ws.ident, i: entry.resolution, p: 1, r: descriptor});
        if (isWs || isSoftEntry(entry))
          use.soft = 1;
        if (to.startsWith(`root:`))
          use.root = 1;
        kept.push(isWs ? use : withPeers(use, name, entry));
        noteUser(ws.ident);
        if (!known && !userChanges.has(entry.resolution))
          userChanges.set(entry.resolution, {from: null, to: entry});
        removed--;
      }
      replaceUses(name, uses, kept, keptBase);
      noteUser(ws.ident);
      providerChanged(wsPath, ws.ident, name);
    }
  }

  // Workspaces removed (or moved away, or renamed): their uses go; the folders they held are
  // removed by placement like any other
  const manifestAt = (p: string, side: `a` | `b`) => manifests.get(p === `` ? `package.json` : `${p}/package.json`)?.[side] ?? null;
  const mergedDeps = workspaceDeps;
  for (const w of wsRemoved) {
    ruleHit(`ws-removed`, w.path || `<root>`);
    const recW = wsRecordAt(w.path)!;
    const ma = manifestAt(w.path, `a`);
    if (ma === null) {
      const why = `${w.path}: removed workspace without its manifest at A`;
      if (!deferToReplay(why, {subcase: `removed-workspace-without-manifest`}))
        throw new Guard(why, `removed-workspace-without-manifest`);
    }
    // its links go with their .bin entries (the .bin plan drops links into removed folders); nothing to run
    for (const name of new Set([...(ma === null ? [] : mergedDeps(ma).keys()), w.name])) {
      addSeed(name);
      const from = getUses(name);
      const to = from.filter(x => x.u !== recW.ident);
      replaceUses(name, from, to, to.length);
    }
    for (const [c, info] of Object.entries(recW.containers))
      if (!containersB.has(c))
        containersB.set(c, info);
  }
  // Workspaces added (or moved here, or renamed): a container under the nearest workspace folder
  // above, a use per dependency and one of its own name (Yarn links each workspace into the root)
  const addedPaths = new Set(wsAdded.map(w => w.path));
  // an added workspace's dependencies (name, ident), for Yarn's walk at B
  const addedWsDeps = new Map<string, Array<{name: string, ident: string}>>();
  const removedPaths = new Set(wsRemoved.map(w => w.path));
  const isWsB = (p: string) => p === `` || addedPaths.has(p) || (!removedPaths.has(p) && !!wsRecordAt(p));
  for (const w of wsAdded) {
    ruleHit(`ws-added`, w.path || `<root>`);
    const mb = manifestAt(w.path, `b`);
    if (mb === null) {
      stopOrDefer(`${w.path}: added workspace without its manifest at B`, `added-workspace-without-manifest`);
      continue;
    }
    // its bins come with its links (the .bin plan reads the manifest); Yarn builds a new workspace, so its
    // install scripts run too, alongside the others
    {
      const scripts = [`preinstall`, `install`, `postinstall`].filter(k => typeof mb.scripts?.[k] === `string`);
      if (scripts.length > 0)
        addedScripted.push({name: w.name, cwd: w.path, ident: `${w.name}@workspace:${w.path || `.`}`, scripts, reach: []});
    }
    // a workspace's own dependenciesMeta `built` and `unplugged` do nothing here (see above); `optional` does
    const optionalMeta = Object.values<any>(mb.dependenciesMeta ?? {}).some(m => Object.keys(m ?? {}).some(k => k !== `built` && k !== `unplugged`));
    // focused: a cleared workspace's only installConfig is focus-recursive's selfReferences: false
    const addedCleared = focusAddedClass.get(w.path) === `cleared`;
    const installConfig = addedCleared && mb.installConfig && Object.keys(mb.installConfig).join() === `selfReferences` ? null : mb.installConfig;
    if (installConfig || optionalMeta || mb.os || mb.cpu || mb.libc) {
      stopOrDefer(`${w.path}: added workspace has installConfig, dependenciesMeta optional or conditions`, `added-workspace-config`);
      continue;
    }
    let parent = w.path;
    do {
      parent = parent.includes(`/`) ? parent.slice(0, parent.lastIndexOf(`/`)) : ``;
    } while (parent !== `` && !isWsB(parent));
    if (!containersB.has(parent)) {
      const recP = wsRecordAt(parent);
      if (!recP) {
        stopOrDefer(`${w.path}: no record for its parent workspace ${parent || `<root>`}`, `no-parent-workspace-record`);
        continue;
      }
      for (const [c, info] of Object.entries(recP.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
    }
    const ident = `${w.name}$wsroot$@workspace:${w.path || `.`}`;
    containersB.set(w.path, [parent, [ident], 1]);
    // populateNodeModulesTree links no workspace without a name (anonymous): no use of its own name; nor one
    // focus-recursive cleared (selfReferences: false)
    if (addedCleared) {
      ruleHit(`focus-ws-added-cleared`, w.path);
    } else if (typeof mb.name === `string`) {
      const self = `${w.name}@workspace:${w.path || `.`}`;
      addSeed(w.name);
      getUses(w.name).push(mkUse({c: w.path, u: ident, i: self, p: 1, soft: 1}));
    } else {
      ruleHit(`ws-anonymous`, w.path);
    }
    // Yarn resolves a dependency's peer from the workspace's own dependency of that name (Project.ts
    // resolvePeerDependencies), wherever it comes in the manifest: peer decisions (listsDep reads the workspace's
    // regular uses) wait until every dependency's use is in. Decided per dependency, a peer listed later came out
    // as not listed (`n|-1|-`), with nothing holding the target below it (1119-12+c474: the new
    // confluence-frontend-server's connected-react-router rose to the root past its peer history 4.7.2 at confluence)
    const peerLater: Array<[Use, string, string | null]> = [];
    for (const [name, range] of mergedDeps(mb)) {
      addSeed(name);
      const descriptor = descriptorFor(w.path, name, range, ident);
      const entry = lookupB(descriptor);
      if (!entry) {
        stopOrDefer(`${descriptor} (from added workspace ${w.path}) is not in the lockfile at HEAD`, `added-workspace-dep-missing`);
        continue;
      }
      const isWs = isWorkspaceEntry(entry);
      const use: Use = mkUse({c: w.path, u: ident, i: entry.resolution, p: 1, r: descriptor});
      if (isWs || isSoftEntry(entry))
        use.soft = 1;
      if (range.startsWith(`root:`))
        use.root = 1;
      if (!isWs) {
        // the peer names now (before the use itself is in: peersOfIdent reads the first use of the ident)
        const pn = peersOfIdent(name, use.i, entry);
        if (pn.length > 0) {
          use.pn = pn;
          // (rules.ts register only) the decision as it came out per dependency, to count where waiting moved it
          peerLater.push([use, name, rulesEnabled() ? JSON.stringify(peerSpecFor(use.c, use.u, pn)) : null]);
        } else {
          use.pn = undefined;
          use.pr = undefined;
        }
      }
      getUses(name).push(use);
      let wd = addedWsDeps.get(w.path);
      if (!wd) {
        wd = [];
        addedWsDeps.set(w.path, wd);
      }
      wd.push({name, ident: entry.resolution});
      const known = isWs || (rec(name)?.folders ?? []).some(f => devirt(f.loc) === entry.resolution) || (rec(name)?.uses ?? []).some(x => x.i === entry.resolution);
      if (!known) {
        checkSupportedEntry(entry);
        if (!userChanges.has(entry.resolution))
          userChanges.set(entry.resolution, {from: null, to: entry});
      }
    }
    for (const [use, name, early] of peerLater) {
      use.pr = peerSpecFor(use.c, use.u, use.pn!, name);
      if (early !== null && early !== JSON.stringify(use.pr))
        ruleHit(`ws-added-peer-order`, name);
    }
    noteUser(ident);
  }
  // A workspace that moved keeps its name: every use of it (other workspaces, singleton users)
  // now resolves to the new folder
  for (const w of wsAdded) {
    const old = wsRemoved.find(x => x.name === w.name);
    if (!old)
      continue;
    ruleHit(`ws-moved-keeps-name`, w.name);
    const from = `${w.name}@workspace:${old.path || `.`}`;
    const to = `${w.name}@workspace:${w.path || `.`}`;
    for (const x of getUses(w.name))
      if (x.i === from) {
        x.i = to;
        noteUser(x.u);
      }
  }
  return {manifestAt, addedWsDeps, isWsB};
}
