import {npath, ppath}               from '@yarnpkg/fslib';
import {UsageError}                 from 'clipanion';

import type {Configuration}         from './Configuration';
import type {Project}               from './Project';
import {WorkspaceResolver}          from './WorkspaceResolver';
import * as semverUtils             from './semverUtils';
import * as structUtils             from './structUtils';
import type {Descriptor, IdentHash} from './types';
import type {Package}               from './types';

/**
 * The data a compact lockfile leaves out, in the order they are recorded in
 * `__metadata.compactLockfile`. A reader derives each one again: the
 * `workspace:` edges from the workspace manifests, the resolutions from the
 * entry itself. The writer leaves a value out only when that derivation gives
 * it back.
 */
export const CompactOption = {
  /** Workspace entries lose the `workspace:` dependencies their manifest declares. */
  WorkspaceEdges: `workspaceEdges`,
  /** Workspace entries lose a `resolution` equal to the key's `<ident>@workspace:<path>`. */
  WorkspaceResolutions: `workspaceResolutions`,
  /** Other entries lose a `resolution` equal to `<first key ident>@npm:<version>`. */
  NpmResolutions: `npmResolutions`,
} as const;

export type CompactOption = typeof CompactOption[keyof typeof CompactOption];

const COMPACT_OPTIONS: ReadonlyArray<CompactOption> = Object.values(CompactOption);

/** How the lockfile is written, from `enableInstanceGraph` and `compactLockfile`. */
export type LockfileShape =
  | {instanceGraph: false}
  | {instanceGraph: true, compact: ReadonlySet<CompactOption>};

// Bump when the meaning of the instance-graph fields changes (see `lockfileInstanceGraph.ts`)
export const LOCKFILE_INSTANCE_GRAPH_VERSION = `1`;

/**
 * The lockfile settings only apply to the project whose own rc file (or the
 * environment) sets them. A project nested in another project's directory,
 * with its own lockfile, would otherwise inherit them from the parent's rc
 * file and write a lockfile its readers don't expect.
 */
function getOwnSetting<K extends `enableInstanceGraph` | `compactLockfile`>(configuration: Configuration, key: K) {
  const ownRc = configuration.projectCwd !== null
    ? npath.fromPortablePath(ppath.join(configuration.projectCwd, configuration.get(`rcFilename`)))
    : null;

  const sources = configuration.sources.get(key)?.split(`, `) ?? [];
  if (sources.some(source => source === ownRc || source === `<environment>`))
    return configuration.get(key);

  return null;
}

export function getLockfileShape(configuration: Configuration): LockfileShape {
  const instanceGraph = getOwnSetting(configuration, `enableInstanceGraph`) ?? false;
  const compact = new Set(getOwnSetting(configuration, `compactLockfile`) ?? []);

  if (!instanceGraph) {
    if (compact.size > 0)
      throw new UsageError(`The compactLockfile setting requires enableInstanceGraph`);

    return {instanceGraph: false};
  }

  return {instanceGraph: true, compact};
}

export function getCompactOptions(shape: LockfileShape): ReadonlySet<CompactOption> {
  return shape.instanceGraph ? shape.compact : new Set();
}

/** Parses `__metadata.compactLockfile` (absent for a full lockfile). */
export function parseCompactMetadata(value: unknown): Set<CompactOption> {
  if (typeof value === `undefined`)
    return new Set();

  if (typeof value !== `string`)
    throw new Error(`Assertion failed: Expected __metadata.compactLockfile to be a string`);

  const options = new Set<CompactOption>();
  for (const name of value.split(`, `)) {
    const option = COMPACT_OPTIONS.find(option => option === name);
    if (typeof option === `undefined`)
      throw new Error(`Unknown __metadata.compactLockfile option ${name} (expected one of ${COMPACT_OPTIONS.join(`, `)})`);

    options.add(option);
  }

  return options;
}

