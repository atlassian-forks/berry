// `install --delta`: the exact path.
//
// When the fast path cannot place B's tree itself (a guard), this runs what a normal install runs up to the
// link step, all of it Yarn's own code with B's configuration and plugins: AFM's root install command
// (`workspaces focus-recursive --mode trust-lockfile`) stopped right after its resolution step, then the
// node-modules linker's buildNodeModulesTree (buildPackageTree, hoist, populateNodeModulesTree). The result is
// compared with tree A as its install state lists it (node_modules/.yarn-state.yml); only the folders that differ
// are written, with the delta's writer. Then, as the linker does after writing: `.bin` links (createBinSymlinkMap,
// persistBinSymlinks), node_modules/.yarn-state.yml and .package-map.json, all from Yarn's own functions. Builds
// and workspace install scripts run where Yarn's build step would run them (a build hash that differs from the one
// tree A's install state recorded), through the fast path's runners.
//
// A normal install remains only where this cannot stand for one: no node-modules linker, an install state Yarn
// would not reuse (missing, newer version, other nmMode), a package the writer cannot write or fetch.

import {Project, structUtils, Manifest, scriptUtils, InstallOptions, LocatorHash, Locator, ThrowReport, StreamReport} from '@yarnpkg/core';
import {npath, ppath, xfs, PortablePath}                                                 from '@yarnpkg/fslib';
import {buildPackageTree, hoist, populateNodeModulesTree, buildLocatorMap, buildPackageMap} from '@yarnpkg/nm';
import {NodePackageMapType, jsInstallUtils}                                              from '@yarnpkg/plugin-pnp';
import {createHash}                                                                      from 'crypto';
import fs                                                                                from 'fs';
import {PassThrough}                                                                     from 'stream';

import {NodeModulesLinker, findInstallState, buildLocationTree, createBinSymlinkMap, persistBinSymlinks, writeInstallState, invalidateBinSymlinks, makeCustomPackageData, syncPreinstallStateWithDisk, removeDir} from '../NodeModulesLinker';
import {applyDelta, ApplyGuard, FolderChange}                                            from './apply';
import {buildPnpApi}                                                                     from './graph';
import {patchPrePeer, diffPrePeer, PrePeerRecord}                                        from './prepeer';
import {ruleHit}                                                                         from './rules';
import {StateReader}                                                                     from './state';
import {readInstallState}                                                                from './installState';

export class ExactGuard extends Error {}

type ExactPlan = {
  project: Project;
  opts: InstallOptions;
  tree: any;
  pnpApi: any;
  timings: Record<string, number>;
};

/** The exact path's hook: the root install command's resolution step is done; build Yarn's tree for B and stop */
export async function exactAfterResolution(project: Project, opts: InstallOptions) {
  const timings: Record<string, number> = {};
  let t = Date.now();
  const lap = (k: string) => {
    const n = Date.now();
    timings[k] = n - t;
    t = n;
  };
  const {pnpApi, hoistingLimitsByCwd, selfReferencesByCwd} = await buildPnpApi(project, {cache: (opts as any).cache ?? null, report: opts.report});
  lap(`exactPnpApiMs`);
  // NodeModulesLinker.finalizeInstall: buildNodeModulesTree, in its three steps to time them
  const options = {pnpifyFs: false, validateExternalSoftLinks: true, hoistingLimitsByCwd, project, selfReferencesByCwd};
  const {packageTree, hoistingLimits, errors} = buildPackageTree(pnpApi, options);
  lap(`exactPackageTreeMs`);
  if (errors.length > 0) {
    (globalThis as any).__nmDeltaExactPlan = {error: errors.map(e => e.text).join(`; `)};
    return;
  }
  const hoisted = hoist(packageTree, {hoistingLimits});
  lap(`exactHoistMs`);
  const tree = populateNodeModulesTree(pnpApi, hoisted, options);
  lap(`exactPopulateMs`);
  const plan: ExactPlan = {project, opts, tree, pnpApi, timings};
  (globalThis as any).__nmDeltaExactPlan = plan;
}

