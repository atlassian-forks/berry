// `install --delta`: Yarn's install state (`.yarn/install-state.gz`) for B.
//
// A normal install at B writes the install state of B's resolution; `--delta` used to leave tree A's, whose
// lockFileChecksum then sends the next command that loads the project (`yarn node`, `yarn why`, `foreach`, ...) into
// a light resolution of the whole repo (14 to 30 s on CI, and a failure when a workspace was added since). This
// writes what the focused install at B would write, from what tree A's state already holds:
//
//   1. Tree A's state, decoded. Its packages that are not virtual are Yarn's prepared graph before the peer pass
//      with each dependency on a package with peers renamed to its virtual descriptor: renamed back, that graph is
//      exactly the one Project.resolveEverything handed to the peer pass at A (checked against the bake's capture).
//   2. B's prepared graph: A's, with Yarn's own preparation (Project.preparePackage with B's configuration, root
//      manifest and focus singletons) for what B changed: the lockfile entries B changed or adds to the graph, and
//      the workspaces whose manifest or focus class changed. Every change is prepared on A's side too and must give
//      A's prepared package back, so a preparation that cannot be reproduced here never makes a state.
//   3. Yarn's peer pass and the rest of its resolution (Project.completeResolution, the same function a normal
//      install runs) on that graph: the virtual packages, accessible, optional, conditional and disabled locators.
//   4. The build state: Yarn's build hash (Project.linkEverything getBuildHash) of every package or workspace tree A
//      recorded one for or skipped, at B's locators and folders.
//   5. The node_modules linker's data.
//
// 1 to 4 run before the delta writes anything (installStateAtB): they read only the plan (B's folders, the builds and
// workspace scripts it will run) and tree A's checkout, so what this cannot stand for (an InstallStateGuard) sends the
// run to the exact path, which writes Yarn's own state. What needs the written tree runs after the builds
// (finishInstallStateAtB) and cannot stop: the build scripts of packages new at B and the linker's package store
// entries for them (their package.json and binding.gyp, from the folders the apply fetched and wrote), and the hash of
// node_modules/.yarn-state.yml as the delta left it.

import {Configuration, Manifest, Project, semverUtils, structUtils, Descriptor, DescriptorHash, IdentHash, Locator, LocatorHash, Package, ThrowReport, completeResolution, makeLockfileChecksum, INSTALL_STATE_FIELDS} from '@yarnpkg/core';
import {npath, ppath, PortablePath}                                                                                                                       from '@yarnpkg/fslib';
import {parseSyml}                                                                                                                                         from '@yarnpkg/parsers';
import {NodeModulesLinker, makeCustomPackageData}                                                                                                     from '../NodeModulesLinker';
import {focusRecursiveUtils, applyFocusClass}                                                                                                              from '@yarnpkg/plugin-workspace-tools';
import crypto                                                                                                                                              from 'crypto';
import fs                                                                                                                                                  from 'fs';
import v8                                                                                                                                                  from 'v8';
import zlib                                                                                                                                                from 'zlib';

export class InstallStateGuard extends Error {}

/** A whole-repo install's singleton resolutions (focus-recursive over every product: `workspace:^` for each) */
export function wholeRepoSingletons(names: Array<string> | null): Record<string, string | null> | null {
  return names === null ? null : Object.fromEntries(names.map(n => [n, `workspace:^`]));
}

const zstd = zlib as unknown as {
  zstdCompressSync: (b: Buffer, o?: any) => Buffer;
  zstdDecompressSync: (b: Buffer) => Buffer;
  constants: {ZSTD_c_compressionLevel: number};
};

const isVirtualRange = (range: string) => range.startsWith(`virtual:`);
const VIRTUAL_PREFIX = /^[^#]*#/;
const devirtLocatorString = (l: string) => {
  const at = l.indexOf(`@`, 1);
  const ref = l.slice(at + 1);
  return ref.startsWith(`virtual:`) ? `${l.slice(0, at)}@${ref.replace(VIRTUAL_PREFIX, ``)}` : l;
};

export type InstallStateInputs = {
  cwd: string;
  plugins: any;
  lockA: Buffer;
  lockB: Buffer;
  /** entry keys (`a, b`) -> entry start, of the entries git's diff touched */
  changedA: Map<string, number>;
  changedB: Map<string, number>;
  /** B's lockfile index: an entry's text by one of its keys */
  entryTextB: (descriptor: string) => string | null;
  /** workspaces at B: path ('' for the root) -> name */
  workspacesB: Map<string, string>;
  /** the paths whose package.json changed between A and B */
  changedManifests: Set<string>;
  /** a workspace's manifest as written, at A or B */
  rawAt: (path: string, side: `a` | `b`) => any;
  /** focused installs: the class of each workspace at A and B, and the singletons' resolutions */
  classA: ((path: string) => focusRecursiveUtils.FocusClass | undefined) | null;
  classB: ((path: string) => focusRecursiveUtils.FocusClass) | null;
  singletonsA: Record<string, string | null> | null;
  singletonsB: Record<string, string | null> | null;
  /** workspace order: `sorted` (AFM's) or Yarn's own (not handled here) */
  workspaceOrder: string | undefined;
  /** B's layout: folder -> package (physical locator) of every node_modules folder, to place builds (null: A's) */
  timings: Record<string, number>;
  counts: Record<string, number>;
};

type Fields = {
  linkersCustomData: Map<string, unknown>;
  accessibleLocators: Set<LocatorHash>;
  conditionalLocators: Set<LocatorHash>;
  disabledLocators: Set<LocatorHash>;
  optionalBuilds: Set<LocatorHash>;
  storedDescriptors: Map<DescriptorHash, Descriptor>;
  storedResolutions: Map<DescriptorHash, LocatorHash>;
  storedPackages: Map<LocatorHash, Package>;
  lockFileChecksum: string | null;
  skippedBuilds: Set<LocatorHash>;
  storedBuildState: Map<LocatorHash, string>;
  storedUpToDateKey: any;
};

const pkgKey = (p: Package) => JSON.stringify([
  p.locatorHash, p.reference, p.version, p.languageName, p.linkType, p.conditions ?? null,
  [...p.dependencies].map(([k, d]) => [k, d.descriptorHash, d.range]),
  [...p.peerDependencies].map(([k, d]) => [k, d.descriptorHash, d.range]),
  [...p.dependenciesMeta].map(([k, m]) => [k, [...m]]),
  [...p.peerDependenciesMeta],
  [...p.bin],
]);

/** The first field two prepared packages differ in, for a guard's message */
function firstDifference(x: Package, y: Package) {
  const a = JSON.parse(pkgKey(x));
  const b = JSON.parse(pkgKey(y));
  const names = [`locatorHash`, `reference`, `version`, `languageName`, `linkType`, `conditions`, `dependencies`, `peerDependencies`, `dependenciesMeta`, `peerDependenciesMeta`, `bin`];
  for (let k = 0; k < names.length; k++) {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k]))
      continue;
    if (Array.isArray(a[k]) && Array.isArray(b[k])) {
      const sa = new Set(a[k].map((e: any) => JSON.stringify(e)));
      const sb = new Set(b[k].map((e: any) => JSON.stringify(e)));
      const onlyA = [...sa].filter(e => !sb.has(e)).slice(0, 2);
      const onlyB = [...sb].filter(e => !sa.has(e)).slice(0, 2);
      return ` (${names[k]}: here ${onlyA.join(` `).slice(0, 300)} | tree A ${onlyB.join(` `).slice(0, 300)}${onlyA.length === 0 && onlyB.length === 0 ? ` | order` : ``})`;
    }
    return ` (${names[k]}: ${JSON.stringify(a[k]).slice(0, 200)} | ${JSON.stringify(b[k]).slice(0, 200)})`;
  }
  return ``;
}

