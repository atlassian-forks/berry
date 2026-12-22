// The bake for `install --delta`: the CI image build, and a developer machine after each install (treeState.ts).
//
// It runs AFM's real root install command (`workspaces focus-recursive`, which
// reshapes the project in memory: workspace peers cleared, singleton
// resolutions added) and stop it right after the resolution step through the
// `__yarnNmDeltaAfterResolution` hook in Project.install. Nothing is fetched,
// linked or persisted.

import {BaseCommand}                                from '@yarnpkg/cli';
import {Project, InstallOptions, Workspace}         from '@yarnpkg/core';
import {npath, ppath, xfs, PortablePath}            from '@yarnpkg/fslib';
import {parseSyml}                                  from '@yarnpkg/parsers';
import {Option}                                     from 'clipanion';

import {capturePrePeer, PrePeerRecord}             from './prepeer';
import {buildPnpApi, buildDeltaGraph}               from './graph';
import {bakedManifests}                          from './planner/manifests';
import {selfCheckGraph, GhostUse, hoisterIdentOf}   from './placer';
import {writeStateFile, ScriptedWorkspace, BakedBuild, BakedVirtual, StateFocus, StateReader} from './state';
import {yarnStateHash, headCommit, dirtyInputs, sameInputs, isApplying, takeBakeLock, releaseBakeLock, keptTree} from './treeState';
import fs                                         from 'fs';
import path                                       from 'path';
import {structUtils}                               from '@yarnpkg/core';
import {focusRecursiveUtils}                       from '@yarnpkg/plugin-workspace-tools';

const log = (msg: string) => process.stderr.write(`[nm-delta] ${msg}\n`);

// the bake's copy of Yarn's prepared graph before the peer pass (Project.resolveEverything calls the hook)
let bakedPrePeer: PrePeerRecord | null = null;
// the products a focused bake runs focus-recursive on (`nm-delta bake <product>`; none: the global bake)
let bakedFocusProducts: Array<string> = [];

/**
 * What `workspaces focus-recursive <product>` presents to Yarn at A: each workspace's class and the singleton
 * resolution it adds, worked out with the command's own rules (plugin-workspace-tools focusRecursive) and the
 * workspaces it always installs (`focusRecursiveAlwaysInclude`). Delta works the classes out again at B with the same
 * rules, from the products, their workspace patterns and the root's closure recorded here
 */
export function focusOf(project: Project, products: Array<string>): StateFocus | null {
  if (products.length === 0)
    return null;
  if (products.length !== 1)
    throw new Error(`nm-delta bake: a focused bake takes one product (got ${products.join(`, `)})`);
  const pathOf = (ws: Workspace) => ws.relativeCwd === `.` ? `` : ws.relativeCwd;
  const top = project.topLevelWorkspace;
  // the closure delta walks at B follows `workspace:` ranges only (getRecursiveWorkspaceDependencies also takes plain
  // ranges a workspace satisfies when workspaces are transparent)
  if (project.configuration.get(`enableTransparentWorkspaces`) !== false)
    throw new Error(`nm-delta bake: enableTransparentWorkspaces is on (a focused bake models it off)`);
  const globs: Record<string, Array<string>> = {};
  const wsByPath = new Map<string, Workspace>();
  for (const ws of project.workspaces) {
    wsByPath.set(pathOf(ws), ws);
    const patterns = ws.manifest.workspaceDefinitions.map(({pattern}) => pattern);
    if (patterns.length > 0)
      globs[pathOf(ws)] = patterns;
  }
  const closure = [...top.getRecursiveWorkspaceDependencies({dependencies: [`dependencies`]})].map(pathOf);
  const childrenOf = (p: string) => [...wsByPath.get(p)!.workspacesCwds].map(cwd => pathOf(project.getWorkspaceByCwd(cwd)));
  const names = [...new Set([...products, ...project.configuration.get(`focusRecursiveAlwaysInclude`)])];
  const productPaths: Record<string, string> = {};
  for (const n of names)
    productPaths[n] = pathOf(project.getWorkspaceByIdent(structUtils.parseIdent(n)));
  const classOf = focusRecursiveUtils.selectFocus(Object.values(productPaths), closure, focusRecursiveUtils.recursiveChildren(childrenOf));
  const classes: Record<string, focusRecursiveUtils.FocusClass> = {};
  for (const ws of project.workspaces)
    classes[pathOf(ws)] = classOf(pathOf(ws));
  const product = project.getWorkspaceByIdent(structUtils.parseIdent(products[0]));
  const singletons: Record<string, string | null> = {};
  for (const ws of project.workspaces) {
    if (!ws.manifest.name || !focusRecursiveUtils.isSingletonManifest(ws.manifest.raw))
      continue;
    const name = structUtils.stringifyIdent(ws.manifest.name);
    singletons[name] = focusRecursiveUtils.singletonReference(name, ws.cwd, product.workspacesCwds, product.manifest.raw);
  }
  return {products: [...products].sort(), classes, singletons, productPaths, globs, closure: closure.sort()};
}

