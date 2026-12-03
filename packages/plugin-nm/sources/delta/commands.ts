// The bake for `install --delta` (image build only).
//
// It runs AFM's real root install command (`workspaces focus-recursive`, which
// reshapes the project in memory: workspace peers cleared, singleton
// resolutions added) and stop it right after the resolution step through the
// `__yarnNmDeltaAfterResolution` hook in Project.install. Nothing is fetched,
// linked or persisted.

import {BaseCommand}                                from '@yarnpkg/cli';
import {Project, InstallOptions}                    from '@yarnpkg/core';
import {npath, ppath, xfs, PortablePath}            from '@yarnpkg/fslib';
import {parseSyml}                                  from '@yarnpkg/parsers';
import {Option}                                     from 'clipanion';

import {capturePrePeer, PrePeerRecord}             from './prepeer';
import {buildPnpApi, buildDeltaGraph}               from './graph';
import {selfCheckGraph, GhostUse}                   from './placer';
import {writeStateFile, ScriptedWorkspace, BakedBuild, BakedVirtual} from './state';
import {structUtils}                               from '@yarnpkg/core';

const log = (msg: string) => process.stderr.write(`[nm-delta] ${msg}\n`);

// the bake's copy of Yarn's prepared graph before the peer pass (Project.resolveEverything calls the hook)
let bakedPrePeer: PrePeerRecord | null = null;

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
    }

    let unsupported = new Map<string, string>();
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
      unsupported = new Map(res.failed.map(f => [f.name, f.why]));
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
    // hoister idents (hoist.ts makeIdent): the reference after its first `#`
    const hoisterIdent = (locator: string) => {
      const at = locator.indexOf(`@`, 1);
      const ref = locator.slice(at + 1);
      const hash = ref.indexOf(`#`);
      return hash >= 0 ? `${locator.slice(0, at)}@${ref.slice(hash + 1)}` : locator;
    };
    const normUser = (u: string) => u.replace(`$wsroot$@`, `@`);
    const byHash = new Map<string, any>([...project.storedPackages.values()].map(p => [p.locatorHash as string, p]));
    const virtualOf = (v: any): BakedVirtual => {
      const name = structUtils.stringifyIdent(v);
      // as graph.ts names them: cut after the first `#` of the locator as Yarn writes it (a patched package with
      // peers keeps its whole patch reference)
      const i = hoisterIdent(structUtils.stringifyLocator(v));
      // Yarn names an instance after the parent it met it under first: virtual:<parent locatorHash>#...
      const parent = byHash.get(v.reference.slice(`virtual:`.length, v.reference.indexOf(`#`)));
      const parentUser = parent ? normUser(hoisterIdent(structUtils.stringifyLocator(parent))) : null;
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
      const bytes = await writeStateFile(npath.toPortablePath(process.env.NM_DELTA_OUT), project, graph, unsupported, scripted, builtPackages, bakedPrePeer, hist, ghosted);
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
  async runRootInstall(hook: (project: Project, opts: InstallOptions) => Promise<void>, env: Record<string, string | undefined>) {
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
      return await this.cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`]);
    } finally {
      delete (globalThis as any).__yarnNmDeltaAfterResolution;
      setEnv(savedEnv);
    }
  }
}

// eslint-disable-next-line arca/no-default-export
export class NmDeltaBakeCommand extends NmDeltaRun {
  static paths = [[`nm-delta`, `bake`]];

  out = Option.String(`--out`, {required: false});
  checkOut = Option.String(`--check-out`, {required: false});
  check = Option.Boolean(`--check`, true);

  async execute() {
    (globalThis as any).__yarnNmDeltaPrePeerCapture = async ({project, allDescriptors, allResolutions, allPackages, originalPackages}: any) => {
      const t = Date.now();
      bakedPrePeer = await capturePrePeer(project, allDescriptors, allResolutions, allPackages, originalPackages);
      log(`pre-peer graph: ${bakedPrePeer.packages.length} packages in ${Date.now() - t} ms`);
    };
    return await this.runRootInstall(bakeAfterResolution, {
      NM_DELTA_OUT: this.out ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.out) : undefined,
      NM_DELTA_CHECK_OUT: this.checkOut ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.checkOut) : undefined,
      NM_DELTA_CHECK: this.check ? `1` : `0`,
    });
  }
}
