// Package builds and workspace install scripts, run with the `yarn run` fast path's runner

import fs                  from 'fs';
import path                from 'path';
import {npath}             from '@yarnpkg/fslib';
import {PassThrough}       from 'stream';
import {DeltaResult}       from './common';
import {ScriptedWorkspace} from '../state';

/**
 * Yarn's `buildConcurrency` (default 4), the limit of its build step for packages and workspaces alike:
 * YARN_BUILD_CONCURRENCY, else the project's .yarnrc.yml, else the home one. Read without a configuration
 * load (a change to the project's .yarnrc.yml falls back to a normal install anyway)
 */
export function buildConcurrencyOf(cwd: string): number {
  const fromEnv = Number(process.env.YARN_BUILD_CONCURRENCY);
  if (Number.isInteger(fromEnv) && fromEnv > 0)
    return fromEnv;
  for (const dir of [cwd, require(`os`).homedir()]) {
    let rc: string;
    try {
      rc = fs.readFileSync(path.join(dir, `.yarnrc.yml`), `utf8`);
    } catch {
      continue;
    }
    const m = rc.match(/^buildConcurrency:\s*["']?(\d+)["']?\s*(?:#.*)?$/m);
    if (m && Number(m[1]) > 0)
      return Number(m[1]);
  }
  return 4;
}

/** A concurrency limiter like the p-limit of Yarn's build step */
export function makeLimit(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit)
      await new Promise<void>(r => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

let scriptConfiguration: Promise<any> | null = null;

/**
 * The configuration the scripts run with: loaded once, from the starting folder as a normal install loads it, with
 * `env` as its configuration.env (the environment the install started with)
 */
async function scriptConfigurationFor(plugins: any, env: Record<string, string | undefined>) {
  if (!plugins)
    throw new Error(`install --delta needs Yarn's plugins to run install scripts`);
  const {Configuration} = require(`@yarnpkg/core`);
  scriptConfiguration ??= Configuration.find(npath.toPortablePath(process.cwd()), plugins, {strict: false});
  const base = await scriptConfiguration;
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {env});
}

/**
 * Reads every dependency manifest afmScripts.yarnBinaries may read for `pkgs` side by side, so its sync reads for
 * scripts starting together find them in the OS cache instead of each blocking the event loop on disk
 */
async function warmBinaryManifests(pkgs: Array<{cwd: string, raw: any}>, projectCwd: string, concurrency = 64) {
  const paths = new Set<string>();
  for (const pkg of pkgs) {
    for (const name of Object.keys({...pkg.raw.dependencies, ...pkg.raw.devDependencies})) {
      for (let dir = pkg.cwd; ; dir = path.dirname(dir)) {
        paths.add(path.join(dir, `node_modules`, name, `package.json`));
        if (dir === projectCwd || path.dirname(dir) === dir) {
          break;
        }
      }
    }
  }
  const queue = [...paths];
  await Promise.all(Array.from({length: Math.min(concurrency, queue.length)}, async () => {
    for (let p = queue.pop(); p !== undefined; p = queue.pop()) {
      await fs.promises.readFile(p).catch(() => null);
    }
  }));
  return paths.size;
}

/**
 * Runs one script of a package folder (a workspace or a package in node_modules) with the `yarn run` fast path
 * (afmScripts.loadPackage and executeFastPlan): Yarn's makeScriptEnv for the folder's package (INIT_CWD,
 * PROJECT_CWD, npm_*, the `node`, `yarn`, `run` and `node-gyp` wrappers and the package's binaries, afmScripts
 * yarnBinaries, on PATH), the plugins' setupScriptEnvironment and wrapScriptExecution hooks, and Yarn's shell from
 * the folder.
 *
 * A dependency's binaries (`dependency`): yarnBinaries reads a workspace's dependencies and devDependencies, while
 * Yarn gives a package in node_modules those of its dependencies, optional dependencies and peers
 * (getPackageAccessibleBinaries over the stored package), never its devDependencies. The package it gets is read
 * so (each still found where Node finds it from the folder, as the peer's provider is)
 */
async function runFolderScript({cwd, configuration, folder, scriptName, script, log, dependency = false}: {cwd: string, configuration: any, folder: string, scriptName: string, script: string, log: NodeJS.WritableStream, dependency?: boolean}): Promise<number> {
  const {afmScripts} = require(`@yarnpkg/core`);
  let pkg = afmScripts.loadPackage(folder, cwd);
  if (pkg === null)
    throw new Error(`couldn't read ${path.join(folder, `package.json`)}`);
  if (dependency) {
    const {raw} = pkg;
    pkg = {...pkg, raw: {...raw, dependencies: {...raw.peerDependencies, ...raw.optionalDependencies, ...raw.dependencies}, devDependencies: {}}};
  }
  // Configuration.getSubprocessStreams: the shell gets pass-through streams piped into the log, never the log's
  // own file stream (a stream without an fd yet is no valid stdio for spawn)
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.pipe(log, {end: false});
  stderr.pipe(log, {end: false});
  try {
    return await afmScripts.executeFastPlan({kind: `script`, pkg, scriptName, script}, {configuration, projectCwd: cwd, cwd: folder, args: [], stdin: null, stdout, stderr});
  } finally {
    await Promise.all([stdout, stderr].map(s => new Promise<void>(resolve => {
      s.once(`end`, () => resolve());
      s.end();
      s.resume();
    })));
  }
}

/** Yarn's build step for `built: true` packages (step 9b), with the `yarn run` fast path's runner (runFolderScript) */
export async function runPackageBuilds({cwd, jobs, buildLimit, yarnEnv, plugins, timings}: {cwd: string, jobs: Array<{ident: string, locs: Iterable<string>}>, buildLimit: <T>(fn: () => Promise<T>) => Promise<T>, yarnEnv: Record<string, string | undefined>, plugins: any, timings: Record<string, number>}) {
  const tb = Date.now();
  const configuration = await scriptConfigurationFor(plugins, {...yarnEnv});
  const running: Array<Promise<void>> = [];
  for (const {ident, locs} of jobs) {
    for (const loc of locs) {
      running.push(buildLimit(async () => {
        const dir = path.join(cwd, loc);
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, `package.json`), `utf8`));
        // Yarn's build directives (jsInstallUtils extractBuildRequest): the lifecycle scripts in order, then
        // `node-gyp rebuild` when the package has a binding.gyp and no `install` script
        const directives: Array<{script: string, name: string}> = [`preinstall`, `install`, `postinstall`]
          .filter(k => typeof manifest.scripts?.[k] === `string`)
          .map(k => ({script: manifest.scripts[k], name: k}));
        if (typeof manifest.scripts?.install !== `string` && fs.existsSync(path.join(dir, `binding.gyp`)))
          directives.push({script: `node-gyp rebuild`, name: ``});
        if (directives.length === 0)
          return;
        const logFile = path.join(fs.mkdtempSync(path.join(require(`os`).tmpdir(), `nm-delta-build-`)), `build.log`);
        const out = fs.createWriteStream(logFile);
        try {
          for (const directive of directives) {
            // shell code (executePackageShellcode) runs without a lifecycle event; makeScriptEnv's `node-gyp`
            // wrapper (`yarn run --top-level node-gyp`) is in the bin folder unless a dependency's replaces it
            const exitCode = await runFolderScript({cwd, configuration, folder: dir, scriptName: directive.name, script: directive.script, log: out, dependency: true});
            if (exitCode !== 0)
              throw new Error(`${ident} couldn't be built in ${loc} (${directive.name || directive.script}, exit code ${exitCode}, logs in ${logFile})`);
          }
        } finally {
          await new Promise<void>(r => out.end(r));
        }
      }));
    }
  }
  const results = await Promise.allSettled(running);
  const failed = results.find(r => r.status === `rejected`) as PromiseRejectedResult | undefined;
  if (failed)
    throw failed.reason;
  timings.packageBuildsMs = Date.now() - tb;
}