/** Tree A's state, decoded (null when there is none) */
export function readInstallState(statePath: string): {fields: Fields, raw: Buffer} | null {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(statePath);
  } catch {
    return null;
  }
  const buf = zstd.zstdDecompressSync(raw);
  return {fields: v8.deserialize(buf), raw: buf};
}

/** Project.persistInstallStateFile: the fields in Yarn's order, v8 serialize, zstd level 1 */
export function serialiseInstallState(fields: Fields) {
  const out: Record<string, unknown> = {};
  for (const category of Object.values(INSTALL_STATE_FIELDS))
    for (const f of category)
      out[f] = (fields as any)[f];
  return zstd.zstdCompressSync(v8.serialize(out), {params: {[zstd.constants.ZSTD_c_compressionLevel]: 1}});
}

/** 1. The prepared graph before the peer pass, from a state's packages that are not virtual */
export function prePeerOf(fields: Fields) {
  const byKey = new Map<string, Descriptor>();
  for (const d of fields.storedDescriptors.values())
    if (!isVirtualRange(d.range))
      byKey.set(`${d.identHash}\0${d.range}`, d);
  const devirt = (d: Descriptor) => {
    if (!isVirtualRange(d.range))
      return d;
    const range = d.range.replace(VIRTUAL_PREFIX, ``);
    return byKey.get(`${d.identHash}\0${range}`) ?? structUtils.makeDescriptor(d, range);
  };
  const packages = new Map<LocatorHash, Package>();
  for (const p of fields.storedPackages.values()) {
    if (isVirtualRange(p.reference))
      continue;
    const dependencies = new Map<any, Descriptor>();
    for (const [k, d] of p.dependencies)
      dependencies.set(k, devirt(d));
    packages.set(p.locatorHash, {...p, dependencies, peerDependencies: new Map(p.peerDependencies), dependenciesMeta: new Map(p.dependenciesMeta), peerDependenciesMeta: new Map(p.peerDependenciesMeta), bin: new Map(p.bin)});
  }
  const resolutions = new Map<DescriptorHash, LocatorHash>();
  const descriptors = new Map<DescriptorHash, Descriptor>();
  for (const [h, d] of fields.storedDescriptors) {
    if (isVirtualRange(d.range))
      continue;
    const r = fields.storedResolutions.get(h);
    if (r === undefined || isVirtualRange(fields.storedPackages.get(r)?.reference ?? ``))
      continue;
    descriptors.set(h, d);
    resolutions.set(h, r);
  }
  return {packages, descriptors, resolutions};
}

/** Project.setupResolutions for one lockfile entry: its original package and its keys */
function originalOfEntry(text: string, defaultLanguageName: string) {
  const parsed: any = parseSyml(text);
  const key = Object.keys(parsed).find(k => k !== `__metadata`);
  if (key === undefined)
    throw new InstallStateGuard(`a lockfile entry does not parse`);
  const data = parsed[key];
  const keyDescriptors = key.split(/ *, */g).map(entry => structUtils.parseDescriptor(entry));
  if (typeof data.resolution !== `string`)
    throw new InstallStateGuard(`lockfile entry ${key} has no resolution`);
  const locator = structUtils.parseLocator(data.resolution, true);
  const manifest = new Manifest();
  manifest.load(data, {yamlCompatibilityMode: true});
  const pkg: Package = {
    ...locator,
    version: manifest.version,
    languageName: manifest.languageName || defaultLanguageName,
    linkType: String(data.linkType).toUpperCase() as any,
    conditions: data.conditions ?? null,
    dependencies: manifest.dependencies,
    peerDependencies: manifest.peerDependencies,
    dependenciesMeta: manifest.dependenciesMeta,
    peerDependenciesMeta: manifest.peerDependenciesMeta,
    bin: manifest.bin,
  };
  return {pkg, keys: keyDescriptors};
}

/** What preparePackage and the resolvers read of a project, at one side (A or B) */
function makeStub({configuration, cwd, rootRaw, singletons, workspaces}: {configuration: Configuration, cwd: PortablePath, rootRaw: any, singletons: Record<string, string | null> | null, workspaces: Map<string, string>}) {
  const rootManifest = new Manifest();
  rootManifest.load(rootRaw);
  // focus-recursive: every workspace's peer dependencies cleared, the singletons' resolutions pushed (in workspace
  // order; CorePlugin takes the first entry of each name, and only one is pushed per name)
  rootManifest.peerDependencies.clear();
  rootManifest.peerDependenciesMeta.clear();
  if (singletons) {
    const pathOf = new Map<string, string>();
    for (const [p, n] of workspaces)
      pathOf.set(n, p);
    const names = Object.keys(singletons).sort((x, y) => {
      const px = pathOf.get(x) ?? ``;
      const py = pathOf.get(y) ?? ``;
      return px < py ? -1 : px > py ? 1 : 0;
    });
    for (const name of names) {
      const reference = singletons[name];
      if (reference === null)
        continue;
      rootManifest.resolutions.push({pattern: {descriptor: {fullName: name}}, reference} as any);
    }
  }
  const rootIdent = rootManifest.name ?? structUtils.makeIdent(null, `root-workspace`);
  const topLevelWorkspace = {
    cwd,
    relativeCwd: `.`,
    manifest: rootManifest,
    anchoredLocator: structUtils.makeLocator(rootIdent, `workspace:.`),
    anchoredDescriptor: structUtils.makeDescriptor(rootIdent, `workspace:.`),
  };
  const byName = new Map<string, string>();
  for (const [p, n] of workspaces)
    byName.set(n, p);
  const project: any = {
    configuration,
    cwd,
    topLevelWorkspace,
    storedChecksums: new Map(),
    resolutionAliases: new Map(),
    originalPackages: new Map(),
    storedResolutions: new Map(),
    tryWorkspaceByCwd: () => null,
    getWorkspaceByCwd: (c: PortablePath) => {
      throw new Error(`Workspace not found (${c})`);
    },
    tryWorkspaceByDescriptor: () => null,
    tryWorkspaceByLocator: () => null,
    tryWorkspaceByIdent: (ident: any) => byName.has(structUtils.stringifyIdent(ident)) ? {} : null,
  };
  return project;
}

