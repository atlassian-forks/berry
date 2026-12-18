// Whole-graph work for `install --delta`: used at bake time (state file) and by
// the reference tool only, never on the CI path.
//
// Builds the same PnP-like package information the node-modules linker builds
// in `installPackage` and `attachInternalDependencies`, but without fetching
// hard-linked packages: their location does not take part in hoisting. Then
// runs Yarn's real hoister and walks its result to give, for every package
// name, the folders it occupies and the users that need it.

import {Project, structUtils, Locator, LocatorHash, Report, Cache, miscUtils} from '@yarnpkg/core';
import {npath, ppath, PortablePath, VirtualFS}                               from '@yarnpkg/fslib';
import {NodeModulesHoistingLimits, buildPackageTree, hoist, HoisterTree, HoisterResult, HoisterDependencyKind} from '@yarnpkg/nm';
import type {GhostUse}                                                     from './placer';
import {PnpApi, PackageInformation}                                           from '@yarnpkg/pnp';

import {ReplayRecord, ReplayUnsupported, buildReplayTree, replayHoist, replayLocKey} from './hoistReplay';
import {WalkRecord, WalkGraph, WalkWorkspace, WalkKey, WalkUsers, walkNested, rootPeerCandidates, keyOf, wsrootKey, walkFirst, workspaceCwds, projectOrder, discoveryOrder, innerWorkspaces, sortedWorkspaceOrder, workspaceLikePath, workspaceLikeKey} from './walk';
import {InstanceData, InstanceUse, virtualPriorities}                         from './instances';

const WORKSPACE_NAME_SUFFIX = `$wsroot$`;
const DUMMY_ROOT = `/__nm_delta_unfetched__`;
// Virtual packages live under `.yarn/__virtual__` for the real linker, so a
// virtual workspace is not found by cwd there; keep that by using a fake path
// that only resolveVirtual maps back.
const VIRTUAL_ROOT = `/__nm_delta_virtual__`;

export type DeltaUse = {
  /** folder of the user (container); `` is the project root */
  c: string;
  /** user ident (name@reference without virtual part), as the hoister counts dependents */
  u: string;
  /** physical locator of the target, as the hoister compares idents */
  i: string;
  /** hoist priority of the target node */
  p: number;
  /** 1 when the user declares the name as a peer dependency */
  peer?: 1;
  /** the user's descriptor for this dependency, as the lockfile keys it */
  r?: string;
  /** set when a workspace user lists the dependency with AFM's `root:` protocol */
  root?: 1;
  /**
   * Dependencies of the target that tree A has hoisted out of the target's own folder, with the
   * ident the target needs: hoist.ts (rounds after the first) will not move the target to a
   * folder where one of these resolves to another ident ("previously hoisted dependency mismatch")
   */
  dm?: Array<[string, string]>;
  /** containers Yarn's last hoisting round refused to move this use's package to (dependency mismatch) */
  mmb?: Array<string>;
  /** for targets with peers: the folder tree A resolves this use at (Yarn's peer check passed up to there) */
  ph?: string;
  /** peer names of the target node (only when non-empty) */
  pn?: Array<string>;
  /** target is a workspace or a soft link */
  soft?: 1;
  /** self-reference (same ident as the user): holds the slot; 1 makes no folder, 2 does */
  self?: 1 | 2;
  /**
   * For targets with peer dependencies: per peer name, the ident it resolves
   * to from the user's folder (`-` when it resolves to nothing)
   */
  pr?: Record<string, string | null>;
};

export type DeltaFolder = {f: string, i: string, loc: string};

export type DeltaNameRecord = {
  name: string;
  uses: Array<DeltaUse>;
  folders: Array<DeltaFolder>;
  /** root-level preference: ident -> [firstSeen, prio, dependents, peerDependents, end of its own walk] */
  pref: Record<string, [number, number, number, number] | [number, number, number, number, number]>;
  /** below the root: container -> idents in the order Yarn's walk from there first met them */
  /** container -> [ident, first index, end index] in Yarn's first-round walk from there (older states: idents) */
  nested?: Record<string, Array<string | [string, number, number]>>;
  /**
   * folder -> the uses ([c, u]) below its container whose instance can be the folder's (its locator is one of the
   * folder's references) while the folders up from c resolve them elsewhere (a nested workspace's copy hoisted past
   * its parent workspace's folder of the same ident)
   */
  hu?: Record<string, Array<[string, string]>>;
  /** folders holding a reference no use below their container targets (their users are not known) */
  hx?: Array<string>;
};

export type DeltaContainer = {
  /** parent container folder, null for the root */
  parent: string | null;
  /** ident name of the package in this folder (workspaces without the suffix) */
  pkg: string;
  /** ident of the package in this folder (physical) */
  ident: string;
  /** hoister locators of the package in this folder (one per merged reference) */
  locs: Array<string>;
  workspace?: 1;
};

export type DeltaGraph = {
  names: Map<string, DeltaNameRecord>;
  containers: Map<string, DeltaContainer>;
  /** folder -> locator, the same view as `.yarn-state.yml` locations (without workspace links) */
  layout: Map<string, string>;
  /** last DFS index (`layout` order) inside the subtrees of the root's own dependencies, null if unknown */
  rootOriginalsEnd?: number | null;
  /** workspace folder -> [first, end) of the `layout` indices its `$wsroot$` walk added (empty when it holds none) */
  wsWindows?: Map<string, [number, number]>;
  /** the root's first-round walk (walk.ts) */
  walk?: WalkRecord;
  /** what hoistReplay.ts needs besides the walk record, and whether the bake's replay gave tree A */
  replay?: ReplayRecord;
  stats: Record<string, number>;
  /** per name: uses of nodes Yarn merged away after they hoisted the name (placer.ts `GhostUse`) */
  ghosts?: Map<string, Array<GhostUse>>;
};

export const makeIdent = (identName: string, reference: string) => {
  const hashIdx = reference.indexOf(`#`);
  return `${identName}@${hashIdx >= 0 ? reference.substring(hashIdx + 1) : reference}`;
};

