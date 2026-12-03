// Bake and reference tools for `install --delta` (testing and image build only).
//
// Both run AFM's real root install command (`workspaces focus-recursive`, which
// reshapes the project in memory: workspace peers cleared, singleton
// resolutions added) and stop it right after the resolution step through the
// `__yarnNmDeltaAfterResolution` hook in Project.install. Nothing is fetched,
// linked or persisted.

import {BaseCommand}                                from '@yarnpkg/cli';
import {Project, InstallOptions}                    from '@yarnpkg/core';
import {npath, ppath, xfs, PortablePath}            from '@yarnpkg/fslib';
import {parseSyml}                                  from '@yarnpkg/parsers';
import {Option}                                     from 'clipanion';

import {exactAfterResolution}                       from './exact';
import {capturePrePeer, PrePeerRecord}             from './prepeer';
import {buildPnpApi, buildDeltaGraph, DeltaGraph}   from './graph';
import {selfCheckGraph, GhostUse}                   from './placer';
import {writeStateFile, readLayoutFromState, ScriptedWorkspace, BakedBuild, BakedVirtual} from './state';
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

function graphToJson(graph: DeltaGraph) {
  return {
    containers: Object.fromEntries(graph.containers),
    names: Object.fromEntries(graph.names),
    layout: Object.fromEntries(graph.layout),
    stats: graph.stats,
  };
}

/** Folder delta in the shape `install --delta` prints: physical locators, links left out */
export function folderDelta(old: Map<string, string>, next: Map<string, string>) {
  const devirt = (l: string | undefined) => {
    if (typeof l === `undefined`)
      return null;
    const at = l.indexOf(`@`, 1);
    const name = l.slice(0, at);
    const ref = l.slice(at + 1);
    const hash = ref.indexOf(`#`);
    return `${name}@${ref.startsWith(`virtual:`) && hash >= 0 ? ref.slice(hash + 1) : ref}`;
  };
  const isLink = (l: string | null) => l !== null && (/@(workspace|link|portal):/).test(l);
  const out: Array<{folder: string, from: string | null, to: string | null}> = [];
  const keys = new Set([...old.keys(), ...next.keys()]);
  for (const folder of [...keys].sort()) {
    const from = devirt(old.get(folder));
    const to = devirt(next.get(folder));
    if (from === to)
      continue;
    if ((from === null || isLink(from)) && (to === null || isLink(to)))
      continue;
    out.push({folder, from, to});
  }
  return out;
}

/**
 * Measurement (NM_DELTA_MODE=buildhash): for every package the root's dependenciesMeta marks built, Yarn's build
 * hash input over its dependency tree (Project.linkEverything getBaseHash: locator hashes, virtual instances
 * included; a fresh map per package, so a cycle is flagged rather than ordered like Yarn's shared map) next to
 * the devirtualised model (each reached physical locator with its physical dependencies)
 */