const workspaceIdent = (name: string) => structUtils.parseIdent(name);
const anchoredOf = (name: string, path: string) => {
  const ident = workspaceIdent(name);
  return {locator: structUtils.makeLocator(ident, `workspace:${path || `.`}`), descriptor: structUtils.makeDescriptor(ident, `workspace:${path || `.`}`)};
};

/** WorkspaceResolver.resolve on a manifest as focus-recursive leaves it, then Project.preparePackage */
async function prepareWorkspace(project: any, resolver: any, resolveOptions: any, name: string, path: string, raw: any, cls: focusRecursiveUtils.FocusClass | null, scripted?: Map<LocatorHash, boolean>) {
  const manifest = new Manifest();
  manifest.load(raw);
  manifest.peerDependencies.clear();
  manifest.peerDependenciesMeta.clear();
  if (cls !== null)
    applyFocusClass(manifest, cls, false);
  const {locator} = anchoredOf(name, path);
  // Project.linkEverything: a workspace with lifecycle scripts (in its manifest as the install reads it) is built
  scripted?.set(locator.locatorHash, [`preinstall`, `install`, `postinstall`].some(k => manifest.scripts.has(k)));
  const original: Package = {
    ...locator,
    version: manifest.version || `0.0.0`,
    languageName: `unknown`,
    linkType: `SOFT` as any,
    conditions: null,
    dependencies: project.configuration.normalizeDependencyMap(new Map([...manifest.dependencies, ...manifest.devDependencies])),
    peerDependencies: new Map(),
    dependenciesMeta: manifest.dependenciesMeta,
    peerDependenciesMeta: manifest.peerDependenciesMeta,
    bin: manifest.bin,
  };
  return await Project.prototype.preparePackage.call(project, original, {resolver, resolveOptions});
}