export async function buildPnpApi(project: Project, {cache, report}: {cache: Cache | null, report: Report}) {
  const supportedArchitectures = project.configuration.getSupportedArchitectures();
  const store = new Map<LocatorHash, PackageInformation<string>>();
  const fetcher = project.configuration.makeFetcher();

  const softLocations = new Map<LocatorHash, PortablePath>();
  const softPkgs = [];
  for (const locatorHash of project.accessibleLocators) {
    const pkg = project.storedPackages.get(locatorHash)!;
    if (pkg.linkType === `SOFT` && !project.tryWorkspaceByLocator(pkg))
      softPkgs.push(pkg);
  }
  if (softPkgs.length > 0) {
    if (cache === null)
      throw new Error(`Assertion failed: soft-linked packages need a cache to resolve their location`);
    for (const pkg of softPkgs) {
      const fetchResult = await fetcher.fetch(pkg, {checksums: project.storedChecksums, project, cache, fetcher, report, cacheOptions: {skipIntegrityCheck: true}});
      softLocations.set(pkg.locatorHash, ppath.resolve(fetchResult.packageFs.getRealPath(), fetchResult.prefixPath));
      fetchResult.releaseFs?.();
    }
  }

  const packageLocations = new Map<LocatorHash, PortablePath | null>();
  const virtualLocations = new Map<string, string>();

  // Step 1: same as NodeModulesInstaller.installPackage
  for (const locatorHash of project.accessibleLocators) {
    const pkg = project.storedPackages.get(locatorHash)!;
    const workspace = project.tryWorkspaceByLocator(pkg);

    let packageLocation: PortablePath;
    if (workspace && structUtils.isVirtualLocator(pkg)) {
      packageLocation = ppath.join(VIRTUAL_ROOT as PortablePath, pkg.locatorHash);
      virtualLocations.set(npath.fromPortablePath(packageLocation), npath.fromPortablePath(workspace.cwd));
    } else if (workspace) {
      packageLocation = workspace.cwd;
    } else if (pkg.linkType === `SOFT`) {
      packageLocation = softLocations.get(pkg.locatorHash)!;
    } else {
      packageLocation = ppath.join(DUMMY_ROOT as PortablePath, pkg.locatorHash);
    }

    if (!structUtils.isPackageCompatible(pkg, supportedArchitectures)) {
      packageLocations.set(locatorHash, workspace ? packageLocation : null);
      continue;
    }

    const packageDependencies = new Map<string, string | [string, string] | null>();
    const packagePeers = new Set<string>();
    packageDependencies.set(structUtils.stringifyIdent(pkg), pkg.reference);

    if (structUtils.isVirtualLocator(pkg)) {
      for (const descriptor of pkg.peerDependencies.values()) {
        packageDependencies.set(structUtils.stringifyIdent(descriptor), null);
        packagePeers.add(structUtils.stringifyIdent(descriptor));
      }
    }

    store.set(pkg.locatorHash, {
      packageLocation: `${npath.fromPortablePath(packageLocation)}/`,
      packageDependencies,
      packagePeers,
      linkType: pkg.linkType,
      discardFromLookup: false,
    });
    packageLocations.set(locatorHash, packageLocation);
  }

  // Step 2: same as Project.linkEverything + attachInternalDependencies
  for (const locatorHash of project.accessibleLocators) {
    const pkg = project.storedPackages.get(locatorHash)!;
    const slot = store.get(locatorHash);
    if (!slot)
      continue;

    for (const descriptor of pkg.dependencies.values()) {
      const resolution = project.storedResolutions.get(descriptor.descriptorHash);
      if (typeof resolution === `undefined`)
        throw new Error(`Assertion failed: missing resolution for ${structUtils.stringifyDescriptor(descriptor)}`);
      const dependency = project.storedPackages.get(resolution)!;
      if (packageLocations.get(dependency.locatorHash) === null)
        continue;
      if (!store.has(dependency.locatorHash) && !project.tryWorkspaceByLocator(dependency))
        continue;

      const target = !structUtils.areIdentsEqual(descriptor, dependency)
        ? [structUtils.stringifyIdent(dependency), dependency.reference] as [string, string]
        : dependency.reference;
      slot.packageDependencies.set(structUtils.stringifyIdent(descriptor), target);
    }
  }

  const pnpApi: PnpApi = {
    VERSIONS: {std: 1},
    topLevel: {name: null, reference: null},
    getLocator: (name, referencish) => Array.isArray(referencish) ? {name: referencish[0], reference: referencish[1]} : {name, reference: referencish},
    getDependencyTreeRoots: () => project.workspaces.map(workspace => {
      const anchoredLocator = workspace.anchoredLocator;
      return {name: structUtils.stringifyIdent(anchoredLocator), reference: anchoredLocator.reference};
    }),
    getPackageInformation: pnpLocator => {
      const locator = pnpLocator.reference === null
        ? project.topLevelWorkspace.anchoredLocator
        : structUtils.makeLocator(structUtils.parseIdent(pnpLocator.name), pnpLocator.reference);
      const slot = store.get(locator.locatorHash);
      if (typeof slot === `undefined`)
        throw new Error(`Assertion failed: Expected the package reference to have been registered (${pnpLocator.name}@${pnpLocator.reference})`);
      return slot as any;
    },
    findPackageLocator: location => {
      const workspace = project.tryWorkspaceByCwd(npath.toPortablePath(location));
      if (workspace !== null) {
        const anchoredLocator = workspace.anchoredLocator;
        return {name: structUtils.stringifyIdent(anchoredLocator), reference: anchoredLocator.reference};
      }
      throw new Error(`Assertion failed: Unimplemented`);
    },
    resolveToUnqualified: () => { throw new Error(`Assertion failed: Unimplemented`); },
    resolveUnqualified: () => { throw new Error(`Assertion failed: Unimplemented`); },
    resolveRequest: () => { throw new Error(`Assertion failed: Unimplemented`); },
    resolveVirtual: path => {
      for (const [from, to] of virtualLocations)
        if (path === from || path.startsWith(`${from}/`))
          return to + path.slice(from.length);
      // a soft package with peers (a portal): the virtual folder VirtualFetcher gives it, which Yarn's PnP maps
      // back to the folder itself
      if (path.includes(`/__virtual__/`)) {
        const real = npath.fromPortablePath(VirtualFS.resolveVirtual(npath.toPortablePath(path)));
        return path.endsWith(`/`) && !real.endsWith(`/`) ? `${real}/` : real;
      }
      return path;
    },
  } as any;

  const hoistingLimitsByCwd = new Map(project.workspaces.map(workspace => {
    let hoistingLimits = project.configuration.get(`nmHoistingLimits`);
    try {
      hoistingLimits = miscUtils.validateEnum(NodeModulesHoistingLimits, workspace.manifest.installConfig?.hoistingLimits ?? hoistingLimits);
    } catch {}
    return [workspace.relativeCwd, hoistingLimits] as [PortablePath, NodeModulesHoistingLimits];
  }));

  const selfReferencesByCwd = new Map(project.workspaces.map(workspace => {
    let selfReferences = project.configuration.get(`nmSelfReferences`);
    selfReferences = workspace.manifest.installConfig?.selfReferences ?? selfReferences;
    return [workspace.relativeCwd, selfReferences] as [PortablePath, boolean];
  }));

  return {pnpApi, hoistingLimitsByCwd, selfReferencesByCwd};
}

const getPackageNameParts = (name: string) => {
  const [nameOrScope, rest] = name.split(`/`);
  return rest ? [nameOrScope, rest] : [nameOrScope];
};

/**
 * Runs the real hoister and extracts the per-name view.
 */