export function stringifyCompactOptions(options: ReadonlySet<CompactOption>) {
  return COMPACT_OPTIONS.filter(option => options.has(option)).join(`, `);
}

/** The dependencies Yarn rebuilds from a workspace's manifest on every resolution. */
function getManifestDependencies(project: Project, pkg: Package): Map<IdentHash, Descriptor> | null {
  if (!pkg.reference.startsWith(WorkspaceResolver.protocol))
    return null;

  const workspace = project.tryWorkspaceByLocator(pkg);
  if (workspace === null)
    return null;

  return project.configuration.normalizeDependencyMap(new Map([...workspace.manifest.dependencies, ...workspace.manifest.devDependencies]));
}

const isWorkspaceRange = (descriptor: Descriptor) => descriptor.range.startsWith(WorkspaceResolver.protocol);

/**
 * The dependencies an entry carries: with `workspaceEdges`, a workspace entry
 * leaves out the `workspace:` dependencies its manifest declares as they are.
 *
 * @param resolved Whether `pkg` comes from a resolution (rather than only from the lockfile on disk)
 */
export function getPersistedDependencies(project: Project, pkg: Package, compact: ReadonlySet<CompactOption>, {resolved}: {resolved: boolean}): Map<IdentHash, Descriptor> {
  const fromManifest = compact.has(CompactOption.WorkspaceEdges) ? getManifestDependencies(project, pkg) : null;
  if (fromManifest === null)
    return new Map(pkg.dependencies);

  const persisted = new Map<IdentHash, Descriptor>();
  for (const [identHash, descriptor] of pkg.dependencies)
    if (!isWorkspaceRange(descriptor) || fromManifest.get(identHash)?.descriptorHash !== descriptor.descriptorHash)
      persisted.set(identHash, descriptor);

  // Readers add every `workspace:` dependency of the manifest back, so the
  // lockfile can't describe a workspace package that lost one (e.g. to a
  // plugin hook). An unresolved project only knows what the lockfile kept.
  if (resolved) {
    for (const [identHash, descriptor] of fromManifest) {
      if (isWorkspaceRange(descriptor) && !pkg.dependencies.has(identHash)) {
        throw new Error(`Assertion failed: ${structUtils.stringifyLocator(pkg)} lost the dependency ${structUtils.stringifyDescriptor(descriptor)} declared by its manifest`);
      }
    }
  }

  return persisted;
}

/**
 * The `workspace:<path>` descriptor of a workspace entry's key; the others
 * (`workspace:^`, `workspace:*`, `workspace:^1.2.3`, ...) are semver ranges.
 */
function findWorkspacePathDescriptor(keyDescriptors: ReadonlyArray<Descriptor>) {
  return keyDescriptors.find(descriptor => {
    if (!isWorkspaceRange(descriptor))
      return false;

    const range = descriptor.range.slice(WorkspaceResolver.protocol.length);
    return range !== `^` && range !== `~` && semverUtils.validRange(range) === null;
  });
}

/**
 * The resolution a reader derives for an entry without one, or `null` when
 * `compact` doesn't allow leaving it out. `keyDescriptors` are in key order.
 */
export function deriveResolution(keyDescriptors: ReadonlyArray<Descriptor>, version: string | null, compact: ReadonlySet<CompactOption>): string | null {
  if (keyDescriptors.some(isWorkspaceRange)) {
    if (!compact.has(CompactOption.WorkspaceResolutions))
      return null;

    const pathDescriptor = findWorkspacePathDescriptor(keyDescriptors);
    return typeof pathDescriptor !== `undefined`
      ? structUtils.stringifyLocator(structUtils.makeLocator(pathDescriptor, pathDescriptor.range))
      : null;
  }

  if (!compact.has(CompactOption.NpmResolutions) || version === null)
    return null;

  return `${structUtils.stringifyIdent(keyDescriptors[0])}@npm:${version}`;
}
