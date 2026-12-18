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
 * The data a compact lockfile leaves out, in `__metadata.compactLockfile`
 * order. A value is only left out when readers derive it back.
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

export type LockfileShape =
  | {instanceGraph: false}
  | {instanceGraph: true, compact: ReadonlySet<CompactOption>};

// Bump when the meaning of the instance-graph fields changes
export const LOCKFILE_INSTANCE_GRAPH_VERSION = `1`;

// Only the project's own rc file (or the environment) applies, so that
// nested projects don't inherit their parent's lockfile shape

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

/**
 * Gives `metadata` (from a lockfile merged out of `variants`, the sides of a git conflict) the
 * shape to read the merge with: every option any variant used, so the entries each variant left
 * compact still read. Entries that aren't compact carry what the options leave out, so they read
 * under any shape.
 */
export function mergeShapeMetadata<T extends {instanceGraph?: unknown, compactLockfile?: unknown}>(metadata: T, variants: ReadonlyArray<{instanceGraph?: unknown, compactLockfile?: unknown}>): T {
  const compact = new Set<CompactOption>();
  for (const variant of variants)
    for (const option of parseCompactMetadata(variant.compactLockfile))
      compact.add(option);

  const merged = {...metadata};
  delete merged.instanceGraph;
  delete merged.compactLockfile;

  if (variants.some(variant => variant.instanceGraph === LOCKFILE_INSTANCE_GRAPH_VERSION))
    merged.instanceGraph = LOCKFILE_INSTANCE_GRAPH_VERSION;
  if (compact.size > 0)
    merged.compactLockfile = stringifyCompactOptions(compact);

  return merged;
}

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
 * @param resolved Whether `pkg` comes from a resolution, not only from the lockfile on disk
 */
export function getPersistedDependencies(project: Project, pkg: Package, compact: ReadonlySet<CompactOption>, {resolved}: {resolved: boolean}): Map<IdentHash, Descriptor> {
  const fromManifest = compact.has(CompactOption.WorkspaceEdges) ? getManifestDependencies(project, pkg) : null;
  if (fromManifest === null)
    return new Map(pkg.dependencies);

  const persisted = new Map<IdentHash, Descriptor>();
  for (const [identHash, descriptor] of pkg.dependencies)
    if (!isWorkspaceRange(descriptor) || fromManifest.get(identHash)?.descriptorHash !== descriptor.descriptorHash)
      persisted.set(identHash, descriptor);

  // Readers add every manifest `workspace:` dependency back, so none may be missing
  if (resolved) {
    for (const [identHash, descriptor] of fromManifest) {
      if (isWorkspaceRange(descriptor) && !pkg.dependencies.has(identHash)) {
        throw new Error(`Assertion failed: ${structUtils.stringifyLocator(pkg)} lost the dependency ${structUtils.stringifyDescriptor(descriptor)} declared by its manifest`);
      }
    }
  }

  return persisted;
}

// The `workspace:<path>` key, as opposed to `workspace:^`, `workspace:*`, `workspace:^1.2.3`, ...
function findWorkspacePathDescriptor(keyDescriptors: ReadonlyArray<Descriptor>) {
  return keyDescriptors.find(descriptor => {
    if (!isWorkspaceRange(descriptor))
      return false;

    const range = descriptor.range.slice(WorkspaceResolver.protocol.length);
    return range !== `^` && range !== `~` && semverUtils.validRange(range) === null;
  });
}

/** The resolution readers derive for an entry without one, or `null` if `compact` doesn't allow it. */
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