export function buildDeltaGraph(project: Project, pnpApi: PnpApi, {hoistingLimitsByCwd, selfReferencesByCwd}: {hoistingLimitsByCwd: Map<PortablePath, NodeModulesHoistingLimits>, selfReferencesByCwd: Map<PortablePath, boolean>}): DeltaGraph {
  const t0 = Date.now();
  const {packageTree, hoistingLimits, errors} = buildPackageTree(pnpApi, {pnpifyFs: false, validateExternalSoftLinks: true, hoistingLimitsByCwd, project, selfReferencesByCwd});
  if (errors.length > 0)
    throw new Error(`buildPackageTree errors: ${errors.map(e => e.text).join(`; `)}`);
  const t1 = Date.now();
  {
    const seenN = new Set<HoisterTree>();
    const st: Array<HoisterTree> = [packageTree];
    let ext = 0; let p2 = 0; let edges = 0; let virt = 0; let ws = 0; let soft = 0; let peers = 0;
    while (st.length > 0) {
      const n = st.pop()!;
      if (seenN.has(n)) continue;
      seenN.add(n);
      edges += n.dependencies.size;
      if (n.reference.startsWith(`virtual:`)) virt++;
      if (n.dependencyKind === HoisterDependencyKind.WORKSPACE) ws++;
      if (n.reference.includes(`workspace:`)) soft++;
      if (n.dependencyKind === HoisterDependencyKind.EXTERNAL_SOFT_LINK) { ext++; if (ext < 4) process.stderr.write(`[nm-delta] external: ${n.identName}@${n.reference}\n`); }
      if ((n.hoistPriority ?? 0) === 2) p2++;
      peers += n.peerNames.size;
      for (const d of n.dependencies) st.push(d);
    }
    process.stderr.write(`[nm-delta] package tree in ${t1 - t0} ms: ${seenN.size} nodes, ${edges} edges, ${virt} virtual, ${ws} wsroot, ${soft} workspace refs, ${peers} peer names, ${hoistingLimits.size} hoisting limits, ${ext} external soft links, ${p2} prio 2\n`);
  }
  const walkRecord = buildWalkRecord(project, pnpApi, packageTree);
  // Yarn's own first-seen order at every nested hoisting root (first round), for every name
  const wsCwdByLocator = new Map<string, string>();
  for (const ws of project.workspaces) {
    const loc = ws.anchoredLocator;
    wsCwdByLocator.set(`${structUtils.stringifyIdent(loc)}${WORKSPACE_NAME_SUFFIX}@${loc.reference}`, ws.relativeCwd === `.` ? `` : ws.relativeCwd);
  }
  const nestedFirst = new Map<string, Map<string, Array<[string, number, number]>>>(); // name -> container -> [ident, first, end] in first-seen order
  let prefWalkMismatches = 0;
  // folder of the last node of a hoister path that starts at the project root
  const folderOfPath = (nodes: Array<any>): string | null => {
    let folder = ``;
    for (let k = 1; k < nodes.length; k++) {
      const n = nodes[k];
      if (n.name.endsWith(WORKSPACE_NAME_SUFFIX)) {
        const cwd = wsCwdByLocator.get(n.locator);
        if (typeof cwd === `undefined`)
          return null;
        folder = cwd;
      } else {
        folder = folder === `` ? `node_modules/${n.name}` : `${folder}/node_modules/${n.name}`;
      }
    }
    return folder;
  };
  // moves refused by "previously hoisted dependency mismatch", per round: name -> [target, position, ident]
  const mismatches = new Map<number, Array<[string, string, string, string]>>();
  (globalThis as any).__yarnNmDeltaMismatchRecorder = (rootNodePath: Array<any>, path: Array<any>, node: any) => {
    const round = (globalThis as any).__nmHoistRound ?? 0;
    const target = folderOfPath(rootNodePath);
    const position = folderOfPath([...rootNodePath, ...path]);
    if (target === null || position === null)
      return;
    let l = mismatches.get(round);
    if (!l) {
      l = [];
      mismatches.set(round, l);
    }
    l.push([node.name, target, position, node.ident]);
  };
  (globalThis as any).__yarnNmDeltaPrefRecorder = (rootNodePath: Array<any>, preferenceMap: Map<string, unknown>) => {
    if (rootNodePath.length < 2)
      return;
    const folder = folderOfPath(rootNodePath);
    if (folder === null)
      return;
    // buildPreferenceMap's walk again, to know where each key's own walk ends: a package new at B is first
    // met while its first user's dependencies are walked, so between that user's first and end index
    const root = rootNodePath[rootNodePath.length - 1];
    const pos = new Map<string, [number, number]>();
    let n = 0;
    const seenNodes = new Set<any>([root]);
    const keyOf = (node: any) => `${node.name}@${node.ident}`;
    const touch = (node: any) => {
      const k = keyOf(node);
      if (!pos.has(k))
        pos.set(k, [n++, -1]);
    };
    const walk = (node: any) => {
      touch(node);
      if (seenNodes.has(node))
        return;
      seenNodes.add(node);
      for (const dep of node.dependencies.values()) {
        touch(dep);
        if (!node.peerNames.has(dep.name))
          walk(dep);
      }
      const e = pos.get(keyOf(node))!;
      if (e[1] < 0)
        e[1] = n;
    };
    for (const dep of root.dependencies.values())
      if (!root.peerNames.has(dep.name))
        walk(dep);
    const prefKeys = [...preferenceMap.keys()];
    if (prefKeys.length !== pos.size || prefKeys.some((k, j) => pos.get(k)?.[0] !== j))
      prefWalkMismatches++;
    const perName = new Map<string, Array<[string, number, number]>>();
    for (const [key, [first, end]] of pos) {
      const name = key.substring(0, key.indexOf(`@`, 1));
      const ident = key.substring(name.length + 1);
      let l = perName.get(name);
      if (!l) {
        l = [];
        perName.set(name, l);
      }
      l.push([ident, first, end]);
    }
    // every name, not only those with several idents at A: a tie that appears at B between idents A already
    // has below this root is then settled by this order (about 53,000 entries on AFM)
    for (const [name, idents] of perName) {
      let m = nestedFirst.get(name);
      if (!m) {
        m = new Map();
        nestedFirst.set(name, m);
      }
      // the first round decides; later rounds see an already hoisted graph
      if (!m.has(folder))
        m.set(folder, idents);
    }
  };
  // Nodes hoist.ts merged into a node already at a hoisting root after they had hoisted names out of themselves (a
  // copy under a workspace merged into the workspace's own, say): Yarn's usedDependencies at that root and above
  // still saw those uses, which the final tree no longer has (placer.ts `GhostUse`)
  const ghosts = new Map<string, Map<string, GhostUse>>();
  (globalThis as any).__yarnNmDeltaMergeRecorder = (rootNodePath: Array<any>, path: Array<any>, node: any) => {
    const r = folderOfPath(rootNodePath);
    const c = folderOfPath([...rootNodePath, ...path, node]);
    if (r === null || c === null)
      return;
    for (const dep of node.hoistedDependencies.values()) {
      let m = ghosts.get(dep.name);
      if (!m) {
        m = new Map();
        ghosts.set(dep.name, m);
      }
      const key = `${c}\0${dep.ident}`;
      if (!m.has(key))
        m.set(key, {c, r, u: node.ident, i: dep.ident});
    }
  };
  let hoisted: HoisterResult;
  try {
    hoisted = hoist(packageTree, {hoistingLimits});
  } finally {
    delete (globalThis as any).__yarnNmDeltaPrefRecorder;
    delete (globalThis as any).__yarnNmDeltaMismatchRecorder;
    delete (globalThis as any).__yarnNmDeltaMergeRecorder;
  }
  const t2 = Date.now();
  process.stderr.write(`[nm-delta] hoisted in ${t2 - t1} ms\n`);

  // Index input nodes by `${identName}@${reference}:${name}`
  const inputNodes = new Map<string, HoisterTree>();
  const seenInput = new Set<HoisterTree>();
  const stack: Array<HoisterTree> = [packageTree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seenInput.has(node))
      continue;
    seenInput.add(node);
    inputNodes.set(`${node.identName}@${node.reference}:${node.name}`, node);
    for (const dep of node.dependencies)
      stack.push(dep);
  }

  const identOf = (node: HoisterTree) => makeIdent(node.identName, node.reference);

  // Root-level preference map, same traversal as hoist.ts buildPreferenceMap on the cloned tree
  const pref = new Map<string, {first: number, end?: number, prio: number, dependents: Set<string>, peerDependents: Set<string>}>();
  {
    // The work tree keeps one node per input node and the dependencies by name (last wins)
    const depsByName = (node: HoisterTree) => {
      const m = new Map<string, HoisterTree>();
      for (const dep of node.dependencies)
        m.set(dep.name, dep);
      return m;
    };
    const depsCache = new Map<HoisterTree, Map<string, HoisterTree>>();
    const deps = (node: HoisterTree) => {
      let m = depsCache.get(node);
      if (!m) {
        m = depsByName(node);
        depsCache.set(node, m);
      }
      return m;
    };
    let counter = 0;
    const key = (node: HoisterTree) => `${node.name}\u0000${identOf(node)}`;
    const entryOf = (node: HoisterTree) => {
      const k = key(node);
      let e = pref.get(k);
      if (!e) {
        e = {first: counter++, prio: 0, dependents: new Set(), peerDependents: new Set()};
        pref.set(k, e);
      }
      return e;
    };
    const seen = new Set<HoisterTree>([packageTree]);
    // iterative version of addDependent, keeping the same visiting order
    type Frame = {node: HoisterTree, it: Iterator<HoisterTree>};
    const visit = (dependent: HoisterTree, node: HoisterTree) => {
      const e = entryOf(node);
      e.dependents.add(identOf(dependent));
      if (seen.has(node))
        return;
      seen.add(node);
      const frames: Array<Frame> = [{node, it: deps(node).values()}];
      while (frames.length > 0) {
        const frame = frames[frames.length - 1];
        const next = frame.it.next();
        if (next.done) {
          frames.pop();
          const fe = pref.get(key(frame.node))!;
          if (fe.end === undefined)
            fe.end = counter;
          continue;
        }
        const dep = next.value;
        const de = entryOf(dep);
        de.prio = Math.max(de.prio, dep.hoistPriority ?? 0);
        if (frame.node.peerNames.has(dep.name)) {
          de.peerDependents.add(identOf(frame.node));
        } else {
          de.dependents.add(identOf(frame.node));
          if (!seen.has(dep)) {
            seen.add(dep);
            frames.push({node: dep, it: deps(dep).values()});
          }
        }
      }
    };
    for (const dep of deps(packageTree).values())
      if (!packageTree.peerNames.has(dep.name))
        visit(packageTree, dep);
  }

  process.stderr.write(`[nm-delta] preference map in ${Date.now() - t2} ms (${pref.size} keys)\n`);
  {
    const tw = Date.now();
    checkWalkRecord(walkRecord, project, pnpApi, packageTree, pref);
    process.stderr.write(`[nm-delta] walk record: ${walkRecord.keys.length} keys, ${walkRecord.e.reduce((n, l) => n + l.length / 2, 0)} edges, ${walkRecord.ok ? `reproduces Yarn's walk` : `not usable (${walkRecord.why})`} in ${Date.now() - tw} ms\n`);
  }
  // Walk the hoisted tree the way populateNodeModulesTree does
  const names = new Map<string, DeltaNameRecord>();
  const containers = new Map<string, DeltaContainer>();
  const layout = new Map<string, string>();
  // every reference hoist.ts merged into the folder's node (same ident, other instances)
  const refsAt = new Map<string, Set<string>>();
  const getRecord = (name: string) => {
    let r = names.get(name);
    if (!r) {
      r = {name, uses: [], folders: [], pref: {}};
      names.set(name, r);
    }
    return r;
  };

  const topCwd = project.cwd;
  const relCwd = (p: PortablePath) => ppath.relative(topCwd, p) as string;
  const rel = (p: string) => (p === `.` ? `` : p);

  const inputNodesOf = (res: HoisterResult) => {
    const out: Array<HoisterTree> = [];
    for (const reference of res.references) {
      const n = inputNodes.get(`${res.identName}@${reference}:${res.name}`);
      if (n)
        out.push(n);
    }
    return out;
  };

  const getTarget = (identName: string, reference: string) => {
    const info = pnpApi.getPackageInformation(pnpApi.getLocator(identName.replace(WORKSPACE_NAME_SUFFIX, ``), reference))!;
    const location = reference.startsWith(`virtual:`) ? pnpApi.resolveVirtual!(info.packageLocation)! : info.packageLocation;
    return {linkType: info.linkType, target: npath.toPortablePath(location.replace(/\/$/, ``))};
  };

  const containerNodes = new Map<string, Array<HoisterTree>>();
  const targetOf = new WeakMap<DeltaUse, HoisterTree>();
  // containers whose own name is held by a self-reference (no folder, still shadows)
  const selfHeld = new Map<string, string>();
  const descriptorsOf = new Map<HoisterTree, Map<string, string>>();
  const descriptorFor = (node: HoisterTree, depName: string) => {
    let m = descriptorsOf.get(node);
    if (!m) {
      m = new Map();
      const locator = structUtils.makeLocator(structUtils.parseIdent(node.identName.replace(WORKSPACE_NAME_SUFFIX, ``)), node.reference);
      const pkg = project.storedPackages.get(locator.locatorHash);
      if (pkg)
        for (const d of pkg.dependencies.values())
          // lockfile keys are not virtual
          m.set(structUtils.stringifyIdent(d), structUtils.stringifyDescriptor(structUtils.isVirtualDescriptor(d) ? structUtils.devirtualizeDescriptor(d) : d));
      descriptorsOf.set(node, m);
    }
    return m.get(depName);
  };
  const addUses = (res: HoisterResult, folder: string) => {
    const seenUse = new Set<string>();
    for (const node of inputNodesOf(res)) {
      const u = identOf(node);
      for (const dep of node.dependencies) {
        if (dep === node && dep.name === node.name)
          continue;
        const isPeer = node.peerNames.has(dep.name);
        const i = identOf(dep);
        const k = `${dep.name}\u0000${i}\u0000${u}\u0000${isPeer ? 1 : 0}`;
        if (seenUse.has(k))
          continue;
        seenUse.add(k);
        const use: DeltaUse = {c: folder, u, i, p: dep.hoistPriority ?? 0};
        const r = descriptorFor(node, dep.name);
        if (r)
          use.r = r;
        if (node.dependencyKind === HoisterDependencyKind.WORKSPACE) {
          const ws = project.tryWorkspaceByCwd(ppath.join(project.cwd, (folder || `.`) as PortablePath));
          const raw = ws?.manifest.raw ?? {};
          const range = raw.devDependencies?.[dep.name] ?? raw.optionalDependencies?.[dep.name] ?? raw.dependencies?.[dep.name];
          if (typeof range === `string` && range.startsWith(`root:`))
            use.root = 1;
        }
        if (isPeer)
          use.peer = 1;
        if (dep.peerNames.size > 0)
          use.pn = [...dep.peerNames].sort();
        // hoist.ts isSelfReference compares idents as they are (a workspace's own link is not one)
        if (!isPeer && i === makeIdent(node.identName, node.reference))
          use.self = 1;
        if (!isPeer && dep.peerNames.size > 0) {
          const pr: Record<string, string | null> = {};
          for (const p of dep.peerNames) {
            if (node.peerNames.has(p) && [...node.dependencies].some(d => d.name === p)) {
              pr[p] = `^`;
            } else {
              let provides = false;
              for (const d of node.dependencies)
                if (d.name === p)
                  provides = true;
              pr[p] = provides ? `?` : `-`;
            }
          }
          use.pr = pr;
        }
        if (dep.dependencyKind === HoisterDependencyKind.WORKSPACE || dep.dependencyKind === HoisterDependencyKind.EXTERNAL_SOFT_LINK || getTarget(dep.identName, dep.reference).linkType === `SOFT`)
          use.soft = 1;
        if (use.self)
          selfHeld.set(folder, dep.name);
        if (!isPeer)
          targetOf.set(use, dep);
        getRecord(dep.name).uses.push(use);
      }
    }
  };

  const rootIdentName = hoisted.identName;
  const rootRef = [...hoisted.references][0];
  containers.set(``, {parent: null, pkg: rootIdentName.replace(WORKSPACE_NAME_SUFFIX, ``), ident: makeIdent(rootIdentName, rootRef), locs: [...hoisted.references].map(r => `${rootIdentName}@${r}`), workspace: 1});
  containerNodes.set(``, inputNodesOf(hoisted));
  addUses(hoisted, ``);

  const seen = new Set<HoisterResult>();
  const walk = (pkg: HoisterResult, prefix: string) => {
    if (seen.has(pkg))
      return;
    seen.add(pkg);
    const pkgReferences = [...pkg.references].sort().join(`#`);
    for (const dep of pkg.dependencies) {
      const depReferences = [...dep.references].sort().join(`#`);
      if (dep.identName === pkg.identName.replace(WORKSPACE_NAME_SUFFIX, ``) && depReferences === pkgReferences)
        continue;
      const references = [...dep.references].sort();
      const reference = references[0];
      const {linkType, target} = getTarget(dep.identName, reference);
      const location = [prefix, `node_modules`, ...getPackageNameParts(dep.name)].filter(x => x).join(`/`);
      const isWsRoot = dep.name.endsWith(WORKSPACE_NAME_SUFFIX);
      const childPrefix = linkType === `SOFT` ? rel(relCwd(target)) : location;
      const physical = makeIdent(dep.identName.replace(WORKSPACE_NAME_SUFFIX, ``), reference);
      if (!isWsRoot) {
        layout.set(location, `${dep.identName}@${reference}`);
        refsAt.set(location, new Set(references.map(r => `${dep.identName}@${r}`)));
        getRecord(dep.name).folders.push({f: location, i: makeIdent(dep.identName, reference), loc: `${dep.identName}@${reference}`});
      }
      if (linkType !== `SOFT`) {
        if (!containers.has(location))
          containers.set(location, {parent: prefix, pkg: dep.identName, ident: physical, locs: references.map(r => `${dep.identName}@${r}`)});
        if (!containerNodes.has(location))
          containerNodes.set(location, inputNodesOf(dep));
        addUses(dep, location);
      } else if (isWsRoot) {
        if (!containers.has(childPrefix))
          containers.set(childPrefix, {parent: prefix, pkg: dep.identName.replace(WORKSPACE_NAME_SUFFIX, ``), ident: makeIdent(dep.identName, reference), locs: references.map(r => `${dep.identName}@${r}`), workspace: 1});
        if (!containerNodes.has(childPrefix))
          containerNodes.set(childPrefix, inputNodesOf(dep));
        addUses(dep, childPrefix);
      }
      // a workspace's subtree is one stretch of the walk, even when it holds no folder (binOrder.ts)
      const w0 = layout.size;
      const freshWs = isWsRoot && !seen.has(dep);
      walk(dep, childPrefix);
      if (freshWs) {
        const w = wsWindows.get(childPrefix);
        wsWindows.set(childPrefix, w ? [Math.min(w[0], w0), Math.max(w[1], layout.size)] : [w0, layout.size]);
      }
      // the root keeps its own dependencies first, in package tree order; hoisted ones follow (hoist.ts)
      if (pkg === hoisted) {
        if (rootOriginalNames.has(dep.name)) {
          if (rootHoistedSeen)
            rootOriginalsFirst = false;
          rootOriginalsEnd = layout.size - 1;
        } else {
          rootHoistedSeen = true;
        }
      }
    }
  };
  const wsWindows = new Map<string, [number, number]>();
  const rootOriginalNames = new Set([...packageTree.dependencies].map(d => d.name));
  let rootOriginalsEnd = -1;
  let rootHoistedSeen = false;
  let rootOriginalsFirst = true;
  walk(hoisted, ``);

  // A self-reference makes a folder when merged references differ (populateNodeModulesTree)
  for (const r of names.values())
    for (const use of r.uses)
      if (use.self && layout.has(use.c === `` ? `node_modules/${r.name}` : `${use.c}/node_modules/${r.name}`))
        (use as any).self = 2;

  // Uses whose instance can sit in a folder other than the one they resolve to up from their container (`hu`), and
  // folders with a reference no use below them targets (`hx`)
  const chainSets = new Map<string, Set<string>>();
  const chainSet = (c: string) => {
    let cs = chainSets.get(c);
    if (!cs) {
      cs = new Set();
      for (let cur: string | null = c; cur !== null; cur = containers.get(cur)!.parent)
        cs.add(cur);
      chainSets.set(c, cs);
    }
    return cs;
  };
  for (const r of names.values()) {
    const at = new Map<string, Array<string>>();
    for (const f of r.folders) {
      for (const l of refsAt.get(f.f) ?? []) {
        let fl = at.get(l);
        if (!fl)
          at.set(l, fl = []);
        fl.push(f.f);
      }
    }
    const covered = new Map<string, Set<string>>();
    for (const use of r.uses) {
      const dep = use.peer || use.self ? undefined : targetOf.get(use);
      const loc = dep && `${dep.identName}@${dep.reference}`;
      const fl = loc && at.get(loc);
      if (!fl)
        continue;
      let resolved: string | null = null;
      for (let cur: string | null = use.c; cur !== null && resolved === null; cur = containers.get(cur)!.parent) {
        const f = cur === `` ? `node_modules/${r.name}` : `${cur}/node_modules/${r.name}`;
        if (layout.has(f) || selfHeld.get(cur) === r.name)
          resolved = f;
      }
      for (const f of fl) {
        // hoist.ts moves a node only up its path: a use outside the folder's container is not its instance there
        if (!chainSet(use.c).has(f.slice(0, f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``)))
          continue;
        let cv = covered.get(f);
        if (!cv)
          covered.set(f, cv = new Set());
        cv.add(loc!);
        if (f === resolved)
          continue;
        r.hu ??= {};
        (r.hu[f] ??= []).push([use.c, use.u]);
      }
    }
    for (const f of r.folders) {
      const cv = covered.get(f.f);
      if ([...refsAt.get(f.f) ?? []].some(l => !cv?.has(l)))
        (r.hx ??= []).push(f.f);
    }
  }

  // Peer promise: the ident each peer resolves to from the user's folder
  const identAt = (f: string) => {
    const l = layout.get(f);
    if (typeof l === `undefined`)
      return null;
    const at = l.indexOf(`@`, 1);
    return makeIdent(l.slice(0, at), l.slice(at + 1));
  };
  const resolveFrom = (c: string, name: string): string => {
    let cur: string | null = c;
    while (cur !== null) {
      const f = cur === `` ? `node_modules/${name}` : `${cur}/node_modules/${name}`;
      const i = identAt(f);
      if (i !== null)
        return i;
      if (selfHeld.get(cur) === name)
        return containers.get(cur)!.ident;
      cur = containers.get(cur)!.parent;
    }
    return `-`;
  };
  // `n|j|ident`: the user holds or resolves the peer at chain[j]; `t|j|ident`: the user passes
  // the peer through and chain[j] is the first folder up that does not (ident `-`: holds none)
  const holdsAt = (c: string, name: string) => {
    const i = identAt(c === `` ? `node_modules/${name}` : `${c}/node_modules/${name}`);
    if (i !== null)
      return i;
    if (selfHeld.get(c) === name)
      return containers.get(c)!.ident;
    return null;
  };
  for (const r of names.values()) {
    for (const use of r.uses) {
      if (!use.pr)
        continue;
      for (const [p, v] of Object.entries(use.pr)) {
        if (v === `^`) {
          let cur = containers.get(use.c)!.parent;
          let j = 1;
          let out = `t|-1|-`;
          while (cur !== null) {
            const nodes = containerNodes.get(cur) ?? [];
            const passes = nodes.some(n => n.peerNames.has(p) && [...n.dependencies].some(d => d.name === p));
            if (!passes) {
              out = `t|${j}|${holdsAt(cur, p) ?? `-`}`;
              break;
            }
            cur = containers.get(cur)!.parent;
            j++;
          }
          use.pr[p] = out;
        } else if (v === `-`) {
          // the user does not list the peer: hoist.ts has nothing to compare
          use.pr[p] = `n|-1|-`;
        } else {
          // The user lists the peer itself: hoist.ts keeps nodes apart by locator (virtual instance),
          // so a folder of the same version but another instance on the way up is not this peer
          let want: string | null = null;
          for (const n of containerNodes.get(use.c) ?? []) {
            for (const d of n.dependencies) {
              if (d.name === p && [...n.dependencies].some(x => x.name === r.name)) {
                want = `${d.identName}@${d.reference}`;
                break;
              }
            }
            if (want !== null)
              break;
          }
          let cur: string | null = use.c;
          let j = 0;
          let out = `n|-1|-`;
          let first: string | null = null;
          while (cur !== null) {
            const h = holdsAt(cur, p);
            if (h !== null) {
              if (first === null)
                first = `n|${j}|${h}`;
              const f = cur === `` ? `node_modules/${p}` : `${cur}/node_modules/${p}`;
              if (want === null || !layout.has(f) || refsAt.get(f)?.has(want)) {
                out = `n|${j}|${h}`;
                break;
              }
            }
            cur = containers.get(cur)!.parent;
            j++;
          }
          use.pr[p] = out === `n|-1|-` && first !== null ? first : out;
        }
      }
    }
  }

  // instances.ts against Yarn's own priorities: every virtual use outside a workspace folder whose priority the
  // instance model gives (`prioCheck`); the names it gets wrong keep the priority unknown at B
  {
    const tp = Date.now();
    const peersOf = new Map<string, boolean>();
    const resolveAt = (folder: string, n: string): [string, string] | null => {
      for (let cur: string | null = folder; cur !== null; cur = containers.get(cur)?.parent ?? null) {
        const i = holdsAt(cur, n);
        if (i !== null)
          return [cur, i];
      }
      return null;
    };
    const atMemo = new Map<string, Map<string, Array<InstanceUse>>>();
    const inMemo = new Map<string, Map<string, Array<InstanceUse>>>();
    const d: InstanceData = {
      resolve: resolveAt,
      usesIn: (n, c) => {
        let m = inMemo.get(n);
        if (!m) {
          m = new Map();
          for (const y of names.get(n)?.uses ?? [])
            if (!y.peer)
              (m.get(y.c) ?? m.set(y.c, []).get(y.c)!).push(y);
          inMemo.set(n, m);
        }
        return m.get(c) ?? [];
      },
      usesAt: (n, c) => {
        let m = atMemo.get(n);
        if (!m) {
          m = new Map();
          for (const y of names.get(n)?.uses ?? []) {
            if (y.peer)
              continue;
            const r = resolveAt(y.c, n);
            if (r !== null)
              (m.get(r[0]) ?? m.set(r[0], []).get(r[0])!).push(y);
          }
          atMemo.set(n, m);
        }
        return m.get(c) ?? [];
      },
      chainOf: c => {
        const out: Array<string> = [];
        for (let cur: string | null = c; cur !== null; cur = containers.get(cur)?.parent ?? null)
          out.push(cur);
        return out;
      },
      hasPeers: (n, i) => {
        const k = `${n}\u0000${i}`;
        let v = peersOf.get(k);
        if (v === undefined) {
          v = (names.get(n)?.uses ?? []).some(y => !y.peer && y.i === i && (y.pn?.length ?? 0) > 0);
          peersOf.set(k, v);
        }
        return v;
      },
    };
    const memo = new Map<InstanceUse, string | null>();
    const check = {uses: 0, unknown: 0, wrong: 0, wrongNames: [] as Array<string>, ms: 0, example: undefined as string | undefined};
    for (const r of names.values()) {
      if (!r.uses.some(y => !y.peer && (y.pn?.length ?? 0) > 0))
        continue;
      const got = virtualPriorities(d, r.uses, c => !!containers.get(c)?.workspace, memo);
      let bad = false;
      for (const [x, p] of got) {
        if ((x as DeltaUse).p > 1)
          continue;
        check.uses++;
        if (p === null) {
          check.unknown++;
        } else if (p !== (x as DeltaUse).p) {
          check.wrong++;
          check.example ??= `${r.name}@${x.i} at ${x.c}: ${p} for Yarn's ${(x as DeltaUse).p}`;
          bad = true;
        }
      }
      if (bad)
        check.wrongNames.push(r.name);
    }
    check.ms = Date.now() - tp;
    walkRecord.prioCheck = check;
    process.stderr.write(`[nm-delta] instance priority check: ${check.uses} virtual uses, ${check.unknown} not known, ${check.wrong} with another priority than Yarn's${check.example ? ` (${check.example})` : ``} in ${check.ms} ms\n`);
  }

  for (const [k, e] of pref) {
    const [name, ident] = k.split(`\u0000`);
    const r = names.get(name);
    if (r)
      r.pref[ident] = [e.first, e.prio, e.dependents.size, e.peerDependents.size, e.end ?? -1];
  }

  // "previously hoisted dependency mismatch": for each use, the target's dependencies that live
  // outside the target's folder (where the use resolves in tree A), with the ident it needs
  let dmUses = 0;
  for (const r of names.values()) {
    for (const use of r.uses) {
      const target = targetOf.get(use);
      if (!target || use.self)
        continue;
      let host: string | null = use.c;
      let folder: string | null = null;
      while (host !== null) {
        const f = host === `` ? `node_modules/${r.name}` : `${host}/node_modules/${r.name}`;
        if (layout.has(f)) {
          folder = f;
          break;
        }
        host = containers.get(host)!.parent;
      }
      if (folder === null)
        continue;
      const dm: Array<[string, string]> = [];
      for (const d of target.dependencies) {
        if (d === target || target.peerNames.has(d.name))
          continue;
        const di = identOf(d);
        if (di === makeIdent(target.identName, target.reference))
          continue;
        if (layout.has(`${folder}/node_modules/${d.name}`))
          continue;
        dm.push([d.name, di]);
      }
      if (dm.length > 0) {
        use.dm = dm;
        dmUses++;
      }
    }
  }

  // Refusals of the last round hold the final layout in place: attach them to the uses whose
  // package sits at that position (resolves there in tree A)
  let mmUses = 0;
  {
    const lastRound = Math.max(0, ...mismatches.keys());
    const byName = new Map<string, Array<[string, string, string]>>();
    for (const [name, target, position, ident] of mismatches.get(lastRound) ?? []) {
      let l = byName.get(name);
      if (!l) {
        l = [];
        byName.set(name, l);
      }
      l.push([target, position, ident]);
    }
    for (const [name, list] of byName) {
      const r = names.get(name);
      if (!r)
        continue;
      for (const use of r.uses) {
        if (use.peer)
          continue;
        let host: string | null = use.c;
        while (host !== null) {
          if (layout.has(host === `` ? `node_modules/${name}` : `${host}/node_modules/${name}`))
            break;
          host = containers.get(host)!.parent;
        }
        if (host === null)
          continue;
        const blocked = [...new Set(list.filter(([, position, ident]) => position === host && ident === use.i).map(([target]) => target))];
        if (blocked.length > 0) {
          use.mmb = blocked;
          mmUses++;
        }
      }
    }
  }

  // Peer outcome per use: Yarn compares peer nodes by identity, which the final layout cannot show,
  // so record where tree A placed each peer-bearing use
  for (const [name, r] of names) {
    for (const use of r.uses) {
      if (use.peer || !use.pr)
        continue;
      // the folder holding this use's own instance (same locator), not just the first of the name
      let want: string | null = null;
      for (const n of containerNodes.get(use.c) ?? []) {
        for (const d of n.dependencies) {
          if (d.name === name) {
            want = `${d.identName}@${d.reference}`;
            break;
          }
        }
        if (want !== null)
          break;
      }
      let host: string | null = use.c;
      let first: string | null = null;
      while (host !== null) {
        const l = layout.get(host === `` ? `node_modules/${name}` : `${host}/node_modules/${name}`);
        if (l !== undefined) {
          if (first === null)
            first = host;
          if (want === null || refsAt.get(host === `` ? `node_modules/${name}` : `${host}/node_modules/${name}`)?.has(want))
            break;
        }
        host = containers.get(host)!.parent;
      }
      if (host === null)
        host = first;
      if (host !== null)
        use.ph = host;
    }
  }

  // walk.ts's walk from every nested hoisting root, from the final layout, against the one Yarn's first round
  // recorded there: --delta orders a tie below the root by it at B only when it gives Yarn's order per name at
  // every root of tree A it is sure about (`nestedCheck`); NM_DELTA_NESTED_OUT=<file> (development only) writes the roots that differ
  if (walkRecord.ok) {
    const tn = Date.now();
    walkRecord.nestedCheck = checkNestedWalks(walkRecord, nestedFirst, containers, holdsAt);
    walkRecord.nestedCheck.ms = Date.now() - tn;
    const nc = walkRecord.nestedCheck;
    process.stderr.write(`[nm-delta] nested walk check: ${nc.roots} hoisting roots (${nc.wsRoots} workspace ones), ${nc.sure} sure, ${nc.wrong} and ${nc.wsWrong} of them with another order per name (other and workspace roots), ${nc.exact} with every index Yarn's, in ${nc.ms} ms\n`);
  }

  // hoistReplay.ts: Yarn's hoister input rebuilt from the walk record, checked against Yarn's, and its hoist() layout
  // against tree A's (--delta replays tree B only from a bake where both match)
  const replay = checkReplay(project, walkRecord, packageTree, hoistingLimits, layout);
  process.stderr.write(`[nm-delta] hoist replay: ${replay.ok ? `gives tree A's layout` : `not verified (${replay.why})`} in ${replay.ms} ms (hoist ${replay.hoistMs ?? 0} ms)\n`);

  let nestedEntries = 0;
  for (const [name, m] of nestedFirst) {
    const r = names.get(name);
    if (!r)
      continue;
    r.nested = Object.fromEntries(m);
    nestedEntries += m.size;
  }

  return {
    names,
    containers,
    layout,
    ghosts: new Map([...ghosts].map(([n, m]) => [n, [...m.values()]])),
    // binOrder.ts: every DFS index up to here is inside a subtree of one of the root's own dependencies
    rootOriginalsEnd: rootOriginalsFirst ? rootOriginalsEnd : null,
    wsWindows,
    walk: walkRecord,
    replay,
    stats: {
      inputNodes: inputNodes.size,
      names: names.size,
      containers: containers.size,
      folders: layout.size,
      buildPackageTreeMs: t1 - t0,
      hoistMs: t2 - t1,
      extractMs: Date.now() - t2,
      nestedEntries,
      prefWalkMismatches,
      rootOriginalsEnd: rootOriginalsFirst ? rootOriginalsEnd : -2,
      dmUses,
      mmUses,
    },
  };
}

// ---------------------------------------------------------------------------
// hoistReplay.ts against Yarn's hoister input and tree A's layout

function checkReplay(project: Project, walkRecord: WalkRecord, packageTree: HoisterTree, hoistingLimits: Map<string, Set<string>>, layout: Map<string, string>): ReplayRecord {
  const t0 = Date.now();
  const keyOfNode = (n: HoisterTree) => keyOf(n.name, makeIdent(n.identName, n.reference));
  // every peer name of an ident's instances, and the peers some instance takes from its own dependencies
  const peers = new Map<string, Set<string>>();
  const regular = new Map<string, Map<string, WalkKey>>();
  const all: Array<HoisterTree> = [];
  let external = false;
  {
    const seen = new Set<HoisterTree>();
    const st = [packageTree];
    while (st.length > 0) {
      const n = st.pop()!;
      if (seen.has(n))
        continue;
      seen.add(n);
      all.push(n);
      if (n.dependencyKind === HoisterDependencyKind.EXTERNAL_SOFT_LINK)
        external = true;
      const ident = makeIdent(n.identName, n.reference);
      if (n.peerNames.size > 0) {
        const s = miscUtils.getSetWithDefault(peers, ident);
        for (const p of n.peerNames) {
          s.add(p);
        }
      }
      for (const d of n.dependencies) {
        if (!n.peerNames.has(d.name))
          miscUtils.getMapWithDefault(regular, ident).set(d.name, keyOfNode(d));
        st.push(d);
      }
    }
  }
  const fb: ReplayRecord[`fb`] = {};
  for (const [ident, ps] of peers) {
    for (const p of ps) {
      const t = regular.get(ident)?.get(p);
      if (t !== undefined)
        (fb[ident] ??= {})[p] = t;
    }
  }
  // a peer that is also a dependency falls back to it where no parent provides it: unknown when every instance got it
  for (const n of all) {
    if (!n.reference.startsWith(`virtual:`))
      continue;
    const pkg = project.storedPackages.get(structUtils.devirtualizeLocator(structUtils.makeLocator(structUtils.parseIdent(n.identName), n.reference)).locatorHash);
    if (!pkg)
      continue;
    const ident = makeIdent(n.identName, n.reference);
    for (const [h, d] of pkg.peerDependencies) {
      if (!pkg.dependencies.has(h))
        continue;
      const p = structUtils.stringifyIdent(d);
      if (!(fb[ident] && p in fb[ident]))
        (fb[ident] ??= {})[p] = regular.get(ident)?.get(p) ?? null;
    }
  }
  // a plugin that clears workspace peer dependencies in memory (AFM's) leaves the hoister none at B either
  const wsPeersCleared = project.workspaces.some(w => Object.keys(w.manifest.raw?.peerDependencies ?? {}).length > 0)
    && project.workspaces.every(w => w.manifest.peerDependencies.size === 0 && w.manifest.peerDependenciesMeta.size === 0);
  const out: ReplayRecord = {v: 1, ok: false, peers: Object.fromEntries([...peers].map(([i, s]) => [i, [...s].sort()])), fb, wsPeersCleared};
  const fail = (why: string) => {
    out.why = why;
    out.ms = Date.now() - t0;
    return out;
  };
  if (!walkRecord.ok)
    return fail(`the walk record is not usable`);
  if (hoistingLimits.size > 0)
    return fail(`hoisting limits`);
  if (external)
    return fail(`an external soft link`);
  const g = new WalkGraph(walkRecord);
  const wsPaths = walkRecord.ws.map(w => w.path);
  const order = walkRecord.order === `sorted` ? wsPaths : projectOrder(new Map(walkRecord.ws.map(w => [w.path, w])), w => workspaceCwds(w, new Set(wsPaths)));
  if (order === null)
    return fail(`workspace order`);
  const nameAt = new Map(walkRecord.ws.map(w => [w.path, w.name]));
  const portals = new Map<string, WalkKey>();
  const keyAt = (p: string) => workspaceLikeKey(p, x => nameAt.get(x), portals) ?? wsrootKey(nameAt.get(p) ?? ``, p);
  const inner = new Map<number, Array<number>>();
  for (const [p, l] of innerWorkspaces(discoveryOrder(g, order, x => nameAt.get(x), portals)))
    inner.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(x => g.intern(keyAt(x))));
  let tree: HoisterTree;
  try {
    tree = buildReplayTree(g, inner, {peersOf: i => out.peers[i], fbOf: i => out.fb[i]}, order).tree;
  } catch (e) {
    if (e instanceof ReplayUnsupported)
      return fail(e.message);
    throw e;
  }
  // the rebuilt tree node by node: same nodes shared, same locators told apart, same fields and dependency order
  {
    const devirtRef = (r: string) => r.slice(r.indexOf(`#`) + 1);
    const sig = (n: HoisterTree) => `${n.name}|${n.identName}@${n.reference.startsWith(`virtual:`) ? `v:` : ``}${devirtRef(n.reference)}|${[...n.peerNames].sort().join(`,`)}|${n.hoistPriority ?? 0}|${n.dependencyKind ?? 0}|${[...n.dependencies].map(d => d.name).join(`,`)}`;
    const r2m = new Map<HoisterTree, HoisterTree>();
    const m2r = new Map<HoisterTree, HoisterTree>();
    const rLoc = new Map<string, string>();
    const mLoc = new Map<string, string>();
    const st: Array<[HoisterTree, HoisterTree, string]> = [[packageTree, tree, ``]];
    while (st.length > 0) {
      const [r, m, path] = st.pop()!;
      const pm = r2m.get(r);
      const pr = m2r.get(m);
      if (pm || pr) {
        if (pm !== m || pr !== r)
          return fail(`the rebuilt input shares nodes otherwise at ${path}`);
        continue;
      }
      r2m.set(r, m);
      m2r.set(m, r);
      const rl = `${r.identName}@${r.reference}`;
      const ml = `${m.identName}@${m.reference}`;
      if ((rLoc.has(rl) && rLoc.get(rl) !== ml) || (mLoc.has(ml) && mLoc.get(ml) !== rl))
        return fail(`the rebuilt input tells locators apart otherwise at ${path}`);
      rLoc.set(rl, ml);
      mLoc.set(ml, rl);
      if (sig(r) !== sig(m)) {
        const a = sig(m);
        const b = sig(r);
        let i = 0;
        while (i < a.length && a[i] === b[i])
          i++;
        const from = Math.max(0, i - 60);
        return fail(`the rebuilt input differs at ${path || `the root`}: ${a.slice(0, 80)} ... ${a.slice(from, i + 120)}, Yarn's ... ${b.slice(from, i + 120)}`);
      }
      const md = new Map([...m.dependencies].map(d => [d.name, d]));
      for (const d of r.dependencies)
        st.push([d, md.get(d.name)!, `${path}/${d.name}`]);
    }
  }
  const th = Date.now();
  const replayed = replayHoist(tree);
  out.hoistMs = Date.now() - th;
  const yarn = [...layout];
  if (replayed.length !== yarn.length)
    return fail(`the replay gives ${replayed.length} folders, tree A ${yarn.length}`);
  for (let i = 0; i < yarn.length; i++)
    if (replayed[i][0] !== yarn[i][0] || replayLocKey(replayed[i][1]) !== replayLocKey(yarn[i][1]))
      return fail(`the replay's folder ${i} is ${replayed[i][0]} (${replayed[i][1]}), tree A's ${yarn[i][0]} (${yarn[i][1]})`);
  out.ok = true;
  out.ms = Date.now() - t0;
  return out;
}

