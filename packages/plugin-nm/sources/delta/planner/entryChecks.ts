import {npath}                             from '@yarnpkg/fslib';
import {LockEntry, Guard}                  from './common';
import {layoutSettingsOf}                  from '../state';
import {sourceKindOf, unsupportedSourceOf} from '../apply';
import {absPathOf}                         from './ranges';
import {peersOf}                           from './lockfile';
import type {readChanges}                  from './changedFiles';
import type {readSourceDelta}              from './sourceDelta';
import type {Base, From}                   from './context';

export type CheckEntriesInput =
  Base<`cwd` | `plugins` | `result` | `timings`>
  & From<typeof readChanges, `stateHeader`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `localRelink` | `localRewrite`>;

// Descriptor changes, local packages written again, supported architectures and soft links of the changed
// entries
export async function checkEntries(input: CheckEntriesInput) {
  const {
    changedEntriesA, changedEntriesB, cwd, localRelink, localRewrite, plugins, result, stateHeader, timings,
  } = input;
  // Descriptor -> resolution changes from the changed lockfile entries
  const descA = new Map<string, LockEntry>();
  const descB = new Map<string, LockEntry>();
  for (const e of changedEntriesA.values())
    for (const k of e.keys)
      descA.set(k, e);
  for (const e of changedEntriesB.values())
    for (const k of e.keys)
      descB.set(k, e);

  // Local packages Yarn resolves again to other files or bins (above): every folder holding one is written again
  // (none of them is a copy to hardlink from). A lockfile entry that keeps its locator with another checksum is
  // not: Yarn's linker compares locators only, so it leaves those folders as they are
  const contentChanged = new Set<string>();
  for (const ident of [...localRewrite.keys(), ...localRelink.keys()])
    contentChanged.add(ident);

  const isWorkspaceEntry = (e: LockEntry) => e.resolution.includes(`@workspace:`);
  // B's supported architectures as Yarn computes them (every rc file, `current` for this machine); this
  // machine alone when no configuration can be loaded here
  let architectures = require(`@yarnpkg/core`).nodeUtils.getArchitectureSet();
  if (plugins) {
    const tc = Date.now();
    const {Configuration} = require(`@yarnpkg/core`);
    const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
    architectures = configuration.getSupportedArchitectures();
    // tree A holds what the bake's settings and machine installed: other ones (a `YARN_*` variable, a home
    // rc file, another os, cpu or libc) can move or drop folders no file in git shows
    const here = JSON.stringify(layoutSettingsOf(configuration));
    const baked = stateHeader.layoutSettings === undefined ? null : JSON.stringify(stateHeader.layoutSettings);
    if (baked !== here)
      throw new Guard(`layout settings differ from the bake's (${baked ?? `not recorded`} at A, ${here} here)`, `layout-settings-differ-bake-here`);
    timings.architecturesMs = Date.now() - tc;
  } else {
    throw new Guard(`no plugins to load the configuration with: cannot compare the layout settings with the bake's`, `no-plugins-load-configuration-cannot`);
  }
  const conditionsOf = (e: LockEntry) => e.other.find(o => o.startsWith(`conditions:`))?.slice(`conditions:`.length).trim() ?? null;
  const isCompatible = (e: LockEntry) => {
    const conditions = conditionsOf(e);
    return conditions === null || require(`@yarnpkg/core`).structUtils.isPackageCompatible({conditions} as any, architectures);
  };
  const checkSupportedEntry = (e: LockEntry) => {
    // `dependenciesMeta` (optional dependencies) does not change where anything goes; a package with
    // os/cpu/libc conditions this machine meets is an ordinary one, one it does not meet is never installed
    // (its users' edges to it are dropped where their dependencies are read)
    if (!isCompatible(e))
      throw new Guard(`new or changed package ${e.resolution} is for another platform (${conditionsOf(e)}) but is used where it cannot be dropped`, `new-changed-package-another-platform`);
    // every source Yarn's fetchers know: the writer fetches it the way Yarn does (archive or symlink)
    const raw = e.rawResolution ?? e.resolution;
    const kind = sourceKindOf(raw);
    if (kind === null)
      throw new Guard(`new or changed package ${raw} comes from an unsupported source (${unsupportedSourceOf(raw)})`, `new-changed-package-comes-unsupported`);
    if (kind === `link` || kind === `portal`) {
      if (absPathOf(raw, cwd) === null)
        throw new Guard(`new or changed package ${raw} is linked from a package that is not a workspace (not modelled)`, `new-changed-package-linked-package`);
      const hasDeps = Object.keys(e.dependencies).length > 0 || peersOf(e).length > 0;
      // buildNodeModulesTree: a soft link out of the project is an external one, placed at the highest hoisting
      // priority (see externalSoft); its own dependencies would be installed inside its folder
      if (isExternalSoft(raw) && hasDeps)
        throw new Guard(`new or changed package ${raw} links outside the project and has dependencies, which Yarn installs inside it (not modelled)`, `new-changed-package-links-outside`);
      // a portal inside the project is workspace-like (placePortal); Yarn reads no peers for its $wsroot$ node
      if (kind === `portal` && peersOf(e).length > 0)
        throw new Guard(`new or changed package ${raw} is a portal with peer dependencies (not modelled)`, `new-changed-package-portal-peer`);
    }
  };
  // a soft link (link:, portal:) whose folder is outside the project: buildNodeModulesTree's external soft link
  const externalMemo = new Map<string, boolean>();
  const isExternalSoft = (resolution: string) => {
    let v = externalMemo.get(resolution);
    if (v === undefined) {
      const kind = sourceKindOf(resolution);
      const target = kind === `link` || kind === `portal` ? absPathOf(resolution, cwd) : null;
      v = target !== null && target !== cwd && !target.startsWith(`${cwd}/`);
      externalMemo.set(resolution, v);
    }
    return v;
  };
  const isSoftEntry = (e: LockEntry) => {
    const kind = sourceKindOf(e.rawResolution ?? e.resolution);
    return kind === `link` || kind === `portal`;
  };

  for (const [k, e] of descA) {
    const n = descB.get(k);
    const from = isWorkspaceEntry(e) ? null : e.resolution;
    const to = n ? (isWorkspaceEntry(n) ? null : n.resolution) : null;
    if (from !== to || (n && JSON.stringify(n.dependencies) !== JSON.stringify(e.dependencies)))
      result.source.lockfile.push({key: k, from: n === undefined ? e.resolution : from, to: n === undefined ? null : to});
  }
  for (const [k, n] of descB)
    if (!descA.has(k) && !isWorkspaceEntry(n))
      result.source.lockfile.push({key: k, from: null, to: n.resolution});
  return {
    descA, descB, contentChanged, isWorkspaceEntry, isCompatible, checkSupportedEntry, isExternalSoft, isSoftEntry,
  };
}
