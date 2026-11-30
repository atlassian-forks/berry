import type {Project}                          from './Project';
import * as miscUtils                          from './miscUtils';
import * as structUtils                        from './structUtils';
import type {Descriptor, LocatorHash, Package} from './types';

/**
 * Edge overrides of one instance, keyed by dependency name, on top of a
 * baseline (see `LockfileInstanceGraphFields`). Values:
 *
 * - `virtual:<name>`: the virtual instance `<name>` of the baseline target
 *   (devirtualized);
 * - `""`: the baseline edge doesn't exist on this instance;
 * - anything else: the full locator of the target (peer bindings, edges added
 *   by package extensions, ...).
 */
export type EdgeOverrides = {[name: string]: string};

/**
 * Per-entry additions that let a reader rebuild Yarn's resolved instance graph
 * (every package as resolved in each peer context, with its dependency edges)
 * from the lockfile alone, without re-running peer resolution. Yarn itself
 * ignores them: it derives the virtual instances again on every resolution.
 *
 * A virtual instance's name is the first 12 characters of its Yarn entropy, so
 * the instance keys a reader builds are not Yarn's in-memory locators.
 *
 * Only the part of the graph that AFM's AP projection uses is written (see
 * `makeApProjection`): the projection gives the same graph as Yarn's.
 *
 * Reading order:
 *
 * 1. Look up each `<name>@<range>` of an entry's `dependencies` among the
 *    entry keys, then among the `originalDescriptors` of all entries. This
 *    gives the baseline edges of the entry's own instance.
 * 2. Apply `dependencyOverrides`: these are the edges of the entry's own instance.
 * 3. Each `virtuals[<name>]` is the instance `<ident>@virtual:<name>#<reference>`;
 *    its edges are the entry's own edges (step 2) with these overrides applied.
 */
export type LockfileInstanceGraphFields = {
  /**
   * Dependency descriptors that aren't lockfile keys (rewritten by
   * `resolutions`, `reduceDependency` hooks, ...) but that resolve to this
   * entry for most of their dependents. Not locked: Yarn never reads them.
   */
  originalDescriptors?: Array<string>;
  /** Overrides for the entry's own (non-virtual) instance. */
  dependencyOverrides?: EdgeOverrides;
  /** One record per virtual instance of the entry, keyed by its name. */
  virtuals?: {[name: string]: EdgeOverrides};
};

type Edges = Map<string, Package>;

