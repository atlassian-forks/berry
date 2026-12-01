import type {Project}                          from './Project';
import * as miscUtils                          from './miscUtils';
import * as structUtils                        from './structUtils';
import type {Descriptor, LocatorHash, Package} from './types';

/**
 * Edge changes on top of a baseline, keyed by dependency name:
 * - `virtual:<name>`: the virtual instance `<name>` of the baseline target;
 * - `""`: the baseline edge doesn't exist;
 * - anything else: the target's full locator.
 */
export type EdgeOverrides = {[name: string]: string};

/**
 * Per-entry fields that let a reader rebuild the resolved instance graph
 * without re-running peer resolution. Yarn itself doesn't read them.
 *
 * Reading order:
 * 1. Look up each entry dependency among the entry keys, then among all
 *    `originalDescriptors`: the baseline edges.
 * 2. Apply `dependencyOverrides`: the edges of the entry's own instance.
 * 3. Each `virtuals[<name>]` is the instance `<ident>@virtual:<name>#<reference>`,
 *    with the step 2 edges plus its overrides.
 */
export type LockfileInstanceGraphFields = {
  /** Dependency descriptors that aren't entry keys and resolve to this entry for most dependents. */
  originalDescriptors?: Array<string>;
  dependencyOverrides?: EdgeOverrides;
  virtuals?: {[name: string]: EdgeOverrides};
};

type Edges = Map<string, Package>;

const VIRTUAL_REFERENCE = /^virtual:([^#]*)#/;

// Full entropies are 128 hex characters and nearly incompressible; a fixed
// prefix is enough to tell virtuals apart and keeps diffs local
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
 * Sends edges to a published copy of a workspace (same ident, other reference)
 * to the workspace itself, unless the edge is aliased. Copies that only such
 * edges reach are dropped from the graph.
 */
function redirectPublishedWorkspaceCopies(project: Project) {
  const workspaceOf = (pkg: Package) => {
    const workspace = project.workspacesByIdent.get(pkg.identHash);
    if (typeof workspace === `undefined` || pkg.version === null)
      return null;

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
    isDropped: (pkg: Package) => workspaceOf(pkg) !== null && !aliasTargets.has(pkg.locatorHash),
    isSameNode: (name: string, actual: Package, expected: Package) => nodeOf(name, actual) === nodeOf(name, expected),
  };
}

/**
 * Computes the instance-graph fields of each written entry. Needs a resolved project.
 *
 * @param written The locators that get a lockfile entry.
 */
export function buildLockfileInstanceGraph(project: Project, written: Set<LocatorHash>) {
  const entryOf = (pkg: Package) => {
    const locatorHash = contentHashOf(pkg);

    const entry = project.originalPackages.get(locatorHash);
    if (typeof entry === `undefined` || !written.has(locatorHash))
      throw new Error(`Assertion failed: ${structUtils.stringifyLocator(pkg)} has no lockfile entry to attach its instance to`);

    return entry;
  };

  const abbreviate = makeAbbreviate(VIRTUAL_NAME_LENGTH);
  const redirects = redirectPublishedWorkspaceCopies(project);

  const visibleEdges = (pkg: Package): Edges => {
    const edges = resolveEdges(project, pkg);
    for (const [name, target] of edges)
      if (structUtils.isVirtualLocator(target) && redirects.isDropped(target))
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

  // Each unkeyed descriptor goes to the target most of its dependents see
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
    // Ties go to the smallest locator, for a deterministic output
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

    const overrides = diffEdges(edges, baseline, abbreviate, redirects.isSameNode);
    readOwnEdges.set(locatorHash, applyOverrides(baseline, edges, overrides));

    if (Object.keys(overrides).length > 0) {
      getFields(locatorHash).dependencyOverrides = overrides;
    }
  }

  for (const pkg of project.storedPackages.values()) {
    const virtual = pkg.reference.match(VIRTUAL_REFERENCE);
    if (virtual === null || redirects.isDropped(pkg))
      continue;

    const entry = entryOf(pkg);
    const overrides = diffEdges(visibleEdges(pkg), readOwnEdges.get(entry.locatorHash)!, abbreviate, redirects.isSameNode);

    (getFields(entry.locatorHash).virtuals ??= {})[abbreviate(virtual[1])] = overrides;
  }

  return fields;
}