/** 2 and 3: B's resolution fields from tree A's state (InstallStateGuard: nothing to write) */
export async function resolutionAtB(inputs: InstallStateInputs, fieldsA: Fields) {
  const {timings, counts} = inputs;
  let t = Date.now();
  const lap = (k: string) => {
    const n = Date.now();
    timings[k] = n - t;
    t = n;
  };
  if (inputs.workspaceOrder !== `sorted`)
    throw new InstallStateGuard(`workspace order is Yarn's own (${inputs.workspaceOrder ?? `unknown`}), not modelled`);
  const lockAText = inputs.lockA.toString(`utf8`);
  if (fieldsA.lockFileChecksum !== makeLockfileChecksum(lockAText))
    throw new InstallStateGuard(`the install state is not tree A's (its lockfile checksum is another lockfile's)`);
  lap(`isCheckAMs`);

  const cwd = npath.toPortablePath(inputs.cwd);
  const configuration = await Configuration.find(cwd, inputs.plugins, {strict: false});
  const resolver = configuration.makeResolver();
  const defaultLanguageName = configuration.get(`defaultLanguageName`);
  lap(`isConfigurationMs`);

  const base = prePeerOf(fieldsA);
  lap(`isPrePeerAMs`);

  // A's and B's root manifests: what preparePackage reads of the project (resolutions; `root:` reads the product's
  // manifest from disk, B's checkout)
  const rootA = inputs.rawAt(``, `a`);
  const rootB = inputs.rawAt(``, `b`);
  if (!rootA || !rootB)
    throw new InstallStateGuard(`no root manifest`);
  // What preparePackage reads besides a package itself, where B changed it: the root's resolutions and the focus
  // singletons' (CorePlugin reduceDependency, by dependency name), and what `root:` ranges read (AFM's root-protocol:
  // the product's manifest, then the root's). Every package with a dependency of such a name is prepared again
  const changedNames = new Set<string>();
  const {parseResolution} = require(`@yarnpkg/parsers`);
  {
    const ra = rootA.resolutions ?? {};
    const rb = rootB.resolutions ?? {};
    for (const k of new Set([...Object.keys(ra), ...Object.keys(rb)]))
      if (ra[k] !== rb[k])
        changedNames.add(parseResolution(k).descriptor.fullName);
    const sa = inputs.singletonsA ?? {};
    const sb = inputs.singletonsB ?? {};
    for (const n of new Set([...Object.keys(sa), ...Object.keys(sb)]))
      if (sa[n] !== sb[n])
        changedNames.add(n);
  }
  // `root:` sources: product -> names whose value changed (`` for the root's, read by every product)
  const rootSources = new Map<string, Set<string>>();
  for (const p of inputs.changedManifests) {
    if (p !== `` && p.includes(`/`))
      continue;
    const ma = inputs.rawAt(p, `a`) ?? {};
    const mb = inputs.rawAt(p, `b`) ?? {};
    const names = new Set<string>();
    for (const f of [`dependencies`, `devDependencies`, `resolutions`])
      for (const n of new Set([...Object.keys(ma[f] ?? {}), ...Object.keys(mb[f] ?? {})]))
        if ((ma[f] ?? {})[n] !== (mb[f] ?? {})[n])
          names.add(f === `resolutions` ? parseResolution(n).descriptor.fullName : n);
    if (names.size > 0)
      rootSources.set(p, names);
  }
  counts.isChangedNames = changedNames.size;
  counts.isRootSourceNames = [...rootSources.values()].reduce((n, x) => n + x.size, 0);
  const stubA = makeStub({configuration, cwd, rootRaw: rootA, singletons: inputs.singletonsA, workspaces: inputs.workspacesB});
  const stubB = makeStub({configuration, cwd, rootRaw: rootB, singletons: inputs.singletonsB, workspaces: inputs.workspacesB});
  const report = new ThrowReport();
  const optsA = {project: stubA, resolver, report};
  const optsB = {project: stubB, resolver, report};

  // the lockfile entries B changed: removed keys, and B's entries by key
  const entryAt = (buf: Buffer, start: number) => {
    let end = buf.indexOf(`\n\n`, start);
    if (end < 0)
      end = buf.length;
    return buf.toString(`utf8`, start, end);
  };
  const removedKeys = new Set<string>();
  const changedKeysB = new Set<string>();
  for (const [keys] of inputs.changedB)
    for (const k of keys.split(`, `))
      changedKeysB.add(k);
  for (const [keys] of inputs.changedA)
    for (const k of keys.split(`, `))
      if (!changedKeysB.has(k))
        removedKeys.add(k);
  const changedLocatorsB = new Set<string>();
  const entryByLocatorB = new Map<string, string>();
  for (const [, start] of inputs.changedB) {
    const text = entryAt(inputs.lockB, start);
    const m = /\n {2}resolution: "((?:[^"\\]|\\.)*)"/.exec(text);
    if (m) {
      changedLocatorsB.add(m[1]);
      entryByLocatorB.set(m[1], text);
    }
  }
  // packages of tree A's graph that are prepared again for a changed name (their lockfile entry at B, by resolution)
  let byResolutionB: Map<string, string> | null = null;
  const entryOfResolutionB = (resolution: string) => {
    if (byResolutionB === null) {
      byResolutionB = new Map();
      const buf = inputs.lockB;
      let at = 0;
      while (at < buf.length) {
        let end = buf.indexOf(`\n\n`, at);
        if (end < 0)
          end = buf.length;
        const text = buf.toString(`utf8`, at, end);
        const m = /\n {2}resolution: "((?:[^"\\]|\\.)*)"/.exec(text);
        if (m && !byResolutionB.has(m[1]))
          byResolutionB.set(m[1], text);
        at = end + 2;
      }
    }
    return byResolutionB.get(resolution) ?? null;
  };
  const hasChangedName = (pkg: Package) => {
    if (changedNames.size === 0)
      return false;
    for (const d of pkg.dependencies.values())
      if (changedNames.has(structUtils.stringifyIdent(d)))
        return true;
    return false;
  };
  let renamed = 0;
  for (const pkg of base.packages.values()) {
    if (pkg.reference.startsWith(`workspace:`) || !hasChangedName(pkg))
      continue;
    const s = structUtils.stringifyLocator(pkg);
    if (changedLocatorsB.has(s))
      continue;
    const text = entryOfResolutionB(s);
    if (text === null)
      continue;
    changedLocatorsB.add(s);
    entryByLocatorB.set(s, text);
    renamed++;
  }
  counts.isEntriesForNames = renamed;

  // A's side of every changed entry must prepare back to A's package (same code, A's project)
  let checkedA = 0;
  for (const [, start] of inputs.changedA) {
    const text = entryAt(inputs.lockA, start);
    // a workspace's entry is not what Yarn prepares it from (its manifest is: below)
    if (/\n {2}resolution: "[^"]*@workspace:/.test(text))
      continue;
    const {pkg} = originalOfEntry(text, defaultLanguageName);
    const prepared = base.packages.get(pkg.locatorHash);
    if (!prepared)
      continue;
    const again = await Project.prototype.preparePackage.call(stubA, pkg, {resolver, resolveOptions: optsA});
    if (pkgKey(again) !== pkgKey(prepared))
      throw new InstallStateGuard(`${structUtils.stringifyLocator(pkg)}: its lockfile entry at A does not prepare back to tree A's package${firstDifference(again, prepared)}`);
    checkedA++;
  }
  counts.isEntriesCheckedA = checkedA;
  lap(`isCheckEntriesAMs`);

  // workspaces: B's set, in Yarn's order (AFM sorts them by folder)
  const restPaths = [...inputs.workspacesB.keys()].filter(p => p !== ``).sort((x, y) => x < y ? -1 : x > y ? 1 : 0);
  const order = [``, ...restPaths];
  const wsLocatorsB = new Set<LocatorHash>();
  const workspaces = order.map(p => {
    const name = inputs.workspacesB.get(p)!;
    const {locator, descriptor} = anchoredOf(name, p);
    wsLocatorsB.add(locator.locatorHash);
    return {relativeCwd: p || `.`, anchoredLocator: locator, anchoredDescriptor: descriptor, name, path: p};
  });
  const wsPathOfLocator = new Map<string, string>(workspaces.map(w => [w.anchoredLocator.locatorHash, w.path]));
  const preparedWs = new Map<LocatorHash, Package>();
  // the prepared workspaces: whether B's manifest has lifecycle scripts (the others keep tree A's)
  const wsScriptedB = new Map<LocatorHash, boolean>();
  let wsPrepared = 0;
  let wsCheckedA = 0;
  for (const w of workspaces) {
    const atA = base.packages.get(w.anchoredLocator.locatorHash);
    const clsA = inputs.classA ? inputs.classA(w.path) ?? null : null;
    const clsB = inputs.classB ? inputs.classB(w.path) : null;
    let again = !atA || inputs.changedManifests.has(w.path) || clsA !== clsB || hasChangedName(atA);
    // a `root:` range of a name its product's or the root's manifest changed
    let rootUser = false;
    if (!again && rootSources.size > 0 && clsB !== `cleared`) {
      const product = w.path.split(`/`)[0];
      const names = [...rootSources.get(product) ?? [], ...rootSources.get(``) ?? []];
      if (names.length > 0) {
        const raw = inputs.rawAt(w.path, `b`) ?? {};
        rootUser = names.some(n => [raw.dependencies?.[n], raw.devDependencies?.[n]].some(r => typeof r === `string` && r.startsWith(`root:`)));
        again = rootUser;
      }
    }
    if (!again)
      continue;
    const rawB = inputs.rawAt(w.path, `b`);
    if (!rawB)
      throw new InstallStateGuard(`no manifest for workspace ${w.path || `.`} at B`);
    // (a `root:` range of a name B's product or root manifest changed reads B's manifest from disk on A's side too:
    // not checked)
    if (atA && !rootUser) {
      const rawA = inputs.rawAt(w.path, `a`);
      const product = w.path.split(`/`)[0];
      const names = [...rootSources.get(product) ?? [], ...rootSources.get(``) ?? []];
      const readsChanged = rawA && names.some(n => [rawA.dependencies?.[n], rawA.devDependencies?.[n]].some(r => typeof r === `string` && r.startsWith(`root:`)));
      if (readsChanged)
        counts.isWorkspacesUncheckedRoot = (counts.isWorkspacesUncheckedRoot ?? 0) + 1;
      if (rawA && !readsChanged) {
        const again = await prepareWorkspace(stubA, resolver, optsA, w.name, w.path, rawA, clsA);
        if (pkgKey(again) !== pkgKey(atA))
          throw new InstallStateGuard(`workspace ${w.path || `.`}: its manifest at A does not prepare back to tree A's package${firstDifference(again, atA)}`);
        wsCheckedA++;
      }
    }
    preparedWs.set(w.anchoredLocator.locatorHash, await prepareWorkspace(stubB, resolver, optsB, w.name, w.path, rawB, clsB, wsScriptedB));
    wsPrepared++;
  }
  counts.isWorkspacesPrepared = wsPrepared;
  counts.isWorkspacesCheckedA = wsCheckedA;
  lap(`isWorkspacesMs`);

  // B's graph, from B's workspaces as Project.resolveEverything walks it: every dependency's resolution (tree A's when
  // its lockfile keys did not change, else B's lockfile), every package (A's prepared one unless its entry changed or
  // it is new to the graph), the resolution dependencies of the descriptors that have some (patches)
  const allDescriptors = new Map<DescriptorHash, Descriptor>();
  const allResolutions = new Map<DescriptorHash, LocatorHash>();
  const allPackages = new Map<LocatorHash, Package>();
  const resolutionDependencies = new Set<LocatorHash>();
  const topLocator = stubB.topLevelWorkspace.anchoredLocator;
  let entriesPrepared = 0;
  let reused = 0;
  // locators B's lockfile gives that tree A's graph does not hold
  const newLocators = new Map<LocatorHash, string>();
  const packageOf = async (locatorHash: LocatorHash): Promise<Package> => {
    const known = allPackages.get(locatorHash);
    if (known)
      return known;
    let pkg = preparedWs.get(locatorHash);
    if (!pkg) {
      const a = base.packages.get(locatorHash);
      const s = a ? structUtils.stringifyLocator(a) : newLocators.get(locatorHash);
      if (s === undefined)
        throw new InstallStateGuard(`a resolution of B's graph is unknown`);
      if (a && (wsLocatorsB.has(locatorHash) || !changedLocatorsB.has(s))) {
        pkg = a;
        reused++;
      } else {
        if (wsLocatorsB.has(locatorHash))
          throw new InstallStateGuard(`workspace ${s} is not in tree A's graph`);
        const text = entryByLocatorB.get(s);
        if (text === undefined)
          throw new InstallStateGuard(`${s}: no lockfile entry at B`);
        const {pkg: original} = originalOfEntry(text, defaultLanguageName);
        pkg = await Project.prototype.preparePackage.call(stubB, original, {resolver, resolveOptions: optsB}) as Package;
        entriesPrepared++;
      }
    }
    allPackages.set(locatorHash, pkg);
    return pkg;
  };
  // WorkspaceResolver.getCandidates: a `workspace:` range is the workspace of that name, whatever B's lockfile lists
  const wsByIdent = new Map<IdentHash, LocatorHash>(workspaces.map(w => [w.anchoredLocator.identHash, w.anchoredLocator.locatorHash]));
  const wsByPath = new Map<string, LocatorHash>(workspaces.map(w => [w.path, w.anchoredLocator.locatorHash]));
  const resolutionOf = (descriptor: Descriptor): LocatorHash => {
    const s = structUtils.stringifyDescriptor(descriptor);
    if (descriptor.range.startsWith(`workspace:`)) {
      // Project.tryWorkspaceByDescriptor: a path is the workspace at that folder, else the one of that name
      const specifier = descriptor.range.slice(`workspace:`.length);
      let w: LocatorHash | undefined;
      if (specifier !== `^` && specifier !== `~` && specifier !== `*` && !semverUtils.validRange(specifier)) {
        const rel = ppath.relative(PortablePath.root, ppath.resolve(PortablePath.root, specifier as PortablePath));
        w = wsByPath.get(rel === `.` ? `` : rel);
      } else {
        w = wsByIdent.get(descriptor.identHash);
      }
      if (w === undefined)
        throw new InstallStateGuard(`${s}: no such workspace at B`);
      return w;
    }
    if (!changedKeysB.has(s) && !removedKeys.has(s)) {
      const r = base.resolutions.get(descriptor.descriptorHash);
      if (r !== undefined)
        return r;
    }
    const text = inputs.entryTextB(s);
    if (text === null)
      throw new InstallStateGuard(`${s}: not in B's lockfile (Yarn would resolve it)`);
    const m = /\n {2}resolution: "((?:[^"\\]|\\.)*)"/.exec(text);
    if (!m)
      throw new InstallStateGuard(`${s}: B's entry has no resolution`);
    const locator = structUtils.parseLocator(m[1], true);
    if (!base.packages.has(locator.locatorHash))
      newLocators.set(locator.locatorHash, m[1]);
    if (!entryByLocatorB.has(m[1]))
      entryByLocatorB.set(m[1], text);
    return locator.locatorHash;
  };
  const wsByDescriptor = new Map(workspaces.map(w => [w.anchoredDescriptor.descriptorHash, w]));
  const queue: Array<Descriptor> = workspaces.map(w => w.anchoredDescriptor);
  const seen = new Set<DescriptorHash>();
  while (queue.length > 0) {
    const descriptor = queue.pop()!;
    if (seen.has(descriptor.descriptorHash))
      continue;
    seen.add(descriptor.descriptorHash);
    allDescriptors.set(descriptor.descriptorHash, descriptor);
    let locatorHash: LocatorHash;
    const ws = wsByDescriptor.get(descriptor.descriptorHash);
    if (ws) {
      locatorHash = ws.anchoredLocator.locatorHash;
    } else {
      // Yarn's resolution dependencies (a patch's source): resolved too, and kept out of the optional builds
      if (!descriptor.range.startsWith(`npm:`) && !descriptor.range.startsWith(`workspace:`)) {
        let deps: Record<string, Descriptor>;
        try {
          deps = resolver.getResolutionDependencies(descriptor, optsB);
        } catch (error) {
          throw new InstallStateGuard(`${structUtils.stringifyDescriptor(descriptor)}: ${error.message}`);
        }
        for (const dep of Object.values<Descriptor>(deps)) {
          const bound = resolver.bindDescriptor(dep, topLocator, optsB);
          resolutionDependencies.add(resolutionOf(bound));
          queue.push(bound);
        }
      }
      locatorHash = resolutionOf(descriptor);
    }
    allResolutions.set(descriptor.descriptorHash, locatorHash);
    const pkg = await packageOf(locatorHash);
    for (const d of pkg.dependencies.values())
      if (!seen.has(d.descriptorHash))
        queue.push(d);
  }
  counts.isEntriesPrepared = entriesPrepared;
  counts.isPackagesReused = reused;
  counts.isPackagesB = allPackages.size;
  lap(`isGraphBMs`);

  // 3. Yarn's peer pass and the rest of its resolution
  const stubProject: any = {
    configuration,
    workspaces,
    tryWorkspaceByLocator: (l: Locator) => wsPathOfLocator.has(l.locatorHash) ? {} : null,
  };
  const resolved = completeResolution({
    project: stubProject,
    report,
    volatileDescriptors: new Set(),
    resolutionDependencies,
    allDescriptors,
    allResolutions,
    allPackages,
    currentArchitecture: (require(`@yarnpkg/core`).nodeUtils).getArchitectureSet(),
    supportedArchitectures: configuration.getSupportedArchitectures(),
  });
  lap(`isPeerPassMs`);
  return {
    configuration,
    storedDescriptors: allDescriptors,
    storedResolutions: allResolutions,
    storedPackages: allPackages,
    accessibleLocators: resolved.accessibleLocators,
    optionalBuilds: resolved.optionalBuilds,
    conditionalLocators: resolved.conditionalLocators,
    disabledLocators: resolved.disabledLocators,
    lockFileChecksum: makeLockfileChecksum(inputs.lockB.toString(`utf8`)),
    wsPathOfLocator,
    wsScriptedB,
  };
}

