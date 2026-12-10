// Lab only (`yarn nm-delta state-lab [products]`): AFM's root install command stopped after its resolution step,
// dumping Yarn's pre-peer graph and the resolution fields of the install state it would write, with v8 serialize,
// to NM_LAB_OUT. Used to develop the install state update of `install --delta` (installState.ts) offline.

import {BaseCommand}            from '@yarnpkg/cli';
import {Project, InstallOptions} from '@yarnpkg/core';
import {Option}                 from 'clipanion';
import fs                       from 'fs';
import v8                       from 'v8';

import {focusOf}                from './commands';
import {capturePrePeer, patchPrePeer} from './prepeer';
import {resolutionAtB, compareFields, RESOLUTION_FIELDS, InstallStateInputs, wholeRepoSingletons} from './installState';
import {focusRecursiveUtils} from '@yarnpkg/plugin-workspace-tools';

const RESOLUTION_FIELDS = [`accessibleLocators`, `conditionalLocators`, `disabledLocators`, `optionalBuilds`, `storedDescriptors`, `storedResolutions`, `storedPackages`, `lockFileChecksum`] as const;

export class NmDeltaStateLabCommand extends BaseCommand {
  static paths = [[`nm-delta`, `state-lab`]];

  products = Option.Rest();

  async execute() {
    const out = process.env.NM_LAB_OUT;
    if (!out)
      throw new Error(`NM_LAB_OUT is not set`);
    fs.mkdirSync(out, {recursive: true});
    const timings: Record<string, number> = {};
    const t0 = Date.now();
    const counts: Record<string, number> = {};
    // NM_LAB_PREPEER_USE: the exact path's prepared graph (patchPrePeer) from a record NM_LAB_PREPEER_CAPTURE wrote
    const use = process.env.NM_LAB_PREPEER_USE;
    if (use) {
      const record = JSON.parse(fs.readFileSync(use, `utf8`));
      (globalThis as any).__yarnNmDeltaPrePeer = async ({project, resolver, resolveOptions}: any) => {
        const tp = Date.now();
        const r = await patchPrePeer(project, resolver, resolveOptions, record, counts);
        timings.prePeerPatchMs = Date.now() - tp;
        if (r === null)
          throw new Error(`patchPrePeer: context differs`);
        return r;
      };
    }
    (globalThis as any).__yarnNmDeltaPrePeerCapture = async ({project, allDescriptors, allResolutions, allPackages, originalPackages, resolutionDependencies}: any) => {
      const t = Date.now();
      timings.toPrePeerMs = t - t0;
      if (process.env.NM_LAB_PREPEER_CAPTURE)
        fs.writeFileSync(process.env.NM_LAB_PREPEER_CAPTURE, JSON.stringify(await capturePrePeer(project, allDescriptors, allResolutions, allPackages, originalPackages)));
      const p: Project = project;
      fs.writeFileSync(`${out}/prepeer.v8`, v8.serialize({
        workspaces: p.workspaces.map(w => ({locator: w.anchoredLocator, descriptor: w.anchoredDescriptor, cwd: w.relativeCwd})),
        allDescriptors,
        allResolutions,
        allPackages,
        originalPackages: [...originalPackages.keys()],
        resolutionDependencies: [...resolutionDependencies],
        volatile: [...p.resolutionAliases.values()],
        lockFileChecksum: p.lockFileChecksum,
      }));
      timings.prePeerDumpMs = Date.now() - t;
      (globalThis as any).__nmLabPeerStart = Date.now();
    };
    (globalThis as any).__yarnNmDeltaAfterResolution = async (project: Project, opts: InstallOptions) => {
      timings.afterPrePeerMs = Date.now() - (globalThis as any).__nmLabPeerStart;
      timings.peerPassMs = (globalThis as any).__yarnNmDeltaPeerPassMs ?? -1;
      const t = Date.now();
      const state: Record<string, any> = {};
      for (const f of RESOLUTION_FIELDS)
        state[f] = (project as any)[f];
      fs.writeFileSync(`${out}/resolved.v8`, v8.serialize(state));
      fs.writeFileSync(`${out}/focus.json`, `${JSON.stringify(focusOf(project, [...this.products]))}\n`);
      timings.resolvedDumpMs = Date.now() - t;
      fs.writeFileSync(`${out}/lab.json`, `${JSON.stringify({timings, counts, packages: project.storedPackages.size, workspaces: project.workspaces.length})}\n`);
    };
    try {
      return await this.cli.run([`workspaces`, `focus-recursive`, `--mode`, `trust-lockfile`, ...this.products]);
    } finally {
      delete (globalThis as any).__yarnNmDeltaPrePeer;
      delete (globalThis as any).__yarnNmDeltaPrePeerCapture;
      delete (globalThis as any).__yarnNmDeltaAfterResolution;
    }
  }
}

/** Lab: B's resolution fields from tree A's (state-lab dumps of two extracted trees), compared with Yarn's own at B */
export class NmDeltaStateLabUpdateCommand extends BaseCommand {
  static paths = [[`nm-delta`, `state-lab-update`]];

  aDir = Option.String(`--a-dir`, {required: true});
  bDir = Option.String(`--b-dir`, {required: true});
  aDump = Option.String(`--a-dump`, {required: true});
  bDump = Option.String(`--b-dump`, {required: true});