// ---------------------------------------------------------------------------
// walk.ts walkNested against Yarn's own first-round walk at every nested hoisting root of tree A

export type NestedCheck = NonNullable<WalkRecord[`nestedCheck`]>;

function checkNestedWalks(walkRecord: WalkRecord, nestedFirst: Map<string, Map<string, Array<[string, number, number]>>>, containers: Map<string, DeltaContainer>, holdsAt: (c: string, name: string) => string | null): NestedCheck {
  const g = new WalkGraph(walkRecord);
  const out: NestedCheck = {ok: false, wsOk: false, roots: 0, wsRoots: 0, sure: 0, exact: 0, wrong: 0, wsWrong: 0, ms: 0, wsRight: [], wsWrongAt: []};
  // the root walk again, for the peers each instance gets (rootPeerCandidates)
  const ctxOut = new Map<number, Array<Map<number, number> | null>>();
  const inner = new Map<number, Array<number>>();
  const wsPaths = walkRecord.ws.map(w => w.path);
  const order = walkRecord.order === `sorted` ? wsPaths : projectOrder(new Map(walkRecord.ws.map(w => [w.path, w])), w => workspaceCwds(w, new Set(wsPaths)));
  if (order === null)
    return out;
  const nameAt = new Map(walkRecord.ws.map(w => [w.path, w.name]));
  const portals = new Map<string, WalkKey>();
  const keyAt = (p: string) => workspaceLikeKey(p, x => nameAt.get(x), portals) ?? wsrootKey(``, p);
  for (const [p, l] of innerWorkspaces(discoveryOrder(g, order, x => nameAt.get(x), portals)))
    inner.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(x => g.intern(keyAt(x))));
  walkFirst(g, inner, ctxOut);
  // Yarn's walk per hoisting root: key -> [first, end]
  const recorded = new Map<string, Map<string, [number, number]>>();
  for (const [name, m] of nestedFirst) {
    for (const [folder, l] of m) {
      let r = recorded.get(folder);
      if (!r) {
        r = new Map();
        recorded.set(folder, r);
      }
      for (const [ident, f, e] of l)
        r.set(keyOf(name, ident), [f, e]);
    }
  }
  const resolve = (folder: string, name: string): [string, string] | null => {
    let cur: string | null = folder;
    while (cur !== null) {
      const i = holdsAt(cur, name);
      if (i !== null)
        return [cur, i];
      const known = containers.get(cur);
      if (known) {
        cur = known.parent;
      } else {
        const at = cur.lastIndexOf(`/node_modules/`);
        cur = at >= 0 ? cur.slice(0, at) : cur.startsWith(`node_modules/`) ? `` : null;
      }
    }
    return null;
  };
  // each name's idents in walk order (names with several)
  const ordersOf = (pos: Map<string, [number, number]>) => {
    const by = new Map<string, Array<[string, number]>>();
    for (const [k, [f]] of pos) {
      const nm = k.slice(0, k.indexOf(`\u0000`));
      (by.get(nm) ?? by.set(nm, []).get(nm)!).push([k, f]);
    }
    const res = new Map<string, string>();
    for (const [nm, l] of by)
      if (l.length > 1)
        res.set(nm, l.sort((x, y) => x[1] - y[1]).map(x => x[0]).join(`\n`));
    return res;
  };
  const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  const bad: Array<unknown> = [];
  for (const [folder, yarn] of recorded) {
    const cont = containers.get(folder);
    if (!cont || folder === ``)
      continue;
    out.roots++;
    if (cont.workspace)
      out.wsRoots++;
    // a workspace folder is its `$wsroot$` node
    const sk = cont.workspace ? wsrootKey(cont.pkg, folder) : keyOf(folder.slice(folder.lastIndexOf(`node_modules/`) + `node_modules/`.length), cont.ident);
    const id = g.idOf(sk);
    const {candidates, fits} = rootPeerCandidates(g, folder, sk, resolve, id === undefined ? undefined : ctxOut.get(id));
    const sims = candidates.map(rootPeers => walkNested({g, c: folder, startKey: sk, resolve, rootPeers, inner, above: cont.parent}));
    const orders = sims.map(s => ordersOf(s.pos));
    if (!fits || sims.some(s => Object.keys(s.anomalies).length > 0) || !orders.every(o => same(o, orders[0])))
      continue;
    out.sure++;
    const pos = sims[0].pos;
    if (pos.size === yarn.size && [...yarn].every(([k, [f, e]]) => pos.get(k)?.[0] === f && pos.get(k)?.[1] === e))
      out.exact++;
    const yarnOrders = ordersOf(yarn);
    if (same(yarnOrders, orders[0])) {
      if (cont.workspace)
        out.wsRight!.push(folder);
      continue;
    }
    if (cont.workspace) {
      out.wsWrong++;
      out.wsWrongAt!.push(folder);
    } else
      out.wrong++;
    if (bad.length < 200) {
      const names = [...yarnOrders].filter(([nm, o]) => orders[0].get(nm) !== o).map(([nm]) => nm);
      // development (NM_DELTA_NESTED_OUT): Yarn's keys just before each differing key, with the simulation's index
      const near: Record<string, Array<string>> = {};
      if (process.env.NM_DELTA_NESTED_OUT) {
        const byFirst = [...yarn].sort((x, y) => x[1][0] - y[1][0]);
        for (const nm of names) {
          for (const [k, [f]] of yarn) {
            if (!k.startsWith(`${nm}\u0000`))
              continue;
            near[k.replace(`\u0000`, ` `)] = byFirst.filter(([, [f2]]) => f2 >= f - 12 && f2 <= f).map(([k2, [f2, e2]]) => `${f2}-${e2} ${k2.replace(`\u0000`, ` `)} mine ${JSON.stringify(pos.get(k2) ?? null)}`);
          }
        }
      }
      bad.push({folder, yarn: [...yarnOrders].filter(([nm, o]) => orders[0].get(nm) !== o), mine: [...orders[0]].filter(([nm, o]) => yarnOrders.get(nm) !== o), near});
    }
  }
  out.ok = out.wrong === 0;
  out.wsOk = out.wsWrong === 0;
  if (process.env.NM_DELTA_NESTED_OUT)
    require(`fs`).writeFileSync(process.env.NM_DELTA_NESTED_OUT, JSON.stringify(bad, null, 1));
  return out;
}