/** Project.linkEverything's base hash of a package (its dependency tree's locators) */
function makeBaseHash(packages: Map<LocatorHash, Package>, resolutions: Map<DescriptorHash, LocatorHash>) {
  const memo = new Map<LocatorHash, string>();
  const baseHash = (locatorHash: LocatorHash): string => {
    let hash = memo.get(locatorHash);
    if (hash !== undefined)
      return hash;
    const pkg = packages.get(locatorHash);
    if (!pkg)
      throw new InstallStateGuard(`build hash: a package is missing`);
    const builder = crypto.createHash(`sha512`);
    builder.update(locatorHash);
    memo.set(locatorHash, `<recursive>`);
    for (const d of pkg.dependencies.values()) {
      const r = resolutions.get(d.descriptorHash);
      if (r === undefined)
        throw new InstallStateGuard(`build hash: a resolution is missing`);
      builder.update(baseHash(r));
    }
    hash = builder.digest(`hex`);
    memo.set(locatorHash, hash);
    return hash;
  };
  return baseHash;
}

export type BuildPlace = {
  /** absolute folders of a package (physical locator string) at A and at B, in no particular order */
  foldersA: (physical: string) => Array<string>;
  foldersB: (physical: string) => Array<string>;
  /** absolute folder of a workspace (its path, '' for the root) */
  workspaceCwd: (path: string) => string;
  /** physical locators the delta builds again (package builds, and `<name>@workspace:<path>` for workspace scripts) */
  rebuilt: Set<string>;
  /** whether B's dependenciesMeta has the package `built: true` */
  builtB: (physical: string) => boolean;
  /** read after the write: whether the package in this folder has build scripts (lifecycle scripts or binding.gyp;
   * null when it has no manifest) */
  buildScriptsAt: (folder: string) => boolean | null;
};