// folders where node_modules/.yarn-state.yml and the bake's layout disagree (null: no install state to compare)
let bakedLayoutDiffs: number | null = null;

export function readYarnStateLayout(content: string) {
  const parsed = parseSyml(content);
  const layout = new Map<string, string>();
  for (const [locator, entry] of Object.entries<any>(parsed)) {
    if (locator === `__metadata`)
      continue;
    for (const location of entry.locations ?? [])
      layout.set(location === `.` ? `` : location, locator);
  }
  return layout;
}

/** `name@virtual:<hash>#<range>` -> `name@<range>` */
export const devirtLocator = (locator: string) => locator.replace(/@virtual:[0-9a-f]+#/, `@`);

const devirtLayout = (layout: Map<string, string>) => new Map([...layout].map(([f, l]) => [f, devirtLocator(l)]));

export function compareLayouts(a: Map<string, string>, b: Map<string, string>) {
  const diffs: Array<string> = [];
  for (const [f, l] of a)
    if (b.get(f) !== l)
      diffs.push(`${f}: ${l} -> ${b.get(f) ?? `(none)`}`);
  for (const [f, l] of b)
    if (!a.has(f))
      diffs.push(`${f}: (none) -> ${l}`);
  return diffs;
}

/** The bake: the root install command's resolution step is done; record tree A's graph and stop */
async function bakeAfterResolution(project: Project, opts: InstallOptions) {
  const timings: Record<string, number> = {};
  const t0 = Date.now();
  const api = await buildPnpApi(project, {cache: (opts as any).cache ?? null, report: opts.report});
  timings.pnpApiMs = Date.now() - t0;
  const graph = buildDeltaGraph(project, api.pnpApi, api);
  Object.assign(timings, graph.stats);
  log(`graph ${JSON.stringify(graph.stats)}`);

  {
    const statePath = ppath.join(project.cwd, `node_modules/.yarn-state.yml` as PortablePath);
    if (xfs.existsSync(statePath)) {
      const t = Date.now();
      const installed = readYarnStateLayout(await xfs.readFilePromise(statePath, `utf8`));
      const diffs = compareLayouts(installed, graph.layout);
      timings.compareInstalledMs = Date.now() - t;
      timings.installedDiffs = diffs.length;
      log(`layout vs node_modules/.yarn-state.yml: ${diffs.length} differences (${installed.size} installed folders, ${graph.layout.size} computed)`);
      for (const d of diffs.slice(0, 20))
        log(`  ${d}`);
      // What a folder holds is its package: a virtual id only says which peers the instance resolved, and those
      // are folders of their own. After a `--delta` run, .yarn-state.yml lists the folders it wrote by package
      // (yarnState.ts patchLayout), so the tree is compared by package. The root workspace's own folder ("") is not in the bake's
      // layout. A restored tree (CI) is checked as before
      if (keptTree()) {
        const content = compareLayouts(devirtLayout(installed), devirtLayout(graph.layout)).filter(d => !d.startsWith(`: `));
        bakedLayoutDiffs = content.length;
        if (content.length !== diffs.filter(d => !d.startsWith(`: `)).length) {
          log(`layout vs node_modules/.yarn-state.yml by package: ${content.length} differences`);
          for (const d of content.slice(0, 20))
            log(`  ${d}`);
        }
      }
    }

    let unsupported = new Map<string, {why: string, subcase: string}>();
    let hist = new Map<string, Array<string>>();
    let ghosted = new Map<string, Array<GhostUse>>();
    if (process.env.NM_DELTA_CHECK !== `0`) {
      const t = Date.now();
      const res = selfCheckGraph(graph);
      timings.selfCheckMs = Date.now() - t;
      timings.selfCheckOk = res.ok;
      timings.selfCheckFailed = res.failed.length;
      log(`placer self-check: ${res.ok} names reproduced (${res.ghosted.size} with the uses of nodes Yarn merged away: ${[...res.ghosted.keys()].join(`, `)}), ${res.failed.length} not (${res.skipped} without uses; ${res.failed.filter(f => f.regions).length} kept from tree A below their history regions)`);
      timings.selfCheckGhosted = res.ghosted.size;
      for (const f of res.failed.slice(0, 40))
        log(`  ${f.name}: ${f.why}${f.regions ? ` -> history regions ${f.regions.map(x => x || `<root>`).join(`, `)}` : ``}`);
      unsupported = new Map(res.failed.map(f => [f.name, {why: f.why, subcase: f.subcase}]));
      hist = new Map(res.failed.filter(f => f.regions).map(f => [f.name, f.regions!]));
      ghosted = res.ghosted;
      if (process.env.NM_DELTA_CHECK_OUT)
        await xfs.writeFilePromise(npath.toPortablePath(process.env.NM_DELTA_CHECK_OUT), `${JSON.stringify(res.failed, null, 1)}\n`);
    }

    // Workspaces with install scripts: Yarn reruns them when their dependency tree changes (build hash)
    const scripted: Array<ScriptedWorkspace> = [];
    for (const ws of project.workspaces) {
      const scripts = [`preinstall`, `install`, `postinstall`].filter(s => ws.manifest.scripts.has(s));
      if (scripts.length === 0)
        continue;
      const reach = new Set<string>();
      const queue = [ws.anchoredLocator.locatorHash];
      const seenHashes = new Set(queue);
      while (queue.length > 0) {
        const pkg = project.storedPackages.get(queue.pop()!);
        if (!pkg)
          continue;
        for (const d of pkg.dependencies.values()) {
          const res = project.storedResolutions.get(d.descriptorHash);
          if (!res || seenHashes.has(res))
            continue;
          seenHashes.add(res);
          const dep = project.storedPackages.get(res);
          if (!dep)
            continue;
          reach.add(structUtils.stringifyLocator(structUtils.isVirtualLocator(dep) ? structUtils.devirtualizeLocator(dep) : dep));
          queue.push(res);
        }
      }
      scripted.push({name: structUtils.stringifyIdent(ws.anchoredLocator), cwd: ws.relativeCwd === `.` ? `` : ws.relativeCwd, ident: structUtils.stringifyLocator(ws.anchoredLocator), scripts, reach: [...reach].sort()});
    }
    log(`scripted workspaces: ${scripted.map(s => `${s.name} (${s.scripts.join(`, `)}; reaches ${s.reach.length})`).join(`; `)}`);

    // `built: true` packages: Yarn rebuilds one when its build hash changes, and the hash covers the locators of
    // its whole dependency tree (Project.linkEverything getBaseHash), virtual instances included
    const builtPackages: Array<BakedBuild> = [];
    const devirtOf = (l: any) => structUtils.stringifyLocator(structUtils.isVirtualLocator(l) ? structUtils.devirtualizeLocator(l) : l);
    const normUser = (u: string) => u.replace(`$wsroot$@`, `@`);
    const byHash = new Map<string, any>([...project.storedPackages.values()].map(p => [p.locatorHash as string, p]));
    const virtualOf = (v: any): BakedVirtual => {
      const name = structUtils.stringifyIdent(v);
      // as graph.ts names them: cut after the first `#` of the locator as Yarn writes it (a patched package with
      // peers keeps its whole patch reference)
      const i = hoisterIdentOf(structUtils.stringifyLocator(v));
      // Yarn names an instance after the parent it met it under first: virtual:<parent locatorHash>#...
      const parent = byHash.get(v.reference.slice(`virtual:`.length, v.reference.indexOf(`#`)));
      const parentUser = parent ? normUser(hoisterIdentOf(structUtils.stringifyLocator(parent))) : null;
      const use = (graph.names.get(name)?.uses ?? []).find(x => x.i === i && parentUser !== null && normUser(x.u) === parentUser);
      return {name, i, pr: use ? JSON.stringify(use.pr ?? {}) : null, parent: parentUser};
    };
    for (const pkg of project.storedPackages.values()) {
      if (project.tryWorkspaceByLocator(pkg) || project.getDependencyMeta(pkg, pkg.version).built !== true)
        continue;
      // the original of a virtualised package is not installed
      if (!structUtils.isVirtualLocator(pkg) && pkg.peerDependencies.size > 0)
        continue;
      const reach = new Set<string>();
      const virtuals = new Map<string, BakedVirtual>();
      if (structUtils.isVirtualLocator(pkg))
        virtuals.set(pkg.locatorHash, virtualOf(pkg));
      const queue = [pkg.locatorHash];
      const seenHashes = new Set(queue);
      while (queue.length > 0) {
        const p = project.storedPackages.get(queue.pop()!);
        if (!p)
          continue;
        for (const d of p.dependencies.values()) {
          const res = project.storedResolutions.get(d.descriptorHash);
          if (!res || seenHashes.has(res))
            continue;
          seenHashes.add(res);
          const dep = project.storedPackages.get(res);
          if (!dep)
            continue;
          reach.add(devirtOf(dep));
          if (structUtils.isVirtualLocator(dep))
            virtuals.set(dep.locatorHash, virtualOf(dep));
          queue.push(res);
        }
      }
      builtPackages.push({ident: devirtOf(pkg), locator: structUtils.stringifyLocator(pkg), reach: [...reach].sort(), virtuals: [...virtuals.values()]});
    }
    log(`built packages: ${builtPackages.map(b => `${b.ident} (reaches ${b.reach.length}, ${b.virtuals.length} virtual instances${b.virtuals.some(v => v.pr === null) ? `, some unkeyed` : ``})`).join(`; `)}`);

    if (process.env.NM_DELTA_OUT) {
      const t = Date.now();
      const focus = focusOf(project, bakedFocusProducts);
      if (focus)
        log(`focus ${focus.products.join(`, `)}: ${Object.values(focus.classes).filter(c => c === `full`).length} full, ${Object.values(focus.classes).filter(c => c === `runtime`).length} runtime, ${Object.values(focus.classes).filter(c => c === `cleared`).length} cleared workspaces; ${Object.values(focus.singletons).filter(r => r !== null).length} of ${Object.keys(focus.singletons).length} singletons resolved`);
      // tree A's manifests, which install --delta reads for the ones that changed (manifestStore.ts)
      // (the record is optional: a lockfile the planner's view refuses bakes without one, as before)
      const manifests = await bakedManifests(npath.fromPortablePath(project.cwd)).catch(error => {
        log(`no manifests record (install --delta reads tree A's manifests from git): ${error.message}`);
        return [];
      });
      const bytes = await writeStateFile(npath.toPortablePath(process.env.NM_DELTA_OUT), project, graph, unsupported, scripted, builtPackages, bakedPrePeer, hist, ghosted, focus, manifests);
      timings.writeStateMs = Date.now() - t;
      timings.stateBytes = bytes;
      log(`state file: ${process.env.NM_DELTA_OUT} (${bytes} bytes)`);
    }
  }
  log(`timings ${JSON.stringify(timings)}`);
}

abstract class NmDeltaRun extends BaseCommand {
  /**
   * AFM's root install command, stopped after its resolution step by `hook` (Project.install calls
   * `__yarnNmDeltaAfterResolution` only while one of these commands has set it: no environment variable can stop a
   * normal install). The hook and the variables are put back afterwards
   */
  async runRootInstall(hook: (project: Project, opts: InstallOptions) => Promise<void>, env: Record<string, string | undefined>, products: Array<string> = []) {
    const savedEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    const setEnv = (values: Record<string, string | undefined>) => {
      for (const [k, v] of Object.entries(values)) {
        if (typeof v === `undefined`)
          delete process.env[k];
        else
          process.env[k] = v;
      }
    };
    setEnv(env);
    (globalThis as any).__yarnNmDeltaAfterResolution = hook;
    try {
      return await this.cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`, ...products]);
    } finally {
      delete (globalThis as any).__yarnNmDeltaAfterResolution;
      setEnv(savedEnv);
    }
  }
}


export class NmDeltaBakeCommand extends NmDeltaRun {
  static paths = [[`nm-delta`, `bake`]];

  out = Option.String(`--out`, {required: false});
  checkOut = Option.String(`--check-out`, {required: false});
  check = Option.Boolean(`--check`, true);
  // a focused bake: tree A is `workspaces focus-recursive <product>`'s (as `afm install <product>` installs it)
  products = Option.Rest();

  async execute() {
    bakedFocusProducts = [...this.products];
    (globalThis as any).__yarnNmDeltaPrePeerCapture = async ({project, allDescriptors, allResolutions, allPackages, originalPackages}: any) => {
      const t = Date.now();
      bakedPrePeer = await capturePrePeer(project, allDescriptors, allResolutions, allPackages, originalPackages);
      log(`pre-peer graph: ${bakedPrePeer.packages.length} packages in ${Date.now() - t} ms`);
    };
    const cwd = npath.fromPortablePath(this.context.cwd);
    const env = {
      NM_DELTA_CHECK_OUT: this.checkOut ? npath.resolve(cwd, this.checkOut) : undefined,
      NM_DELTA_CHECK: this.check ? `1` : `0`,
    };
    try {
      bakedLayoutDiffs = null;
      // without --out: the layout check only; CI's bake (keptTree false) writes the state file as it did before
      if (!this.out || !keptTree())
        return await this.runRootInstall(bakeAfterResolution, {NM_DELTA_OUT: this.out ? npath.resolve(cwd, this.out) : undefined, ...env}, bakedFocusProducts);
      return await this.bake(cwd, npath.resolve(cwd, this.out), env);
    } finally {
      bakedFocusProducts = [];
      delete (globalThis as any).__yarnNmDeltaPrePeerCapture;
    }
  }

  /**
   * The state file for the tree on disk at HEAD (treeState.ts): one bake at a time per checkout, written to a
   * temporary file and kept only when the tree and the install inputs did not change while it ran
   */
  async bake(cwd: string, out: string, env: Record<string, string | undefined>) {
    const t0 = Date.now();
    if (yarnStateHash(cwd) === null) {
      log(`not baking: no node_modules/.yarn-state.yml (no install yet)`);
      return 1;
    }
    if (!takeBakeLock(cwd)) {
      log(`another bake is running in this checkout`);
      return 0;
    }
    const tmp = `${out}.tmp-${process.pid}`;
    const cleanup = () => {
      fs.rmSync(tmp, {force: true});
      releaseBakeLock(cwd);
    };
    // `--delta` stops a bake still running (treeState.ts stopBake): it leaves no lock and no half-written state file
    const onSignal = (signal: NodeJS.Signals) => {
      cleanup();
      process.exit(signal === `SIGINT` ? 130 : 143);
    };
    process.once(`SIGTERM`, onSignal);
    process.once(`SIGINT`, onSignal);
    try {
      // what stopped bakes left
      fs.mkdirSync(path.dirname(out), {recursive: true});
      for (const entry of fs.readdirSync(path.dirname(out)))
        if (entry.startsWith(`${path.basename(out)}.tmp-`))
          fs.rmSync(path.join(path.dirname(out), entry), {force: true});
      if (isApplying(cwd)) {
        fs.rmSync(out, {force: true});
        log(`not baking: a --delta run is writing node_modules, or stopped part way`);
        return 1;
      }
      const head = process.env.NM_DELTA_BAKE_COMMIT || headCommit(cwd);
      // an input git cannot compare with HEAD (a workspace outside the repository) is not one the bake describes
      const inputsOf = (commit: string) => dirtyInputs(cwd, commit).catch((error: Error) => `install inputs (${error.message.split(`\n`)[0]})`);
      const dirty = await inputsOf(head);
      // a run that changed nothing leaves the state file describing the tree
      if (dirty === null && fs.existsSync(out)) {
        try {
          const r = new StateReader(out);
          const {bakeCommit, yarnStateSha1} = r.header;
          const focus = r.header.focus?.products ?? [];
          r.close();
          if (bakeCommit && yarnStateSha1 && yarnStateSha1 === yarnStateHash(cwd) && focus.join(`,`) === [...bakedFocusProducts].sort().join(`,`) && sameInputs(cwd, bakeCommit, head)) {
            log(`the state file already describes the tree (${bakeCommit.slice(0, 12)})`);
            return 0;
          }
        } catch {
        }
      }
      // the state file describes the tree before the last install: it goes whatever this bake decides
      fs.rmSync(out, {force: true});
      if (dirty !== null) {
        log(`not baking: the working tree's ${dirty} differs from ${head.slice(0, 12)}'s`);
        return 1;
      }
      const yarnState = yarnStateHash(cwd);
      if (yarnState === null) {
        log(`not baking: no node_modules/.yarn-state.yml (no install yet)`);
        return 1;
      }
      const code = await this.runRootInstall(bakeAfterResolution, {...env, NM_DELTA_OUT: tmp, NM_DELTA_BAKE_COMMIT: head}, bakedFocusProducts);
      if (code !== 0)
        return code;
      // only a tree Yarn's own install (or a --delta run) wrote at this commit can be described
      if (bakedLayoutDiffs !== 0) {
        log(`not baking: ${bakedLayoutDiffs === null ? `no node_modules/.yarn-state.yml` : `${bakedLayoutDiffs} folders differ from this commit's layout`}`);
        return 1;
      }
      const changedSince = isApplying(cwd)
        ? `a --delta run started`
        : yarnStateHash(cwd) !== yarnState
          ? `another install changed node_modules`
          : await inputsOf(head) !== null
            ? `the install inputs changed`
            : null;
      if (changedSince !== null) {
        log(`discarding the bake: ${changedSince} while it ran`);
        return 1;
      }
      fs.renameSync(tmp, out);
      log(`state file: ${out} for ${head.slice(0, 12)} in ${Date.now() - t0} ms`);
      return 0;
    } finally {
      process.off(`SIGTERM`, onSignal);
      process.off(`SIGINT`, onSignal);
      cleanup();
    }
  }
}