function measureBuildHashes(project: Project) {
  const {createHash} = require(`crypto`);
  const metas: Record<string, any> = project.topLevelWorkspace.manifest.raw.dependenciesMeta ?? {};
  const builtOf = (pkg: any) => {
    const n = structUtils.stringifyIdent(pkg);
    const meta = {...(metas[n] ?? {}), ...(pkg.version && metas[`${n}@${pkg.version}`] ? metas[`${n}@${pkg.version}`] : {})};
    return meta.built === true;
  };
  const devirt = (l: any) => structUtils.stringifyLocator(structUtils.isVirtualLocator(l) ? structUtils.devirtualizeLocator(l) : l);
  const out: Record<string, any> = {};
  for (const pkg of project.storedPackages.values()) {
    if (project.tryWorkspaceByLocator(pkg) || !builtOf(pkg))
      continue;
    // the original of a virtualised package is not installed
    if (!structUtils.isVirtualLocator(pkg) && pkg.peerDependencies.size > 0)
      continue;
    const map = new Map<string, string>();
    let cycle = false;
    const base = (locatorHash: string): string => {
      const h = map.get(locatorHash);
      if (h !== undefined) {
        if (h === `<recursive>`)
          cycle = true;
        return h;
      }
      const p = project.storedPackages.get(locatorHash as any)!;
      const b = createHash(`sha512`);
      b.update(locatorHash);
      map.set(locatorHash, `<recursive>`);
      for (const d of p.dependencies.values())
        b.update(base(project.storedResolutions.get(d.descriptorHash)!));
      const r = b.digest(`hex`);
      map.set(locatorHash, r);
      return r;
    };
    const yarnBase = base(pkg.locatorHash);
    const reach = new Map<string, Array<string>>();
    const queue = [pkg.locatorHash as string];
    const seen = new Set(queue);
    while (queue.length > 0) {
      const p = project.storedPackages.get(queue.pop()! as any)!;
      const deps: Array<string> = [];
      for (const d of p.dependencies.values()) {
        const res = project.storedResolutions.get(d.descriptorHash)!;
        const dp = project.storedPackages.get(res)!;
        deps.push(`${structUtils.stringifyIdent(d)}>${devirt(dp)}`);
        if (!seen.has(res)) {
          seen.add(res);
          queue.push(res);
        }
      }
      reach.set(devirt(p), [...new Set([...(reach.get(devirt(p)) ?? []), ...deps])].sort());
    }
    const model = createHash(`sha256`).update(JSON.stringify([...reach].sort((x, y) => x[0] < y[0] ? -1 : 1))).digest(`hex`);
    const vreach = [...seen].map(h => structUtils.stringifyLocator(project.storedPackages.get(h as any)!)).sort();
    out[structUtils.stringifyLocator(pkg)] = {devirt: devirt(pkg), yarnBase, model, cycle, reach: [...reach.keys()].sort(), deps: Object.fromEntries(reach), vreach, vreachHashes: [...seen]};
  }
  // users of every name with a virtual instance in some built package's closure (who could rename it)
  const vnames = new Set<string>();
  for (const v of Object.values<any>(out))
    for (const l of v.vreach)
      if (l.includes(`@virtual:`))
        vnames.add(l.slice(0, l.indexOf(`@`, 1)));
  const users: Record<string, Array<string>> = {};
  // per instance signature (physical package + physical resolutions of its dependencies, peers included): its users
  const sigOf = (h: string) => {
    const v = project.storedPackages.get(h as any)!;
    return `${devirt(v)}|${[...v.dependencies.values()].map(d => `${structUtils.stringifyIdent(d)}>${devirt(project.storedPackages.get(project.storedResolutions.get(d.descriptorHash)!)!)}`).sort().join(`,`)}`;
  };
  const sigUsers: Record<string, Array<string>> = {};
  for (const p of project.storedPackages.values()) {
    for (const d of p.dependencies.values()) {
      const n = structUtils.stringifyIdent(d);
      if (!vnames.has(n))
        continue;
      (users[n] ??= []).push(`${devirt(p)}>${structUtils.stringifyDescriptor(structUtils.isVirtualDescriptor(d) ? structUtils.devirtualizeDescriptor(d) : d)}`);
      const res = project.storedResolutions.get(d.descriptorHash)!;
      (sigUsers[sigOf(res)] ??= []).push(devirt(p));
    }
  }
  for (const n of Object.keys(users))
    users[n] = [...new Set(users[n])].sort();
  for (const k of Object.keys(sigUsers))
    sigUsers[k] = [...new Set(sigUsers[k])].sort();
  for (const v of Object.values<any>(out))
    v.vsigs = Object.fromEntries((v.vreachHashes as Array<string>).filter(h => structUtils.isVirtualLocator(project.storedPackages.get(h as any)!)).map(h => [structUtils.stringifyLocator(project.storedPackages.get(h as any)!), sigOf(h)]));
  // the parent a virtual instance is named after (virtual:<parent locatorHash>#...)
  const byHash = new Map<string, any>([...project.storedPackages.values()].map(p => [p.locatorHash as string, p]));
  for (const v of Object.values<any>(out)) {
    v.vparents = {};
    for (const loc of Object.keys(v.vsigs)) {
      const ref = loc.slice(loc.indexOf(`@`, 1) + 1);
      const entropy = ref.slice(`virtual:`.length, ref.indexOf(`#`));
      const parent = byHash.get(entropy);
      v.vparents[loc] = parent ? devirt(parent) : null;
    }
  }
  for (const v of Object.values<any>(out))
    delete v.vreachHashes;
  return {packages: out, users, sigUsers};
}