// ---------------------------------------------------------------------------
// The root's first-round walk (walk.ts): the input tree by key, the workspace set, and checks that walk.ts
// gives Yarn's order back from them

const WS_SUFFIX = `$wsroot$`;
const pathOfWorkspaceRef = (reference: string) => {
  const p = reference.slice(reference.indexOf(`workspace:`) + `workspace:`.length);
  return p === `.` ? `` : p;
};

function buildWalkRecord(project: Project, pnpApi: PnpApi, packageTree: HoisterTree): WalkRecord {
  const keyOfNode = (n: HoisterTree) => keyOf(n.name, makeIdent(n.identName, n.reference));
  const names: Array<string> = [];
  const nameIdx = new Map<string, number>();
  const nameOf = (n: string) => {
    let i = nameIdx.get(n);
    if (i === undefined) {
      i = names.length;
      names.push(n);
      nameIdx.set(n, i);
    }
    return i;
  };
  const keys: Array<string> = [];
  const keyIdx = new Map<string, number>();
  const instances = new Map<string, Array<HoisterTree>>();
  const seen = new Set<HoisterTree>();
  const stack: Array<HoisterTree> = [packageTree];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (seen.has(n))
      continue;
    seen.add(n);
    const k = keyOfNode(n);
    if (!keyIdx.has(k)) {
      keyIdx.set(k, keys.length);
      keys.push(k);
    }
    const l = instances.get(k);
    if (l)
      l.push(n);
    else
      instances.set(k, [n]);
    for (const d of n.dependencies)
      stack.push(d);
  }
  // the work tree keeps dependencies by name: first position, last node
  const entriesOf = (n: HoisterTree) => {
    const byName = new Map<string, HoisterTree>();
    for (const d of n.dependencies)
      byName.set(d.name, d);
    return [...byName].filter(([name]) => !name.endsWith(WS_SUFFIX));
  };
  // a key's instances differ only in the peers they resolve (a peer the parent does not give is left out): every peer
  // any instance resolves, in the instances' order; the walk resolves each from the parent
  const e: Array<Array<number>> = keys.map(k => {
    const l = instances.get(k)!;
    const n0 = l.reduce((a, b) => b.dependencies.size > a.dependencies.size ? b : a);
    const merged = entriesOf(n0);
    const at = new Map(merged.map(([name], i) => [name, i]));
    for (const n of l) {
      if (n === n0 || n.dependencies.size === 0)
        continue;
      let prev = -1;
      for (const [name, d] of entriesOf(n)) {
        const i = at.get(name);
        if (i !== undefined) {
          prev = i;
          continue;
        }
        if (!n.peerNames.has(name))
          continue;
        merged.splice(prev + 1, 0, [name, d]);
        prev++;
        at.clear();
        merged.forEach(([nm], j) => at.set(nm, j));
      }
    }
    const out: Array<number> = [];
    for (const [name, d] of merged) {
      const peer = n0.peerNames.has(name);
      out.push(nameOf(name) * 2 + (peer ? 1 : 0), peer ? -1 : keyIdx.get(keyOfNode(d))!);
    }
    return out;
  });
  const ws: Array<WalkWorkspace> = project.workspaces.map(w => ({
    path: w.relativeCwd === `.` ? `` : w.relativeCwd,
    name: structUtils.stringifyIdent(w.anchoredLocator),
    patterns: w.manifest.workspaceDefinitions.map(d => d.pattern),
  }));
  return {v: 1, ok: false, names, keys, e, root: keyIdx.get(keyOfNode(packageTree))!, ws};
}