const MAX_ORDER_SEARCH = 6;

/**
 * @yarnpkg/nm buildLocatorMap's order of a package's locations: "depth first", by `split(ppath.delimiter)`, which is
 * `:` (so every path has the same "depth"), then descending by string
 */
export const nmLocationOrder = (locations: Array<string>) => [...locations].sort((x, y) => x === y ? 0 : y > x ? 1 : -1);

/** the order of `locations` that gives `want` (nmLocationOrder first, then any other, to tell it apart) */
function findOrder(locations: Array<string>, test: (ordered: Array<string>) => boolean): {order: Array<string>, sorted: boolean} | null {
  const sorted = nmLocationOrder(locations);
  if (test(sorted))
    return {order: sorted, sorted: true};
  if (locations.length > MAX_ORDER_SEARCH)
    return null;
  const permute = (rest: Array<string>, acc: Array<string>): Array<string> | null => {
    if (rest.length === 0)
      return test(acc) ? acc : null;
    for (let k = 0; k < rest.length; k++) {
      const r = permute([...rest.slice(0, k), ...rest.slice(k + 1)], [...acc, rest[k]]);
      if (r)
        return r;
    }
    return null;
  };
  const order = permute(sorted, []);
  return order ? {order, sorted: false} : null;
}

/**
 * 4. The build state at B (Project.linkEverything: storedBuildState is the build hash of every package built, keyed
 * by the linker's locator; skippedBuilds the packages with build scripts it skips). Tree A's entries move to B's
 * locator of the same physical package with B's hash, which must reproduce A's own hash at A (else this does not
 * model them); a hash that changes must be of a package the delta builds again. Packages new at B get theirs
 */