async function afterResolution(project: Project, opts: InstallOptions) {
  const mode = process.env.NM_DELTA_MODE;
  if (mode === `buildhash`) {
    await xfs.writeFilePromise(npath.toPortablePath(process.env.NM_DELTA_OUT!), JSON.stringify(measureBuildHashes(project)));
    log(`build hashes written`);
    return;
  }
  // install --delta's exact path (exact.ts)
  if (mode === `exact`)
    return await exactAfterResolution(project, opts);
  const timings: Record<string, number> = {};
  const t0 = Date.now();
  const api = await buildPnpApi(project, {cache: (opts as any).cache ?? null, report: opts.report});
  timings.pnpApiMs = Date.now() - t0;
  const graph = buildDeltaGraph(project, api.pnpApi, api);
  Object.assign(timings, graph.stats);
  log(`graph ${JSON.stringify(graph.stats)}`);

  if (mode === `bake`) {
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

    if (process.env.NM_DELTA_DUMP) {
      log(`writing dump`);
      await xfs.writeFilePromise(npath.toPortablePath(process.env.NM_DELTA_DUMP), JSON.stringify(graphToJson(graph)));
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
  } else if (mode === `reference`) {
    const t = Date.now();
    const against = npath.toPortablePath(process.env.NM_DELTA_AGAINST!);
    const old = against.endsWith(`.yml`)
      ? readYarnStateLayout(await xfs.readFilePromise(against, `utf8`))
      : await readLayoutFromState(against);
    const changes = folderDelta(old, graph.layout);
    timings.diffMs = Date.now() - t;
    for (const c of changes)
      process.stdout.write(`${c.folder}: ${c.from ?? `(none)`} -> ${c.to ?? `(none)`}\n`);
    log(`${changes.length} folders change`);
    if (process.env.NM_DELTA_JSON) {
      await xfs.writeFilePromise(npath.toPortablePath(process.env.NM_DELTA_JSON), `${JSON.stringify({folders: changes, timings}, null, 2)}\n`);
    }
  }
  log(`timings ${JSON.stringify(timings)}`);
}

(globalThis as any).__yarnNmDeltaAfterResolution = afterResolution;

abstract class NmDeltaRun extends BaseCommand {
  async runRootInstall(env: Record<string, string | undefined>) {
    for (const [k, v] of Object.entries(env))
      if (typeof v !== `undefined`)
        process.env[k] = v;
    return await this.cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`]);
  }
}

// eslint-disable-next-line arca/no-default-export
export class NmDeltaBakeCommand extends NmDeltaRun {
  static paths = [[`nm-delta`, `bake`]];

  out = Option.String(`--out`, {required: false});
  dump = Option.String(`--dump`, {required: false});
  checkOut = Option.String(`--check-out`, {required: false});
  check = Option.Boolean(`--check`, true);

  async execute() {
    (globalThis as any).__yarnNmDeltaPrePeerCapture = async ({project, allDescriptors, allResolutions, allPackages, originalPackages}: any) => {
      const t = Date.now();
      bakedPrePeer = await capturePrePeer(project, allDescriptors, allResolutions, allPackages, originalPackages);
      log(`pre-peer graph: ${bakedPrePeer.packages.length} packages in ${Date.now() - t} ms`);
    };
    return await this.runRootInstall({
      NM_DELTA_MODE: `bake`,
      NM_DELTA_OUT: this.out ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.out) : undefined,
      NM_DELTA_DUMP: this.dump ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.dump) : undefined,
      NM_DELTA_CHECK_OUT: this.checkOut ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.checkOut) : undefined,
      NM_DELTA_CHECK: this.check ? `1` : `0`,
    });
  }
}

// eslint-disable-next-line arca/no-default-export
export class NmDeltaBuildHashCommand extends NmDeltaRun {
  static paths = [[`nm-delta`, `buildhash`]];

  out = Option.String(`--out`, {required: true});

  async execute() {
    return await this.runRootInstall({
      NM_DELTA_MODE: `buildhash`,
      NM_DELTA_OUT: npath.resolve(npath.fromPortablePath(this.context.cwd), this.out),
    });
  }
}

// eslint-disable-next-line arca/no-default-export
export class NmDeltaReferenceCommand extends NmDeltaRun {
  static paths = [[`nm-delta`, `reference`]];

  against = Option.String(`--against`, {required: true});
  json = Option.String(`--json`, {required: false});

  async execute() {
    return await this.runRootInstall({
      NM_DELTA_MODE: `reference`,
      NM_DELTA_AGAINST: npath.resolve(npath.fromPortablePath(this.context.cwd), this.against),
      NM_DELTA_JSON: this.json ? npath.resolve(npath.fromPortablePath(this.context.cwd), this.json) : undefined,
    });
  }
}