function checkWalkRecord(rec: WalkRecord, project: Project, pnpApi: PnpApi, packageTree: HoisterTree, pref: Map<string, {first: number, dependents: Set<string>, peerDependents: Set<string>}>) {
  const fail = (why: string) => {
    rec.ok = false;
    rec.why = why;
  };
  const relOf = (location: string) => {
    const p = ppath.relative(project.cwd, npath.toPortablePath(location.replace(/\/$/, ``)));
    return p === `.` ? `` : p as string;
  };
  // 1. Project order: AFM's ap-yarn-state plugin sorts project.workspaces by folder (root first), else Yarn's
  // own (claimed level by level from the patterns, added depth-first)
  const actualOrder = rec.ws.map(w => w.path);
  let order: Array<string>;
  if (actualOrder.join(`\n`) === sortedWorkspaceOrder(actualOrder).join(`\n`)) {
    rec.order = `sorted`;
    order = actualOrder;
  } else {
    const byPath = new Map(rec.ws.map(w => [w.path, w]));
    const all = new Set(actualOrder);
    const yarnOrder = projectOrder(byPath, w => workspaceCwds(w, all));
    if (yarnOrder === null)
      return fail(`a workspaces pattern is beyond walk.ts`);
    if (yarnOrder.join(`\n`) !== actualOrder.join(`\n`)) {
      const at = yarnOrder.findIndex((p, i) => p !== actualOrder[i]);
      return fail(`project order differs at ${at} (${yarnOrder[at]} for ${actualOrder[at]})`);
    }
    rec.order = `yarn`;
    order = yarnOrder;
  }
  // 2. buildWorkspaceMap's discovery, Yarn's way over the PnP data
  const actualDisc: Array<string> = [];
  {
    const found = new Set<string>();
    const seenL = new Set<string>();
    const visit = (root: {name: string, reference: string}) => {
      const st: Array<{locator: {name: string, reference: string}, parent: string}> = [{locator: root, parent: ``}];
      // recursion order: a frame iterates its dependencies in order, depth first
      const walkOne = (locator: {name: string, reference: string}, parent: string) => {
        const lk = `${locator.name}@${locator.reference}`;
        if (seenL.has(lk))
          return;
        seenL.add(lk);
        let pkg: PackageInformation<string> | null = null;
        try {
          pkg = pnpApi.getPackageInformation(locator as any);
        } catch {}
        if (!pkg)
          return;
        if (lk !== parent && pkg.linkType === `SOFT` && !locator.reference.startsWith(`link:`)) {
          const loc = pnpApi.resolveVirtual?.(pkg.packageLocation) ?? pkg.packageLocation;
          const rel = relOf(loc);
          if (!found.has(rel)) {
            found.add(rel);
            actualDisc.push(rel);
          }
        }
        for (const [name, ref] of pkg.packageDependencies)
          if (ref !== null && !pkg.packagePeers.has(name))
            walkOne(pnpApi.getLocator(name, ref as any) as any, lk);
      };
      walkOne(st[0].locator, ``);
    };
    for (const root of pnpApi.getDependencyTreeRoots())
      visit(root as any);
  }
  const g = new WalkGraph(rec);
  const nameAt = new Map(rec.ws.map(w => [w.path, w.name]));
  const portals = new Map<string, WalkKey>();
  const keyAt = (p: string) => workspaceLikeKey(p, x => nameAt.get(x), portals) ?? wsrootKey(``, p);
  const disc = discoveryOrder(g, order, x => nameAt.get(x), portals);
  if (disc.join(`\n`) !== actualDisc.join(`\n`)) {
    const at = disc.findIndex((p, i) => p !== actualDisc[i]);
    return fail(`workspace discovery differs at ${at} (${disc[at]} for ${actualDisc[at]}, ${disc.length} and ${actualDisc.length})`);
  }
  // 3. The workspace tree against the input tree's inner workspaces
  const inner = innerWorkspaces(disc);
  {
    const seen = new Set<HoisterTree>();
    const st: Array<HoisterTree> = [packageTree];
    while (st.length > 0) {
      const n = st.pop()!;
      if (seen.has(n))
        continue;
      seen.add(n);
      if (n === packageTree || n.dependencyKind === HoisterDependencyKind.WORKSPACE) {
        // (an internal portal is a workspace-like node too: its folder from its portal: reference)
        const pathOf = (ref: string) => ref.startsWith(`portal:`) ? workspaceLikePath(`x@${ref}`) ?? `?${ref}` : pathOfWorkspaceRef(ref);
        const path = n === packageTree ? `` : pathOf(n.reference);
        const yarn = [...n.dependencies].filter(d => d.name.endsWith(WS_SUFFIX)).map(d => pathOf(d.reference));
        const mine = inner.get(path) ?? [];
        if (yarn.join(`\n`) !== mine.join(`\n`))
          return fail(`inner workspaces of ${path || `<root>`} differ (${mine.length} for ${yarn.length})`);
      }
      for (const d of n.dependencies)
        st.push(d);
    }
  }
  // 4. The walk: every name's idents in Yarn's first-seen order
  const innerKeys = new Map<number, Array<number>>();
  for (const [p, l] of inner)
    innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(c => g.intern(keyAt(c))));
  const users: WalkUsers = new Map();
  const {pos} = walkFirst(g, innerKeys, undefined, users);
  const byName = new Map<string, Array<[number, number]>>();
  for (const [k, {first}] of pref) {
    const name = k.slice(0, k.indexOf(`\u0000`));
    let l = byName.get(name);
    if (!l) {
      l = [];
      byName.set(name, l);
    }
    l.push([first, pos.get(k) ?? -1]);
  }
  let flips = 0;
  let example = ``;
  for (const [name, l] of byName) {
    if (l.length < 2)
      continue;
    const a = [...l].sort((x, y) => x[0] - y[0]).map(x => x[1]);
    for (let j = 1; j < a.length; j++) {
      if (a[j - 1] < 0 || a[j] < 0 || a[j - 1] > a[j]) {
        flips++;
        if (!example)
          example = name;
        break;
      }
    }
  }
  if (flips > 0)
    return fail(`the walk orders ${flips} names otherwise than Yarn (${example})`);
  rec.ok = true;
  // 5. The users the root's preference map counts, for the names a root tie can involve
  const uc: NonNullable<WalkRecord[`usersCheck`]> = {keys: 0, wrong: 0, wrongNames: []};
  const wrongNames = new Set<string>();
  for (const [k, e] of pref) {
    const name = k.slice(0, k.indexOf(`\u0000`));
    if ((byName.get(name)?.length ?? 0) < 2)
      continue;
    uc.keys++;
    const id = g.idOf(k);
    const mine = id === undefined ? undefined : users.get(id);
    if ((mine?.d.size ?? 0) !== e.dependents.size || (mine?.p.size ?? 0) !== e.peerDependents.size) {
      uc.wrong++;
      wrongNames.add(name);
      uc.example ??= `${k.replace(`\u0000`, ` as `)}: ${mine?.d.size ?? 0}+${mine?.p.size ?? 0} for Yarn's ${e.dependents.size}+${e.peerDependents.size}`;
    }
  }
  uc.wrongNames = [...wrongNames].sort();
  rec.usersCheck = uc;
  process.stderr.write(`[nm-delta] walk users check: ${uc.keys} keys, ${uc.wrong} with other counts than Yarn's${uc.example ? ` (${uc.example})` : ``}\n`);
}