export function buildStateAtB(fieldsA: Fields, b: {storedPackages: Map<LocatorHash, Package>, storedResolutions: Map<DescriptorHash, LocatorHash>, accessibleLocators: Set<LocatorHash>, wsPathOfLocator: Map<string, string>, wsScriptedB: Map<LocatorHash, boolean>}, place: BuildPlace, counts: Record<string, number>): {storedBuildState: Map<LocatorHash, string>, skippedBuilds: Set<LocatorHash>, newToCheck: Array<{folder: string, insts: Array<Package>}>} {
  const hashA = makeBaseHash(fieldsA.storedPackages, fieldsA.storedResolutions);
  const hashB = makeBaseHash(b.storedPackages, b.storedResolutions);
  // no AFM plugin has a globalHashGeneration hook (else Yarn adds `\0` and its data)
  const globalHash = crypto.createHash(`sha512`).update(process.versions.node).digest(`hex`);
  const buildHash = (base: string, locations: Array<string>) => {
    const builder = crypto.createHash(`sha512`);
    builder.update(globalHash);
    builder.update(base);
    for (const l of locations)
      builder.update(l);
    return builder.digest(`hex`);
  };
  const physOf = (p: Package) => devirtLocatorString(structUtils.stringifyLocator(p));
  const wsPathOf = (p: Package) => p.reference.startsWith(`workspace:`) ? (p.reference.slice(`workspace:`.length) === `.` ? `` : p.reference.slice(`workspace:`.length)) : null;
  // B's accessible locators by physical package
  const atB = new Map<string, Array<Package>>();
  for (const h of b.accessibleLocators) {
    const p = b.storedPackages.get(h)!;
    const phys = physOf(p);
    let l = atB.get(phys);
    if (!l)
      atB.set(phys, l = []);
    l.push(p);
  }
  const physA = new Set<string>();
  for (const h of fieldsA.accessibleLocators) {
    const p = fieldsA.storedPackages.get(h);
    if (p)
      physA.add(physOf(p));
  }
  const sameSet = (x: Array<string>, y: Array<string>) => x.length === y.length && x.every(v => y.includes(v));
  const storedBuildState = new Map<LocatorHash, string>();
  const skippedBuilds = new Set<LocatorHash>();
  const done = new Set<string>();
  let moved = 0;
  let unchanged = 0;
  let sortedA = 0;
  let otherA = 0;
  let guessed = 0;
  const one = (phys: string, what: string) => {
    const insts = atB.get(phys) ?? [];
    if (insts.length > 1)
      throw new InstallStateGuard(`${phys}: ${what}, with ${insts.length} instances at B`);
    return insts[0] ?? null;
  };
  for (const [h, stored] of fieldsA.storedBuildState) {
    const pa = fieldsA.storedPackages.get(h);
    if (!pa)
      continue;
    const phys = physOf(pa);
    const ws = wsPathOf(pa);
    const locsA = ws !== null ? [place.workspaceCwd(ws)] : place.foldersA(phys);
    const found = findOrder(locsA, l => buildHash(hashA(h), l) === stored);
    if (!found)
      throw new InstallStateGuard(`${phys}: tree A's build hash is not reproduced (${locsA.length} folders)`);
    if (locsA.length > 1) {
      if (found.sorted)
        sortedA++;
      else
        otherA++;
    }
    done.add(phys);
    const pb = one(phys, `built`);
    if (pb === null)
      continue;
    if (ws !== null && b.wsScriptedB.get(pb.locatorHash) === false)
      continue;
    const foldersB = ws !== null ? [place.workspaceCwd(ws)] : place.foldersB(phys);
    if (foldersB.length === 0)
      continue;
    let locsB: Array<string>;
    if (sameSet(foldersB, locsA)) {
      locsB = found.order;
    } else {
      locsB = nmLocationOrder(foldersB);
    }
    const next = buildHash(hashB(pb.locatorHash), locsB);
    if (next === stored)
      unchanged++;
    else if (!place.rebuilt.has(phys))
      throw new InstallStateGuard(`${phys}: its build hash changes at B and the delta does not build it`);
    storedBuildState.set(pb.locatorHash, next);
    moved++;
  }
  // built at B and not at A: a package that turns `built: true` or is new, a workspace that gets lifecycle scripts
  let added = 0;
  const addBuilt = (phys: string, locs: Array<string>) => {
    const pb = one(phys, `built`);
    if (pb === null || locs.length === 0)
      return;
    if (!place.rebuilt.has(phys))
      throw new InstallStateGuard(`${phys}: Yarn builds it at B and the delta does not`);
    const ordered = nmLocationOrder(locs);
    storedBuildState.set(pb.locatorHash, buildHash(hashB(pb.locatorHash), ordered));
    done.add(phys);
    added++;
  };
  for (const [lh, scripted] of b.wsScriptedB) {
    if (!scripted)
      continue;
    const p = b.storedPackages.get(lh);
    if (!p || done.has(physOf(p)))
      continue;
    addBuilt(physOf(p), [place.workspaceCwd(b.wsPathOfLocator.get(lh) ?? ``)]);
  }
  for (const phys of place.rebuilt)
    if (!done.has(phys) && !phys.includes(`@workspace:`))
      addBuilt(phys, place.foldersB(phys));
  // skipped: the linker's records, so only the instances its tree holds (not every instance Yarn's resolution has).
  // Tree A's that B keeps, and the instances new at B of a physical package tree A skips (assumed in the tree)
  const skippedPhysA = new Set<string>();
  for (const h of fieldsA.skippedBuilds) {
    const pa = fieldsA.storedPackages.get(h);
    if (!pa)
      continue;
    skippedPhysA.add(physOf(pa));
    if (b.accessibleLocators.has(h))
      skippedBuilds.add(h);
  }
  let skippedNewInstances = 0;
  for (const phys of skippedPhysA) {
    for (const pb of atB.get(phys) ?? []) {
      if (!fieldsA.accessibleLocators.has(pb.locatorHash) && !skippedBuilds.has(pb.locatorHash)) {
        skippedBuilds.add(pb.locatorHash);
        skippedNewInstances++;
      }
    }
  }
  counts.isSkippedNewInstances = skippedNewInstances;
  // packages new at B: whether the linker skips their build is read from their folder once it is written
  // (finishInstallStateAtB). One `built: true` the delta does not build stops here, before the write (its build
  // scripts are not known yet; every new built package with folders is in the delta's builds, so this does not come
  // up)
  let newChecked = 0;
  const newToCheck: Array<{folder: string, insts: Array<Package>}> = [];
  for (const [phys, insts] of atB) {
    if (physA.has(phys) || done.has(phys) || insts[0].reference.startsWith(`workspace:`))
      continue;
    const folders = place.foldersB(phys);
    if (folders.length === 0)
      continue;
    newChecked++;
    if (place.builtB(phys))
      throw new InstallStateGuard(`${phys}: new at B, built, and the delta does not build it`);
    newToCheck.push({folder: folders[0], insts});
  }
  counts.isBuildStateMoved = moved;
  counts.isBuildStateUnchanged = unchanged;
  counts.isBuildStateAdded = added;
  counts.isBuildOrderSortedA = sortedA;
  counts.isBuildOrderOtherA = otherA;
  counts.isBuildOrderGuessedB = guessed;
  counts.isBuildNewChecked = newChecked;
  counts.isSkippedBuilds = skippedBuilds.size;
  return {storedBuildState, skippedBuilds, newToCheck};
}

/**
 * 5. The node_modules linker's data: its package store (NodeModulesInstaller.installPackage keeps the build scripts
 * and bins of every hard package it installs, and never drops one) gets B's new packages, from their folder; the
 * hash of node_modules/.yarn-state.yml is the file's as the delta left it; the bin targets that were missing stay
 * tree A's (not known here)
 */
function nmCustomDataAtB(cwd: string, fieldsA: Fields, b: {storedPackages: Map<LocatorHash, Package>, accessibleLocators: Set<LocatorHash>, disabledLocators: Set<LocatorHash>}, storeFolder: ((physical: string) => string | null) | null, counts: Record<string, number>) {
  const out = new Map(fieldsA.linkersCustomData);
  const key = new NodeModulesLinker().getCustomDataKey();
  const prev: any = out.get(key);
  if (!prev)
    return out;
  const store = new Map<LocatorHash, any>(prev.store ?? []);
  let added = 0;
  let missing = 0;
  if (storeFolder) {
    const byPhys = new Map<string, any>();
    for (const h of b.accessibleLocators) {
      if (store.has(h))
        continue;
      const pkg = b.storedPackages.get(h)!;
      if (pkg.linkType !== `HARD`)
        continue;
      // a disabled package (another platform's) is fetched as Cache's mock: a manifest with its name and `mocked`
      if (b.disabledLocators.has(h)) {
        store.set(h, makeCustomPackageData(Manifest.fromText(JSON.stringify({name: structUtils.stringifyIdent(pkg), mocked: true})), false));
        added++;
        continue;
      }
      const phys = devirtLocatorString(structUtils.stringifyLocator(pkg));
      let data = byPhys.get(phys);
      if (data === undefined) {
        const folder = storeFolder(phys);
        let text: string | null = null;
        if (folder !== null) {
          try {
            text = fs.readFileSync(`${folder}/package.json`, `utf8`);
          } catch {}
        }
        data = text === null ? null : makeCustomPackageData(Manifest.fromText(text), fs.existsSync(`${folder}/binding.gyp`));
        byPhys.set(phys, data);
      }
      if (data === null) {
        missing++;
        continue;
      }
      store.set(h, data);
      added++;
    }
  }
  let stateFileHash: string | null = null;
  try {
    stateFileHash = crypto.createHash(`sha1`).update(fs.readFileSync(`${cwd}/node_modules/.yarn-state.yml`)).digest(`hex`);
  } catch {}
  out.set(key, {...prev, store, stateFileHash});
  counts.isStoreAdded = added;
  counts.isStoreMissing = missing;
  return out;
}

