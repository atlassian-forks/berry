import path                                                                    from 'path';
import {focusRecursiveUtils}                                                   from '@yarnpkg/plugin-workspace-tools';
import {LockEntry, Guard, stopOrDefer}                                                from './common';
import {nameOfIdent, StateWorkspaceRecord, ScriptedWorkspace, StateNameRecord} from '../state';
import {ruleHit}                                                               from '../rules';
import type {readChanges}                                                      from './changedFiles';
import type {readSourceDelta}                                                  from './sourceDelta';
import type {openState}                                                        from './stateFile';
import type {followExtensions}                                                 from './extensions';
import type {checkEntries}                                                     from './entryChecks';
import type {From}                                                             from './context';

export type SeedChangesInput =
  From<typeof readChanges, `focusA`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `indexB` | `manifests`>
  & From<typeof openState, `state`>
  & From<typeof followExtensions, `extend` | `entryByKeyExtB`>
  & From<typeof checkEntries, `descA` | `descB` | `isWorkspaceEntry`>;

// 4. Seeds: changed packages and descriptors, the workspace set at B and the names and paths of its
// workspaces
export function seedChanges(input: SeedChangesInput) {
  const {
    changedEntriesA, changedEntriesB, descA, descB, entryByKeyExtB, extend, focusA, indexB, isWorkspaceEntry, manifests, state,
  } = input;
  // package ident -> new entry (version bumps and new packages), and old idents that go
  const userChanges = new Map<string, {from: LockEntry | null, to: LockEntry | null}>();
  for (const e of changedEntriesA.values())
    if (!isWorkspaceEntry(e))
      userChanges.set(e.resolution, {from: e, to: null});
  for (const e of changedEntriesB.values()) {
    if (isWorkspaceEntry(e))
      continue;
    const prev = userChanges.get(e.resolution);
    if (prev) {
      if (JSON.stringify(prev.from!.dependencies) === JSON.stringify(e.dependencies))
        userChanges.delete(e.resolution);
      else
        prev.to = e;
    } else {
      userChanges.set(e.resolution, {from: null, to: e});
    }
  }

  // descriptor retargets (a descriptor now resolving to another package)
  const retarget = new Map<string, string | null>();
  for (const [k, e] of descA) {
    if (isWorkspaceEntry(e))
      continue;
    const n = descB.get(k) ?? null;
    if (!n || n.resolution !== e.resolution)
      retarget.set(k, n ? n.resolution : null);
  }
  for (const [k, n] of descB)
    if (!descA.has(k) && !isWorkspaceEntry(n))
      retarget.set(k, n.resolution);

  // Workspace set (C1): each workspace has a `name@workspace:path` lockfile entry, so the changed
  // entries say which were added, removed, moved or renamed; others keep their state record
  const wsPathOf = (resolution: string) => {
    const p = resolution.slice(resolution.indexOf(`@workspace:`) + `@workspace:`.length);
    return p === `.` ? `` : p;
  };
  const wsEntriesA = new Map<string, {name: string, entry: LockEntry}>();
  const wsEntriesB = new Map<string, {name: string, entry: LockEntry}>();
  for (const e of changedEntriesA.values())
    if (e.resolution.includes(`@workspace:`))
      wsEntriesA.set(wsPathOf(e.resolution), {name: nameOfIdent(e.resolution), entry: e});
  for (const e of changedEntriesB.values())
    if (e.resolution.includes(`@workspace:`))
      wsEntriesB.set(wsPathOf(e.resolution), {name: nameOfIdent(e.resolution), entry: e});
  const wsRecordAt = (p: string) => state.get<StateWorkspaceRecord>(`\u0000ws:${p}`);
  const wsAtA = new Map<string, {name: string}>();
  const wsAtB = new Map<string, {name: string}>();
  for (const [f] of manifests) {
    const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
    const recA = wsRecordAt(p);
    if (recA)
      wsAtA.set(p, {name: recA.name});
    const eB = wsEntriesB.get(p);
    if (eB)
      wsAtB.set(p, {name: eB.name});
    else if (recA && !wsEntriesA.has(p))
      wsAtB.set(p, {name: recA.name});
    else if (recA && wsEntriesA.has(p) && indexB.entryByKey(`${recA.name}@workspace:${p || `.`}`))
      wsAtB.set(p, {name: recA.name});
  }
  for (const [p, {name}] of wsEntriesB)
    if (!wsAtB.has(p))
      wsAtB.set(p, {name});
  for (const [p, {name}] of wsEntriesA)
    if (!wsAtA.has(p) && wsRecordAt(p))
      wsAtA.set(p, {name});
  // focused: a workspace of A without a record (no folder of it in tree A, a cleared one) stays without one at B
  if (focusA) {
    for (const p of [...wsAtB.keys()])
      if (!wsAtA.has(p) && focusA.classes[p] !== undefined)
        wsAtB.delete(p);
  }
  const wsRemoved: Array<{path: string, name: string}> = [];
  const addedScripted: Array<ScriptedWorkspace> = [];
  const wsAdded: Array<{path: string, name: string}> = [];
  for (const [p, {name}] of wsAtA)
    if (wsAtB.get(p)?.name !== name)
      wsRemoved.push({path: p, name});
  for (const [p, {name}] of wsAtB)
    if (wsAtA.get(p)?.name !== name)
      wsAdded.push({path: p, name});
  // focused: an added workspace gets its class at B (below), from the products' workspace patterns and the root's
  // closure, as focus-recursive places it
  // name -> path at B for `workspace:` ranges and singleton resolutions
  const wsPathB = (name: string): string | null => {
    for (const w of wsAdded)
      if (w.name === name)
        return w.path;
    if (wsRemoved.some(w => w.name === name))
      return null;
    const r = state.get<StateNameRecord>(name);
    if (r?.workspace !== undefined && r?.workspace !== null)
      return r.workspace;
    // focused: a workspace tree A holds nothing of (cleared, nothing links to it) has no name record; its entry at
    // B gives its path, when it is a workspace of A that B keeps
    if (focusA) {
      const p = indexB.workspacePath(name);
      if (p !== null && focusA.classes[p] !== undefined && !wsRemoved.some(w => w.path === p))
        return p;
    }
    return r?.workspace ?? null;
  };
  // Project.tryWorkspaceByDescriptor: `workspace:` with a path (not ^, ~, * or a semver range) names the
  // workspace at that path from the project root, whatever the dependency is called (an alias of a workspace:
  // `foo-legacy: workspace:path/to/foo` links node_modules/foo-legacy to foo's folder); anything else names the
  // workspace by the dependency's own name
  const wsNameAtB = (p: string): string | null => {
    const changed = wsAtB.get(p);
    if (changed)
      return changed.name;
    const added = wsAdded.find(w => w.path === p);
    if (added)
      return added.name;
    if (wsRemoved.some(w => w.path === p))
      return null;
    return wsRecordAt(p)?.name ?? null;
  };
  const lookupB = (descriptor: string): LockEntry | null => {
    const at = descriptor.indexOf(`@`, 1);
    if (descriptor.startsWith(`workspace:`, at + 1)) {
      const n = descriptor.slice(0, at);
      const spec = descriptor.slice(at + 1 + `workspace:`.length);
      const byPath = spec !== `^` && spec !== `~` && spec !== `*` && !require(`@yarnpkg/core`).semverUtils.validRange(spec);
      let wsName = n;
      let p: string | null;
      if (byPath) {
        if (path.posix.isAbsolute(spec)) {
          stopOrDefer(`${descriptor}: an absolute workspace path`, `absolute-workspace-path`);
          return null;
        }
        const norm = path.posix.normalize(spec).replace(/\/+$/, ``);
        if (norm === `..` || norm.startsWith(`../`)) {
          stopOrDefer(`${descriptor}: a workspace path outside the project`, `workspace-path-outside-project`);
          return null;
        }
        p = norm === `.` ? `` : norm;
        const named = wsNameAtB(p);
        if (named === null)
          return null;
        wsName = named;
        if (wsName !== n)
          ruleHit(`workspace-path-alias`, n);
      } else {
        p = wsPathB(n);
        if (p === null)
          return null;
      }
      const resolution = `${wsName}@workspace:${p || `.`}`;
      // the lockfile lists the descriptor under the workspace's own entry: it must agree
      const listed = indexB.resolutionByKey(descriptor);
      if (listed !== null && listed !== resolution)
        stopOrDefer(`${descriptor} resolves to ${listed} in the lockfile at HEAD, not ${resolution}`, `seed-resolution-mismatch`);
      return {keys: [descriptor], resolution, dependencies: {}, peerDependencies: {}, peerMeta: [], other: []} as LockEntry;
    }
    const changed = descB.get(descriptor);
    return changed !== undefined ? extend(changed) : entryByKeyExtB(descriptor);
  };
  const singletonsB = new Set<string>(state.get<Array<string>>(`\u0000singletons`) ?? []);
  for (const w of wsRemoved)
    singletonsB.delete(w.name);
  for (const w of wsAdded) {
    const m = manifests.get(w.path === `` ? `package.json` : `${w.path}/package.json`)?.b;
    if (m && focusRecursiveUtils.isSingletonManifest(m))
      singletonsB.add(w.name);
  }
  if (!state.get<Array<string>>(`\u0000singletons`) && (wsAdded.length > 0 || wsRemoved.length > 0))
    throw new Guard(`state file has no singleton record`, `no-singleton-record`);
  // focused: the singletons' resolutions at B, A's plus one per added singleton (below, with the product's manifest)
  const focusSingletonsB: Record<string, string | null> = {...focusA?.singletons};
  for (const w of wsRemoved)
    delete focusSingletonsB[w.name];
  return {
    userChanges, retarget, wsPathOf, wsRecordAt, wsAtA, wsAtB, wsRemoved, addedScripted, wsAdded, wsPathB, lookupB,
    singletonsB, focusSingletonsB,
  };
}