  async execute() {
    const entries = (buf: Buffer) => {
      const m = new Map<string, {start: number, text: string}>();
      let at = 0;
      while (at < buf.length) {
        let end = buf.indexOf(`\n\n`, at);
        if (end < 0)
          end = buf.length;
        const text = buf.toString(`utf8`, at, end);
        if (text.startsWith(`"`) || text.startsWith(`? `)) {
          const header = text.split(`\n`)[0];
          const h = header.startsWith(`? `) ? header.slice(2) : header.replace(/:$/, ``);
          m.set(JSON.parse(h.startsWith(`"`) ? h : `"${h}"`), {start: at, text});
        }
        at = end + 2;
      }
      return m;
    };
    const lockA = fs.readFileSync(`${this.aDir}/yarn.lock`);
    const lockB = fs.readFileSync(`${this.bDir}/yarn.lock`);
    const ea = entries(lockA);
    const eb = entries(lockB);
    const changedA = new Map<string, number>();
    const changedB = new Map<string, number>();
    for (const [k, v] of ea)
      if (eb.get(k)?.text !== v.text)
        changedA.set(k, v.start);
    for (const [k, v] of eb)
      if (ea.get(k)?.text !== v.text)
        changedB.set(k, v.start);
    const byKeyB = new Map<string, string>();
    for (const [k, v] of eb)
      for (const kk of k.split(`, `))
        byKeyB.set(kk, v.text);
    const wsOf = (m: Map<string, {text: string}>) => {
      const out = new Map<string, string>();
      for (const {text} of m.values()) {
        const r = /\n {2}resolution: "([^"]*)"/.exec(text)?.[1];
        if (!r)
          continue;
        const i = r.indexOf(`@workspace:`, 1);
        if (i < 0)
          continue;
        const path = r.slice(i + `@workspace:`.length);
        out.set(path === `.` ? `` : path, r.slice(0, i));
      }
      return out;
    };
    const wsA = wsOf(ea);
    const wsB = wsOf(eb);
    const read = (dir: string, p: string) => {
      try {
        return fs.readFileSync(`${dir}/${p ? `${p}/` : ``}package.json`, `utf8`);
      } catch {
        return null;
      }
    };
    const changedManifests = new Set<string>();
    for (const p of new Set([...wsA.keys(), ...wsB.keys()]))
      if (read(this.aDir, p) !== read(this.bDir, p))
        changedManifests.add(p);
    // whole-repo dumps: every workspace whose manifest marks it a singleton
    const singletonNames = (dir: string, ws: Map<string, string>) => {
      const out: Array<string> = [];
      for (const p of ws.keys()) {
        const t = read(dir, p);
        const m = t === null ? null : JSON.parse(t);
        if (m && typeof m.name === `string` && focusRecursiveUtils.isSingletonManifest(m))
          out.push(m.name);
      }
      return out;
    };
    const focusA = JSON.parse(fs.readFileSync(`${this.aDump}/focus.json`, `utf8`));
    const focusB = JSON.parse(fs.readFileSync(`${this.bDump}/focus.json`, `utf8`));
    const timings: Record<string, number> = {};
    const counts: Record<string, number> = {changedA: changedA.size, changedB: changedB.size, changedManifests: changedManifests.size};
    const inputs: InstallStateInputs = {
      cwd: this.bDir,
      plugins: this.context.plugins,
      lockA,
      lockB,
      changedA,
      changedB,
      entryTextB: d => byKeyB.get(d) ?? null,
      workspacesB: wsB,
      changedManifests,
      rawAt: (p, side) => {
        const t = read(side === `a` ? this.aDir : this.bDir, p);
        return t === null ? null : JSON.parse(t);
      },
      classA: focusA ? p => focusA.classes[p] : null,
      classB: focusB ? p => focusB.classes[p] ?? `cleared` : null,
      singletonsA: focusA ? focusA.singletons ?? null : wholeRepoSingletons(singletonNames(this.aDir, wsA)),
      singletonsB: focusB ? focusB.singletons ?? null : wholeRepoSingletons(singletonNames(this.bDir, wsB)),
      workspaceOrder: `sorted`,
      timings,
      counts,
    };
    const fieldsA = v8.deserialize(fs.readFileSync(`${this.aDump}/resolved.v8`));
    fieldsA.linkersCustomData = new Map();
    fieldsA.skippedBuilds = new Set();
    fieldsA.storedBuildState = new Map();
    fieldsA.storedUpToDateKey = null;
    const t0 = Date.now();
    let b: any;
    try {
      b = await resolutionAtB(inputs, fieldsA);
    } catch (error) {
      this.context.stdout.write(`GUARD ${error.message}\n${JSON.stringify({timings, counts})}\n`);
      return 1;
    }
    const ms = Date.now() - t0;
    const fieldsB = v8.deserialize(fs.readFileSync(`${this.bDump}/resolved.v8`));
    const cmp = compareFields(b, fieldsB, RESOLUTION_FIELDS);
    const same = Object.values(cmp).every(r => r.onlyX === 0 && r.onlyY === 0 && r.differ === 0);
    this.context.stdout.write(`${same ? `IDENTICAL` : `DIFFERENT`} in ${ms} ms\n${JSON.stringify(cmp, null, 1)}\n${JSON.stringify({timings, counts})}\n`);
    return same ? 0 : 2;
  }
}