const devirtLocator = (l: string) => {
  const at = l.indexOf(`@`, 1);
  const ref = l.slice(at + 1);
  const hash = ref.indexOf(`#`);
  return ref.startsWith(`virtual:`) && hash >= 0 ? `${l.slice(0, at)}@${ref.slice(hash + 1)}` : l;
};

export type ExactScripts = {
  scripts: Array<{workspace: string, scripts: Array<string>, ran: boolean}>;
  scripted: Array<{name: string, cwd: string, ident: string, scripts: Array<string>, reach: Array<string>}>;
};

export type ExactBuild = {ident: string, locs: Set<string>, env: {packageLocation: string, version: string | null, binaries: Array<[string, string]>}};

/**
 * Runs the exact path. Throws ExactGuard (nothing written) when a normal install must run instead.
 */
export async function runExactPath({cwd, cli, apply, timings, counts, plugins, statePath, focusProducts = []}: {cwd: string, cli: any, apply: boolean, timings: Record<string, number>, counts: Record<string, number>, plugins: any, statePath?: string, focusProducts?: Array<string>}): Promise<{folders: Array<FolderChange>, applied: Record<string, number> | null, builds: Array<ExactBuild>, scripts: ExactScripts, finish: () => Promise<void>}> {
  if (!cli)
    throw new ExactGuard(`no command line to run the root install command in`);
  const t0 = Date.now();
  let t = t0;
  const lap = (k: string) => {
    const n = Date.now();
    timings[k] = n - t;
    t = n;
  };

  // 0. Tree A as the disk still holds it, read before B's resolution (14 s and more on AFM's focused installs):
  // a folder the state lists but the disk lacks rules the exact path out whatever B resolves to. Both functions
  // read only project.cwd; storedBuildState is touched only for a missing folder, which stops here. The
  // resolution step writes nothing under node_modules, so step 2 uses these results as they are.
  const stateCwd = npath.toPortablePath(cwd);
  const stateProject = {cwd: stateCwd, storedBuildState: new Map()} as unknown as Project;
  let prev = await findInstallState(stateProject);
  if (prev === null)
    throw new ExactGuard(`node_modules/.yarn-state.yml is missing or newer than this Yarn reads (Yarn installs everything again)`);
  // what persistNodeModulesWith starts from: the state as far as the disk still holds it (a `.bin` of a location
  // the state's location tree does not hold is not Yarn's to remove)
  let synced = syncPreinstallStateWithDisk(prev.locationTree, prev.binSymlinks, prev.mtimeMs, stateProject);
  // tree A below is the state's; Yarn diffs against what the disk still holds, and writes again a folder the state
  // lists but the disk lacks (an earlier fast run removed it, a script deleted it): never plan from a tree that is gone
  if (synced.somethingMissing)
    throw new ExactGuard(`the disk lacks folders .yarn-state.yml lists (Yarn would write them again)`);
  lap(`exactStateAMs`);

  // 1. Yarn's resolution of B (AFM's root install command, stopped after its resolution step)
  const out = new PassThrough();
  const chunks: Array<Buffer> = [];
  out.on(`data`, (c: Buffer) => chunks.push(c));
  // Project.install calls this hook after resolution while it is set (in-process: no nested install sees it)
  const prevHook = (globalThis as any).__yarnNmDeltaAfterResolution;
  (globalThis as any).__yarnNmDeltaAfterResolution = exactAfterResolution;
  delete (globalThis as any).__nmDeltaExactPlan;
  // the bake's prepared graph (format 8): Yarn's resolver and preparePackage run only for what it cannot vouch for
  let prePeer: PrePeerRecord | null = null;
  if (statePath && process.env.NM_DELTA_EXACT_PREPEER !== `0`) {
    const tr = Date.now();
    try {
      const state = new StateReader(statePath);
      prePeer = state.get<PrePeerRecord>(`\u0000prepeer`);
      state.close();
    } catch {}
    timings.exactPrePeerReadMs = Date.now() - tr;
  }
  const verify = process.env.NM_DELTA_EXACT_PREPEER === `verify`;
  let patched: any = null;
  if (prePeer !== null) {
    (globalThis as any).__yarnNmDeltaPrePeer = async ({project, resolver, resolveOptions}: any) => {
      const tp = Date.now();
      patched = await patchPrePeer(project, resolver, resolveOptions, prePeer!, counts);
      timings.exactPrePeerPatchMs = Date.now() - tp;
      // verify: Yarn's loop runs as well and the two graphs are compared before the peer pass
      return verify ? null : patched;
    };
    if (verify) {
      (globalThis as any).__yarnNmDeltaPrePeerCapture = async (maps: any) => {
        counts.prePeerVerifyDiffs = patched ? diffPrePeer(maps, patched) : -1;
      };
    }
  }
  let exitCode: number;
  try {
    exitCode = await cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`, ...focusProducts], {stdout: out, stderr: out});
  } finally {
    delete (globalThis as any).__yarnNmDeltaPrePeer;
    delete (globalThis as any).__yarnNmDeltaPrePeerCapture;
    if (typeof prevHook === `undefined`)
      delete (globalThis as any).__yarnNmDeltaAfterResolution;
    else
      (globalThis as any).__yarnNmDeltaAfterResolution = prevHook;
  }
  const plan = (globalThis as any).__nmDeltaExactPlan as ExactPlan | {error: string} | undefined;
  delete (globalThis as any).__nmDeltaExactPlan;
  const outText = () => Buffer.concat(chunks).toString(`utf8`).split(`\n`).filter(l => l.trim()).slice(-5).join(` | `);
  if (!plan)
    throw new ExactGuard(`the root install command stopped before its resolution step was done (exit code ${exitCode}: ${outText()})`);
  if (`error` in plan)
    throw new ExactGuard(`Yarn's package tree has errors: ${plan.error}`);
  Object.assign(timings, plan.timings);
  // Yarn's own timer of the resolution step (the rest of exactResolveMs is the configuration, project and command)
  const step = /Resolution step[\s\S]*?Completed in (?:(\d+)m )?(?:(\d+)s ?)?(?:(\d+)ms)?/.exec(Buffer.concat(chunks).toString(`utf8`));
  if (step)
    timings.exactYarnResolutionStepMs = (Number(step[1] ?? 0) * 60 + Number(step[2] ?? 0)) * 1000 + Number(step[3] ?? 0);
  timings.exactResolveMs = Date.now() - t - Object.values(plan.timings).reduce((a, b) => a + b, 0);
  t = Date.now();
  const {project, tree} = plan;
  const configuration = project.configuration;

  // 2. What Yarn's linker would reuse of tree A (NodeModulesLinker.finalizeInstall)
  if (configuration.get(`nodeLinker`) !== `node-modules`)
    throw new ExactGuard(`nodeLinker is ${configuration.get(`nodeLinker`)} at B`);
  // step 0's paths are joined to the cwd it was given; read again against B's project root should the two differ
  if (project.cwd !== stateCwd) {
    prev = await findInstallState(project);
    if (prev === null)
      throw new ExactGuard(`node_modules/.yarn-state.yml is missing or newer than this Yarn reads (Yarn installs everything again)`);
    synced = syncPreinstallStateWithDisk(prev.locationTree, prev.binSymlinks, prev.mtimeMs, project);
    if (synced.somethingMissing)
      throw new ExactGuard(`the disk lacks folders .yarn-state.yml lists (Yarn would write them again)`);
  }
  const nmMode = configuration.get(`nmMode`);
  if (prev.nmMode !== nmMode)
    throw new ExactGuard(`nmMode changes from ${prev.nmMode} to ${nmMode} (Yarn installs everything again)`);
  const locatorMap = buildLocatorMap(tree);
  lap(`exactLocatorMapMs`);

  // 3. Folder delta: every node_modules location whose package (virtual part aside) differs
  const rel = (p: PortablePath) => ppath.relative(project.cwd, p) as string;
  const layoutOf = (m: Map<string, {locations: Array<PortablePath>}>) => {
    const out = new Map<string, string>();
    for (const [locator, {locations}] of m)
      for (const l of locations)
        out.set(rel(l), devirtLocator(locator));
    return out;
  };
  const layoutA = layoutOf(prev.locatorMap);
  const layoutB = layoutOf(locatorMap);
  const folders: Array<FolderChange> = [];
  for (const f of [...new Set([...layoutA.keys(), ...layoutB.keys()])].sort()) {
    if (!f.includes(`node_modules/`))
      continue;
    const from = layoutA.get(f) ?? null;
    const to = layoutB.get(f) ?? null;
    if (from !== to)
      folders.push({folder: f, from, to});
  }
  counts.exactFolders = folders.length;
  counts.exactLocators = locatorMap.size;
  lap(`exactDiffMs`);
  if (!apply)
    return {folders, applied: null, builds: [], scripts: {scripts: [], scripted: []}, finish: async () => {}};

  // 4. Write the folders (the delta's writer; `.bin` below, as the linker does it)
  // persistNodeModulesWith's add list, from the state it read (synced.locatorLocations: a DFS of tree A's location
  // tree) and B's locator map. Per package, the first location in the state's order that keeps it is the copy every
  // new folder of it is hardlinked from; a package without one has its archive written into the first entry of the
  // add list: the locations that held another package, in the state's order, then the new ones, in the locator
  // map's order
  const copyOf = new Map<string, string>();
  const firstOf = new Map<string, string>();
  const inStateA = new Set<string>();
  for (const [prevLocator, locations] of synced.locatorLocations) {
    for (const l of locations) {
      const f = rel(l);
      inStateA.add(f);
      const to = layoutB.get(f);
      if (to === undefined || !f.includes(`node_modules/`))
        continue;
      if (to === devirtLocator(prevLocator)) {
        if (!copyOf.has(to))
          copyOf.set(to, f);
      } else if (!firstOf.has(to)) {
        firstOf.set(to, f);
      }
    }
  }
  for (const [locator, {locations}] of locatorMap) {
    const to = devirtLocator(locator);
    if (firstOf.has(to))
      continue;
    const f = locations.map(rel).find(f => f.includes(`node_modules/`) && !inStateA.has(f));
    if (f !== undefined) {
      firstOf.set(to, f);
    }
  }
  const ownNodeModules = new Set<string>();
  let applied: Record<string, number> | null = null;
  if (folders.length > 0) {
    try {
      applied = await applyDelta({
        cwd,
        folders,
        copyOf: ident => copyOf.get(ident) ?? null,
        firstOf: ident => firstOf.get(ident) ?? null,
        ownNodeModules,
        checksumOf: ident => project.storedChecksums.get(structUtils.parseLocator(ident).locatorHash) ?? null,
        resolutionOf: ident => ident,
        plugins,
        timings,
        skipBins: true,
      });
    } catch (error) {
      if (error instanceof ApplyGuard)
        throw new ExactGuard(`cannot apply: ${error.message}`);
      throw error;
    }
  }
  lap(`exactApplyMs`);

  // removeOutdatedDirs: a `node_modules` or `@scope` folder tree A has and B's tree does not goes whole (its `.bin`
  // too); the package folders themselves were the writer's
  const locationTree = buildLocationTree(locatorMap, {skipPrefix: project.cwd});
  const rootNm = ppath.join(project.cwd, `node_modules` as any);
  // A folder that held a package at A and is a link at B (a workspace, `link:` or `portal:`): the writer removed it
  // whole, nested node_modules too, before it made the link, as Yarn's removeOutdatedDirs and cleanNewDirs do before
  // its writes. This walk runs after the writes, so below that folder it would follow the new link and remove the
  // linked folder's own node_modules instead (case 0827-12+12h-c318: node_modules/@post-office/shared-contracts, npm
  // at A with a nested uuid, the new workspace post-office/packages/util/shared-contracts at B; the walk removed the
  // workspace's node_modules, uuid@npm:11.1.1's first location, so no folder of it got its `.bin/uuid` either)
  const softAtB = new Set<string>();
  for (const [, {locations, linkType}] of locatorMap)
    if (linkType === `SOFT`)
      for (const l of locations)
        softAtB.add(rel(l));
  const relinked = new Set(folders.filter(f => f.from !== null && f.to !== null && softAtB.has(f.folder)).map(f => ppath.join(project.cwd, f.folder as PortablePath)));
  let outdated = 0;
  const removeOutdated = async (location: PortablePath, prevNode: any, node: any) => {
    if (relinked.has(location)) {
      if (prevNode.children.size > 0)
        ruleHit(`exact-relinked-folder-kept`, rel(location));
      return;
    }
    if (!node) {
      const base = ppath.basename(location);
      if ((base === `node_modules` || base.startsWith(`@`)) && xfs.existsSync(location)) {
        outdated++;
        // an archive written above holds this folder itself: Yarn removed it before the write, which made it again
        const own = ownNodeModules.has(npath.fromPortablePath(location));
        await removeDir(location, {contentsOnly: location === rootNm || own, isWorkspaceDir: base === `node_modules` && synced.locationTree.has(ppath.dirname(location))});
      }
      return;
    }
    for (const [segment, prevChild] of prevNode.children)
      await removeOutdated(ppath.join(location, segment), prevChild, node.children.get(segment));
  };
  for (const [location, prevNode] of synced.locationTree) {
    const node = locationTree.get(location);
    for (const [segment, prevChild] of prevNode.children) {
      if (segment === `.`)
        continue;
      await removeOutdated(ppath.join(location, segment), prevChild, node ? node.children.get(segment) : node);
    }
  }
  counts.exactOutdatedDirs = outdated;
  lap(`exactOutdatedMs`);

  // 5. `.bin` links, node_modules/.yarn-state.yml and .package-map.json (NodeModulesLinker.persistNodeModulesWith)
  const manifests = new Map<string, Manifest | null>();
  const manifestAt = (location: PortablePath) => {
    let m = manifests.get(location);
    if (m === undefined) {
      let text: string | null = null;
      try {
        text = fs.readFileSync(npath.fromPortablePath(ppath.join(location, `package.json` as any)), `utf8`);
      } catch {}
      m = text === null ? null : Manifest.fromText(text);
      manifests.set(location, m);
    }
    return m;
  };
  const isLink = (locatorKey: string) => locatorMap.get(locatorKey)?.linkType === `SOFT`;
  const loadManifest = async (locatorKey: string, location: PortablePath) => {
    const locator = structUtils.parseLocator(locatorKey);
    const workspace = project.tryWorkspaceByLocator(locator);
    if (workspace)
      return makeCustomPackageData(workspace.manifest, false).manifest;
    return makeCustomPackageData(manifestAt(location) ?? new Manifest(), false).manifest;
  };
  const prevBins = synced.binSymlinks;
  const written = new Set<PortablePath>();
  for (const f of folders)
    if (f.to !== null)
      written.add(ppath.join(project.cwd, f.folder as PortablePath));
  invalidateBinSymlinks(prevBins, written);
  const missingBinTargets: Array<PortablePath> = [];
  const binSymlinks = await createBinSymlinkMap(locatorMap, locationTree, project.cwd, {loadManifest: loadManifest as any, missingBinTargets});
  lap(`exactBinMapMs`);
  await persistBinSymlinks(prevBins, binSymlinks, project.cwd, configuration.get(`winLinkType`), null);
  lap(`exactBinWriteMs`);
  const packageMap = buildPackageMap(tree, {
    basePath: ppath.join(project.cwd, `node_modules` as any),
    pnp: configuration.get(`nodePackageMapType`) === NodePackageMapType.STANDARD ? plan.pnpApi : null,
  });
  await xfs.mkdirPromise(ppath.join(project.cwd, `node_modules` as any), {recursive: true});
  await xfs.changeFilePromise(ppath.join(project.cwd, `node_modules/.package-map.json` as any), JSON.stringify(packageMap, null, 2), {automaticNewlines: true});
  await writeInstallState(project, locatorMap, binSymlinks, {value: nmMode}, {installChangedByUser: synced.installChangedByUser});
  lap(`exactStateWriteMs`);

  // 6. Yarn's build step: what has build directives at B and a build hash other than tree A's install recorded
  if (project.storedBuildState.size === 0)
    await project.restoreInstallState({restoreLinkersCustomData: false, restoreResolutions: false, restoreBuildState: true});
  counts.exactStoredBuilds = project.storedBuildState.size;
  const globalHashGenerator = createHash(`sha512`);
  globalHashGenerator.update(process.versions.node);
  await configuration.triggerHook(hooks => hooks.globalHashGeneration, project, (data: Buffer | string) => {
    globalHashGenerator.update(`\0`);
    globalHashGenerator.update(data);
  });
  const globalHash = globalHashGenerator.digest(`hex`);
  // Project.linkEverything getBaseHash / getBuildHash
  const packageHashMap = new Map<LocatorHash, string>();
  const getBaseHash = (locator: Locator): string => {
    let hash = packageHashMap.get(locator.locatorHash);
    if (typeof hash !== `undefined`)
      return hash;
    const pkg = project.storedPackages.get(locator.locatorHash);
    if (typeof pkg === `undefined`)
      throw new Error(`Assertion failed: The package should have been registered`);
    const builder = createHash(`sha512`);
    builder.update(locator.locatorHash);
    packageHashMap.set(locator.locatorHash, `<recursive>`);
    for (const descriptor of pkg.dependencies.values()) {
      const resolution = project.storedResolutions.get(descriptor.descriptorHash);
      if (typeof resolution === `undefined`)
        throw new Error(`Assertion failed: The resolution (${structUtils.stringifyDescriptor(descriptor)}) should have been registered`);
      const dependency = project.storedPackages.get(resolution);
      if (typeof dependency === `undefined`)
        throw new Error(`Assertion failed: The package should have been registered`);
      builder.update(getBaseHash(dependency));
    }
    hash = builder.digest(`hex`);
    packageHashMap.set(locator.locatorHash, hash);
    return hash;
  };
  const getBuildHash = (locator: Locator, buildLocations: Array<PortablePath>) => {
    const builder = createHash(`sha512`);
    builder.update(globalHash);
    builder.update(getBaseHash(locator));
    for (const location of buildLocations)
      builder.update(location);
    return builder.digest(`hex`);
  };
  const mustBuild = (locator: Locator, buildLocations: Array<PortablePath>) => project.storedBuildState.get(locator.locatorHash) !== getBuildHash(locator, buildLocations);

  const enableScripts = configuration.get(`enableScripts`);
  const builds: Array<ExactBuild> = [];
  const linkers = configuration.getLinkers();
  const linkerOptions = {project, report: new ThrowReport()};
  for (const [locatorKey, record] of locatorMap) {
    if (isLink(locatorKey) || record.linkType === `SOFT`)
      continue;
    const locator = structUtils.parseLocator(locatorKey);
    if (project.tryWorkspaceByLocator(locator))
      continue;
    const pkg = project.storedPackages.get(locator.locatorHash);
    if (!pkg)
      continue;
    const dependencyMeta = project.getDependencyMeta(structUtils.isVirtualLocator(pkg) ? structUtils.devirtualizeLocator(pkg) : pkg, pkg.version);
    // a package Yarn skips anyway (scripts disabled and not `built: true`) never needs its manifest read
    if (!enableScripts && !dependencyMeta.built)
      continue;
    const loc0 = npath.fromPortablePath(record.locations[0]);
    const manifest = manifestAt(record.locations[0]) ?? new Manifest();
    const request = jsInstallUtils.extractBuildRequest(pkg, makeCustomPackageData(manifest, fs.existsSync(`${loc0}/binding.gyp`)) as any, dependencyMeta, {configuration});
    if (!request || request.skipped)
      continue;
    if (!mustBuild(locator, record.locations))
      continue;
    const linker = linkers.find(l => l.supportsPackage(pkg, linkerOptions))!;
    const packageLocation = await linker.findPackageLocation(pkg, linkerOptions);
    const binaries = await scriptUtils.getPackageAccessibleBinaries(pkg, {project});
    builds.push({
      ident: locatorKey,
      locs: new Set(record.locations.map(l => rel(l))),
      env: {packageLocation: rel(packageLocation), version: pkg.version, binaries: [...binaries].map(([name, [, p]]) => [name, p] as [string, string])},
    });
  }
  counts.exactPackageBuilds = builds.reduce((n, b) => n + b.locs.size, 0);

  // workspaces: the core builds them (preinstall, install, postinstall), at their folder; virtual ones are not built
  const scripts: ExactScripts = {scripts: [], scripted: []};
  for (const workspace of project.workspaces) {
    const names = [`preinstall`, `install`, `postinstall`].filter(s => workspace.manifest.scripts.has(s));
    if (names.length === 0)
      continue;
    const reach = new Set<string>();
    const queue = [workspace.anchoredLocator.locatorHash];
    const seen = new Set(queue);
    while (queue.length > 0) {
      const pkg = project.storedPackages.get(queue.pop()!);
      if (!pkg)
        continue;
      for (const d of pkg.dependencies.values()) {
        const res = project.storedResolutions.get(d.descriptorHash);
        if (!res || seen.has(res))
          continue;
        seen.add(res);
        const dep = project.storedPackages.get(res);
        if (!dep)
          continue;
        reach.add(structUtils.stringifyLocator(structUtils.isVirtualLocator(dep) ? structUtils.devirtualizeLocator(dep) : dep));
        queue.push(res);
      }
    }
    const wsCwd = workspace.relativeCwd === `.` ? `` : workspace.relativeCwd;
    const entry = {name: structUtils.stringifyIdent(workspace.anchoredLocator), cwd: wsCwd, ident: structUtils.stringifyLocator(workspace.anchoredLocator), scripts: names, reach: [...reach]};
    scripts.scripted.push(entry);
    if (mustBuild(workspace.anchoredLocator, [workspace.cwd]))
      scripts.scripts.push({workspace: wsCwd || `.`, scripts: names, ran: false});
  }
  counts.exactWorkspaceScripts = scripts.scripts.length;
  lap(`exactBuildPlanMs`);
  timings.exactMs = Date.now() - t0;
  // Project.completeInstall, once the builds are done: validateProjectAfterInstall, then afterAllInstalled (B's
  // plugins, as a normal install at B runs them, side effects included)
  const finish = async () => {
    const tf = Date.now();
    const report = await StreamReport.start({configuration, stdout: out, includeFooter: false}, async report => {
      await (project as any).completeInstall({...plan.opts, report});
    });
    timings.exactCompleteInstallMs = Date.now() - tf;
    if (report.hasErrors())
      throw new Error(`the install's last steps (validateProjectAfterInstall, afterAllInstalled) failed: ${outText()}`);
    if (process.env.NM_DELTA_INSTALL_STATE !== `0`)
      await persistExactInstallState();
  };
  // The install state Yarn's install at B writes (Project.persistInstallStateFile): this project's resolution, the
  // build state of linkEverything (builds done: every build request's hash at B; the skipped ones), the node_modules
  // linker's data (its package store, the bin targets missing, the hash of the .yarn-state.yml just written)
  const persistExactInstallState = async () => {
    const ts = Date.now();
    const installStatePath = configuration.get(`installStatePath`);
    let fieldsA: any = null;
    try {
      fieldsA = readInstallState(npath.fromPortablePath(installStatePath))?.fields ?? null;
    } catch {}
    const nmKey = new NodeModulesLinker().getCustomDataKey();
    const linkersCustomData = new Map<string, any>(fieldsA?.linkersCustomData ?? []);
    const prevNm = linkersCustomData.get(nmKey);
    const store = new Map<LocatorHash, any>(prevNm?.store ?? []);
    let storeAdded = 0;
    const nextBState = new Map<LocatorHash, string>();
    const nextSkipped = new Set<LocatorHash>();
    for (const [locatorKey, record] of locatorMap) {
      if (isLink(locatorKey) || record.linkType === `SOFT`)
        continue;
      const locator = structUtils.parseLocator(locatorKey);
      if (project.tryWorkspaceByLocator(locator))
        continue;
      const pkg = project.storedPackages.get(locator.locatorHash);
      if (!pkg)
        continue;
      let data = store.get(pkg.locatorHash);
      if (data === undefined) {
        const loc0 = npath.fromPortablePath(record.locations[0]);
        data = makeCustomPackageData(manifestAt(record.locations[0]) ?? new Manifest(), fs.existsSync(`${loc0}/binding.gyp`));
        store.set(pkg.locatorHash, data);
        storeAdded++;
      }
      const dependencyMeta = project.getDependencyMeta(structUtils.isVirtualLocator(pkg) ? structUtils.devirtualizeLocator(pkg) : pkg, pkg.version);
      const request = jsInstallUtils.extractBuildRequest(pkg, data, dependencyMeta, {configuration});
      if (!request)
        continue;
      if (request.skipped)
        nextSkipped.add(locator.locatorHash);
      else
        nextBState.set(locator.locatorHash, getBuildHash(locator, record.locations));
    }
    for (const workspace of project.workspaces)
      if ([`preinstall`, `install`, `postinstall`].some(k => workspace.manifest.scripts.has(k)))
        nextBState.set(workspace.anchoredLocator.locatorHash, getBuildHash(workspace.anchoredLocator, [workspace.cwd]));
    // Yarn's link step hands the linker every accessible package (Project.linkEverything), and installPackage stores
    // the data of each hard one it has none for, before it checks the platform. So the store also holds packages no
    // node_modules folder gets: those for other platforms (Yarn reads the mock package Cache makes for a disabled
    // one, a manifest without bin or scripts) and instances the tree above does not list (the archive of their
    // package, as any other instance of it)
    const supported = configuration.getSupportedArchitectures();
    const byPhysical = new Map<string, PortablePath>();
    for (const [locatorKey, record] of locatorMap)
      if (!isLink(locatorKey) && record.linkType !== `SOFT` && !byPhysical.has(devirtLocator(locatorKey)))
        byPhysical.set(devirtLocator(locatorKey), record.locations[0]);
    let storeUnknown = 0;
    for (const locatorHash of project.accessibleLocators) {
      if (store.has(locatorHash))
        continue;
      const pkg = project.storedPackages.get(locatorHash);
      if (!pkg || pkg.linkType !== `HARD` || project.tryWorkspaceByLocator(pkg))
        continue;
      let data: any;
      if (!structUtils.isPackageCompatible(pkg, supported)) {
        data = makeCustomPackageData(new Manifest(), false);
      } else {
        const physical = structUtils.isVirtualLocator(pkg) ? structUtils.devirtualizeLocator(pkg) : pkg;
        data = store.get(physical.locatorHash);
        const location = byPhysical.get(structUtils.stringifyLocator(physical));
        if (data === undefined && location !== undefined) {
          data = makeCustomPackageData(manifestAt(location) ?? new Manifest(), fs.existsSync(`${npath.fromPortablePath(location)}/binding.gyp`));
        }
      }
      if (data === undefined) {
        // left to the next install, which reads it from the archive (a cache: only time is lost)
        storeUnknown++;
        continue;
      }
      store.set(locatorHash, data);
      storeAdded++;
    }
    counts.exactInstallStateStoreUnknown = storeUnknown;
    linkersCustomData.set(nmKey, {
      ...prevNm,
      store,
      missingBinTargets,
      stateFileHash: createHash(`sha1`).update(fs.readFileSync(npath.fromPortablePath(ppath.join(project.cwd, `node_modules/.yarn-state.yml` as any)))).digest(`hex`),
    });
    project.linkersCustomData = linkersCustomData;
    project.storedBuildState = nextBState;
    project.skippedBuilds = nextSkipped;
    project.storedUpToDateKey = null;
    await project.persistInstallStateFile();
    counts.exactInstallStateStoreAdded = storeAdded;
    counts.exactInstallStateBuilds = nextBState.size;
    counts.exactInstallStateSkipped = nextSkipped.size;
    timings.exactInstallStateMs = Date.now() - ts;
  };
  return {folders, applied, builds, scripts, finish};
}