/** The workspace install scripts Yarn's build step would run (step 10), in dependency order under buildLimit */
export async function runWorkspaceScripts({cwd, scripts, scripted, buildLimit, yarnEnv, plugins, timings}: {cwd: string, scripts: DeltaResult[`scripts`], scripted: Array<ScriptedWorkspace>, buildLimit: <T>(fn: () => Promise<T>) => Promise<T>, yarnEnv: Record<string, string | undefined>, plugins: any, timings: Record<string, number>}) {
  const ts = Date.now();
  // the `yarn run` fast path's runner (runFolderScript): a configuration load, no project or install state.
  // AFM_YARN_SCRIPTS=1 stays in the scripts' environment, as the delta branch has always set it there
  const configuration = await scriptConfigurationFor(plugins, {...yarnEnv, AFM_YARN_SCRIPTS: `1`});
  timings.scriptsProjectMs = Date.now() - ts;
  // Yarn's build step: every workspace whose scripted dependencies are done starts at once, under
  // buildConcurrency (shared with the package builds above); a workspace's own scripts run in order
  const byIdent = new Map(scripted.map(w => [w.ident, w]));
  const pending = new Map(scripts.map(s => [scripted.find(w => (w.cwd || `.`) === s.workspace)!.ident, s]));
  const runOne = async (s: typeof scripts[number]) => {
    const wsCwd = path.join(cwd, s.workspace === `.` ? `` : s.workspace);
    const manifest = JSON.parse(fs.readFileSync(path.join(wsCwd, `package.json`), `utf8`));
    // kept after the run
    const logFile = path.join(fs.mkdtempSync(path.join(require(`os`).tmpdir(), `nm-delta-`)), `${s.workspace.replace(/\//g, `_`)}.log`);
    const out = fs.createWriteStream(logFile);
    const t0 = Date.now();
    try {
      for (const script of s.scripts) {
        const exitCode = await runFolderScript({cwd, configuration, folder: wsCwd, scriptName: script, script: manifest.scripts[script], log: out});
        if (exitCode !== 0) {
          throw new Error(`${s.workspace} ${script} failed (exit code ${exitCode}, logs in ${logFile})`);
        }
      }
    } finally {
      await new Promise<void>(r => out.end(r));
    }
    (s as any).ms = Date.now() - t0;
    s.ran = true;
  };
  while (pending.size > 0) {
    const ready = [...pending].filter(([ident]) => !byIdent.get(ident)!.reach.some(i => i !== ident && pending.has(i)));
    if (ready.length === 0)
      throw new Error(`workspace install scripts depend on each other in a cycle: ${[...pending.values()].map(s => s.workspace).join(`, `)}`);
    // the bins each script's PATH gets: their manifests read side by side before the round starts
    const tp = Date.now();
    const {afmScripts} = require(`@yarnpkg/core`);
    const pkgs = ready.map(([, s]) => afmScripts.loadPackage(path.join(cwd, s.workspace === `.` ? `` : s.workspace), cwd)).filter((p: any) => p !== null);
    timings.scriptsPrefetchFiles = (timings.scriptsPrefetchFiles ?? 0) + await warmBinaryManifests(pkgs, cwd);
    timings.scriptsPrefetchMs = (timings.scriptsPrefetchMs ?? 0) + Date.now() - tp;
    const results = await Promise.allSettled(ready.map(([, s]) => buildLimit(() => runOne(s))));
    for (const [ident] of ready)
      pending.delete(ident);
    const failed = results.find(r => r.status === `rejected`) as PromiseRejectedResult | undefined;
    if (failed)
      throw failed.reason;
  }
  timings.scriptsMs = Date.now() - ts;
}