/** Two states' fields, compared as Yarn reads them (Maps and Sets by content, packages field by field) */
export function compareFields(x: Partial<Fields>, y: Partial<Fields>, fields: Array<keyof Fields>) {
  const out: Record<string, {onlyX: number, onlyY: number, differ: number, sample: Array<string>}> = {};
  const norm = (v: any): string => {
    if (v === null || v === undefined)
      return JSON.stringify(v ?? null);
    if (v instanceof Map)
      return JSON.stringify([...v].map(([k, w]) => [k, norm(w)]).sort());
    if (v instanceof Set)
      return JSON.stringify([...v].map(norm).sort());
    if (typeof v === `object`) {
      if (`locatorHash` in v && `dependencies` in v)
        return pkgKey(v);
      return JSON.stringify(Object.keys(v).sort().map(k => [k, norm(v[k])]));
    }
    return JSON.stringify(v);
  };
  const nameOf = (v: any) => v && typeof v === `object` && `name` in v ? `${v.scope ? `@${v.scope}/` : ``}${v.name}@${v.reference ?? v.range}` : String(v).slice(0, 40);
  for (const f of fields) {
    const a: any = x[f];
    const b: any = y[f];
    const r = {onlyX: 0, onlyY: 0, differ: 0, sample: [] as Array<string>};
    if (a instanceof Map && b instanceof Map) {
      for (const [k, v] of a) {
        if (!b.has(k)) {
          r.onlyX++;
          if (r.sample.length < 5)
            r.sample.push(`-${nameOf(v) ?? k}`);
        } else if (norm(v) !== norm(b.get(k))) {
          r.differ++;
          if (r.sample.length < 5) {
            r.sample.push(`~${nameOf(v)}`);
          }
        }
      }
      for (const [k, v] of b) {
        if (!a.has(k)) {
          r.onlyY++;
          if (r.sample.length < 5)
            r.sample.push(`+${nameOf(v)}`);
        }
      }
    } else if (a instanceof Set && b instanceof Set) {
      for (const k of a)
        if (!b.has(k))
          r.onlyX++;
      for (const k of b)
        if (!a.has(k))
          r.onlyY++;
    } else if (norm(a) !== norm(b)) {
      r.differ = 1;
      r.sample.push(`${norm(a).slice(0, 80)} vs ${norm(b).slice(0, 80)}`);
    }
    out[f] = r;
  }
  return out;
}

export const RESOLUTION_FIELDS: Array<keyof Fields> = [`accessibleLocators`, `conditionalLocators`, `disabledLocators`, `optionalBuilds`, `storedDescriptors`, `storedResolutions`, `storedPackages`, `lockFileChecksum`];
export const ALL_FIELDS: Array<keyof Fields> = [`linkersCustomData`, ...RESOLUTION_FIELDS, `skippedBuilds`, `storedBuildState`, `storedUpToDateKey`];

/** B's install state as computed before the write, finished after it (finishInstallStateAtB) */
export type PendingInstallState = {
  inputs: InstallStateInputs;
  place: BuildPlace | null;
  fieldsA: Fields;
  b: Awaited<ReturnType<typeof resolutionAtB>>;
  builds: ReturnType<typeof buildStateAtB>;
};

/**
 * 1 to 4, before the delta writes anything: B's resolution and build state from tree A's state (`read`). Throws an
 * InstallStateGuard when it cannot stand for Yarn's (the caller then takes the exact path)
 */
export async function installStateAtB(inputs: InstallStateInputs, place: BuildPlace | null, read: {fields: Fields} | null): Promise<PendingInstallState> {
  const {timings, counts} = inputs;
  const t0 = Date.now();
  try {
    if (read === null)
      throw new InstallStateGuard(`no install state at A`);
    const fieldsA = read.fields;
    const b = await resolutionAtB(inputs, fieldsA);
    const t = Date.now();
    const builds = place ? buildStateAtB(fieldsA, b, place, counts) : {storedBuildState: fieldsA.storedBuildState, skippedBuilds: fieldsA.skippedBuilds, newToCheck: []};
    timings.isBuildStateMs = Date.now() - t;
    return {inputs, place, fieldsA, b, builds};
  } finally {
    timings.installStateMs = Date.now() - t0;
  }
}

/**
 * 5 and the rest, after the write and the builds: the build scripts of packages new at B (read from their folders),
 * the linker's data, then the file. Nothing here stops; it returns B's fields as written
 */
export function finishInstallStateAtB(pending: PendingInstallState, {statePath, storeFolder}: {statePath: string | null, storeFolder?: (physical: string) => string | null}): Fields {
  const {inputs, place, fieldsA, b, builds} = pending;
  const {timings, counts} = inputs;
  const t0 = Date.now();
  let t = Date.now();
  const skippedBuilds = new Set(builds.skippedBuilds);
  for (const {folder, insts} of builds.newToCheck)
    if (place!.buildScriptsAt(folder) === true)
      for (const pb of insts)
        skippedBuilds.add(pb.locatorHash);
  counts.isSkippedBuilds = skippedBuilds.size;
  timings.isBuildStateLateMs = Date.now() - t;
  t = Date.now();
  const linkersCustomData = nmCustomDataAtB(inputs.cwd, fieldsA, b, storeFolder ?? null, counts);
  timings.isLinkerDataMs = Date.now() - t;
  const fieldsB: Fields = {
    linkersCustomData,
    accessibleLocators: b.accessibleLocators,
    conditionalLocators: b.conditionalLocators,
    disabledLocators: b.disabledLocators,
    optionalBuilds: b.optionalBuilds,
    storedDescriptors: b.storedDescriptors,
    storedResolutions: b.storedResolutions,
    storedPackages: b.storedPackages,
    lockFileChecksum: b.lockFileChecksum,
    skippedBuilds,
    storedBuildState: builds.storedBuildState,
    // what the next install starts from is only known to a normal install (every loaded module, every setting):
    // none, so it does not skip
    storedUpToDateKey: null,
  };
  t = Date.now();
  const bytes = serialiseInstallState(fieldsB);
  timings.isSerialiseMs = Date.now() - t;
  t = Date.now();
  if (statePath !== null) {
    const tmp = `${statePath}.delta-${process.pid}`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, statePath);
  }
  timings.isWriteMs = Date.now() - t;
  counts.isBytes = bytes.length;
  timings.installStateLateMs = Date.now() - t0;
  return fieldsB;
}