const VIRTUAL_REFERENCE = /^virtual:([^#]*)#/;

// Yarn's virtual entropy is a 128-hex locator hash, about 30% of the instance
// graph's bytes and nearly incompressible. Readers only need each virtual to be
// told apart from the others, so the lockfile keeps a fixed-length prefix: a
// prefix that doesn't depend on the other entropies keeps diffs local.
export const VIRTUAL_NAME_LENGTH = 12;

type Abbreviate = (entropy: string) => string;

function makeAbbreviate(length: number): Abbreviate {
  const fullByShort = new Map<string, string>();

  return entropy => {
    const short = entropy.slice(0, length);

    const full = fullByShort.get(short);
    if (typeof full === `undefined`)
      fullByShort.set(short, entropy);
    else if (full !== entropy)
      throw new Error(`Assertion failed: The virtual entropies ${full} and ${entropy} share their first ${length} characters`);

    return short;
  };
}

function stringifyTarget(target: Package, abbreviate: Abbreviate) {
  const virtual = target.reference.match(VIRTUAL_REFERENCE);
  if (virtual === null)
    return structUtils.stringifyLocator(target);

  const reference = `virtual:${abbreviate(virtual[1])}#${target.reference.slice(virtual[0].length)}`;
  return structUtils.stringifyLocator(structUtils.makeLocator(target, reference));
}

function contentHashOf(pkg: Package) {
  return structUtils.isVirtualLocator(pkg)
    ? structUtils.devirtualizeLocator(pkg).locatorHash
    : pkg.locatorHash;
}

function resolveEdges(project: Project, pkg: Package): Edges {
  const edges: Edges = new Map();

  for (const descriptor of pkg.dependencies.values()) {
    const resolution = project.storedResolutions.get(descriptor.descriptorHash);
    if (typeof resolution === `undefined`)
      continue;

    const target = project.storedPackages.get(resolution);
    if (typeof target === `undefined`)
      continue;

    edges.set(structUtils.stringifyIdent(descriptor), target);
  }

  return edges;
}

/**
 * @param isSameNode Whether a reader may keep the baseline target where the actual one differs
 */
function diffEdges(actual: Edges, baseline: Edges, abbreviate: Abbreviate, isSameNode: (name: string, actual: Package, expected: Package) => boolean): EdgeOverrides {
  const overrides: EdgeOverrides = {};

  for (const [name, target] of actual) {
    const expected = baseline.get(name);
    if (typeof expected !== `undefined` && (target.locatorHash === expected.locatorHash || isSameNode(name, target, expected)))
      continue;

    const virtual = target.reference.match(VIRTUAL_REFERENCE);

    overrides[name] = virtual !== null && typeof expected !== `undefined` && contentHashOf(target) === contentHashOf(expected)
      ? `virtual:${abbreviate(virtual[1])}`
      : stringifyTarget(target, abbreviate);
  }

  for (const name of baseline.keys())
    if (!actual.has(name))
      overrides[name] = ``;

  return overrides;
}

/** The edges a reader gets from a baseline and the overrides written for it. */
function applyOverrides(baseline: Edges, actual: Edges, overrides: EdgeOverrides): Edges {
  const edges = new Map(baseline);

  for (const [name, value] of Object.entries(overrides)) {
    if (value === ``) {
      edges.delete(name);
    } else {
      edges.set(name, actual.get(name)!);
    }
  }

  return edges;
}

/**
 * AFM's AP builds its graph from this one (`yarn-plugin-ap-yarn-state`,
 * `build-state.ts`): an edge to a published copy of a workspace (same ident,
 * any other reference), through a dependency of the same name, goes to the
 * workspace instead; and the published copy's instances are only kept when an
 * aliased edge (dependency name other than the ident) reaches them. The writer
 * leaves out the virtual instances and the overrides that this projection
 * never uses, so the projected graph is the same as Yarn's.
 */
function makeApProjection(project: Project) {
  const workspaceOf = (pkg: Package) => {
    const workspace = project.workspacesByIdent.get(pkg.identHash);
    if (typeof workspace === `undefined` || pkg.version === null)
      return null;

    // A workspace's own instances (virtual ones too) aren't published copies
    if (contentHashOf(pkg) === workspace.anchoredLocator.locatorHash)
      return null;

    return workspace.anchoredLocator.locatorHash;
  };

  const aliasTargets = new Set<LocatorHash>();
  for (const pkg of project.storedPackages.values())
    for (const [name, target] of resolveEdges(project, pkg))
      if (name !== structUtils.stringifyIdent(target) && project.workspacesByIdent.has(target.identHash))
        aliasTargets.add(target.locatorHash);

  const nodeOf = (name: string, target: Package) => {
    return (name === structUtils.stringifyIdent(target) ? workspaceOf(target) : null) ?? target.locatorHash;
  };

  return {
    /** Whether the projection drops this instance (every edge to it goes to the workspace) */
    isDropped: (pkg: Package) => workspaceOf(pkg) !== null && !aliasTargets.has(pkg.locatorHash),
    isSameNode: (name: string, actual: Package, expected: Package) => nodeOf(name, actual) === nodeOf(name, expected),
  };
}

/**
 * Computes the instance-graph fields of every written lockfile entry. Needs a
 * resolved project (`storedPackages` populated by a resolution or an install
 * state); the caller falls back to the fields read from disk otherwise.
 *
 * @param written The locators that get a lockfile entry.
 */
export function buildLockfileInstanceGraph(project: Project, written: Set<LocatorHash>) {
  const entryOf = (pkg: Package) => {
    const locatorHash = contentHashOf(pkg);

    // A reader can only rebuild instances that hang off a lockfile entry; fail
    // loudly rather than write a graph that silently misses some.
    const entry = project.originalPackages.get(locatorHash);
    if (typeof entry === `undefined` || !written.has(locatorHash))
      throw new Error(`Assertion failed: ${structUtils.stringifyLocator(pkg)} has no lockfile entry to attach its instance to`);

    return entry;
  };

  const abbreviate = makeAbbreviate(VIRTUAL_NAME_LENGTH);
  const projection = makeApProjection(project);

  // Edges to a dropped virtual instance point at its entry instead: the
  // projection sends both to the workspace
  const visibleEdges = (pkg: Package): Edges => {
    const edges = resolveEdges(project, pkg);
    for (const [name, target] of edges)
      if (structUtils.isVirtualLocator(target) && projection.isDropped(target))
        edges.set(name, entryOf(target));
    return edges;
  };

  const ownEdges = new Map<LocatorHash, Edges>();
  for (const locatorHash of written) {
    const pkg = project.storedPackages.get(locatorHash);
    if (typeof pkg === `undefined`)
      throw new Error(`Assertion failed: The lockfile entry for ${structUtils.stringifyLocator(project.originalPackages.get(locatorHash)!)} isn't a resolved instance`);

    ownEdges.set(locatorHash, visibleEdges(pkg));
  }

  // Descriptors that a reader can't look up among the entry keys. Each gets
  // the target most of its dependents see; the others get an edge override.
  const unkeyedTargets = new Map<string, Map<LocatorHash, number>>();
  const unkeyed = (descriptor: Descriptor) => {
    const resolution = project.storedResolutions.get(descriptor.descriptorHash);
    return typeof resolution === `undefined` || !written.has(resolution);
  };

  for (const [locatorHash, edges] of ownEdges) {
    for (const descriptor of project.originalPackages.get(locatorHash)!.dependencies.values()) {
      if (!unkeyed(descriptor))
        continue;

      const target = edges.get(structUtils.stringifyIdent(descriptor));
      if (typeof target === `undefined`)
        continue;

      const counts = miscUtils.getMapWithDefault(unkeyedTargets, structUtils.stringifyDescriptor(descriptor));

      const contentHash = entryOf(target).locatorHash;
      counts.set(contentHash, (counts.get(contentHash) ?? 0) + 1);
    }
  }

  const fields = new Map<LocatorHash, LockfileInstanceGraphFields>();
  const getFields = (locatorHash: LocatorHash) => {
    let entryFields = fields.get(locatorHash);
    if (typeof entryFields === `undefined`)
      fields.set(locatorHash, entryFields = {});
    return entryFields;
  };

  const originalDescriptors = new Map<string, Package>();
  for (const [descriptor, counts] of unkeyedTargets) {
    // Ties go to the smallest locator, so that the output is deterministic
    const [target] = [...counts].sort(([aHash, aCount], [bHash, bCount]) => {
      const aLocator = structUtils.stringifyLocator(project.originalPackages.get(aHash)!);
      const bLocator = structUtils.stringifyLocator(project.originalPackages.get(bHash)!);
      return bCount - aCount || (aLocator < bLocator ? -1 : aLocator > bLocator ? 1 : 0);
    })[0];

    originalDescriptors.set(descriptor, project.originalPackages.get(target)!);
    (getFields(target).originalDescriptors ??= []).push(descriptor);
  }

  for (const entryFields of fields.values())
    entryFields.originalDescriptors?.sort();

  // The own edges a reader rebuilds, which the virtual instances' overrides apply to
  const readOwnEdges = new Map<LocatorHash, Edges>();

  for (const [locatorHash, edges] of ownEdges) {
    const baseline: Edges = new Map();
    for (const descriptor of project.originalPackages.get(locatorHash)!.dependencies.values()) {
      const target = unkeyed(descriptor)
        ? originalDescriptors.get(structUtils.stringifyDescriptor(descriptor))
        : project.originalPackages.get(project.storedResolutions.get(descriptor.descriptorHash)!);

      if (typeof target !== `undefined`) {
        baseline.set(structUtils.stringifyIdent(descriptor), target);
      }
    }

    const overrides = diffEdges(edges, baseline, abbreviate, projection.isSameNode);
    readOwnEdges.set(locatorHash, applyOverrides(baseline, edges, overrides));

    if (Object.keys(overrides).length > 0) {
      getFields(locatorHash).dependencyOverrides = overrides;
    }
  }

  for (const pkg of project.storedPackages.values()) {
    const virtual = pkg.reference.match(VIRTUAL_REFERENCE);
    if (virtual === null || projection.isDropped(pkg))
      continue;

    const entry = entryOf(pkg);
    const overrides = diffEdges(visibleEdges(pkg), readOwnEdges.get(entry.locatorHash)!, abbreviate, projection.isSameNode);

    (getFields(entry.locatorHash).virtuals ??= {})[abbreviate(virtual[1])] = overrides;
  }

  return fields;
}
