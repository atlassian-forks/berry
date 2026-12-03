// `yarn run <name>`, `yarn <name>` and `yarn workspace <workspace> <name>` without loading the project (AFM).
//
// The normal path loads the whole project and restores the install state before it runs anything (about 3.5 s in
// AFM). With the `enableAfmScriptsFastPath` setting (plugin-essentials, off by default) these commands never load
// it, and run what Yarn runs:
//
//   - lookup (Yarn's order): the nearest package.json's script (-T: the root's), else a binary of its dependencies,
//     else a colon script that exactly one workspace of yarn.lock defines;
//   - binaries: the package's own bins and those of its dependencies and devDependencies, as Yarn picks them (each
//     found where Node finds it from the package, a later `name@` winning a name, AFM's `root:` ranges followed);
//   - environment: Yarn's `makeScriptEnv` (INIT_CWD, PROJECT_CWD, npm_*, the `node` / `yarn` / `run` wrappers and
//     the package's binaries on PATH), and plugins' `setupScriptEnvironment` and `wrapScriptExecution` hooks with a
//     minimal project (a hook that reads more of it is an error);
//   - node binaries run with Yarn's node (and --inspect / --require) in the cwd; errors are Yarn's;
//   - `yarn workspace <name> <command>` runs any Yarn command in the folder yarn.lock gives;
//   - scripts run with Yarn's shell (`@yarnpkg/shell`), in the package's real folder.
//
// A call Yarn refuses because the package.json isn't a workspace of yarn.lock, or the project isn't installed, runs
// the script Yarn would have picked.
//
// As with any setting, `YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0` (or 1) overrides it for one call.

import {Filename, NativePath, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import {execute}                                              from '@yarnpkg/shell';
import {UsageError}                                           from 'clipanion';
import {spawn}                                                from 'child_process';
import fs                                                     from 'fs';
import os                                                     from 'os';
import path                                                   from 'path';
import {PassThrough, Readable, Writable}                      from 'stream';

import type {Configuration}                                   from './Configuration';
import type {Project}                                         from './Project';
import * as execUtils                                         from './execUtils';
import * as hashUtils                                         from './hashUtils';
import * as scriptUtils                                       from './scriptUtils';
import * as semverUtils                                       from './semverUtils';
import * as structUtils                                       from './structUtils';
import type {Locator}                                         from './types';

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, `utf8`));
  } catch {
    return null;
  }
};

// --- Workspaces from yarn.lock ---------------------------------------------------------------------------

export type LockedWorkspace = {
  /** the workspace's name as yarn.lock records it (`@scope/name`) */
  name: string;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  cwd: NativePath;
};

export type LockedWorkspaces = {
  projectCwd: NativePath;
  byCwd: Map<NativePath, LockedWorkspace>;
  byName: Map<string, LockedWorkspace>;
};

const lockfileCache = new Map<NativePath, LockedWorkspaces | null>();

/**
 * The workspaces of the last install: every `resolution: "<name>@workspace:<path>"` line of yarn.lock, and every
 * `<name>@workspace:<path>` descriptor of an entry key, which is all a `compactLockfile: [workspaceResolutions]`
 * entry keeps (the resolution readers derive from it, see `lockfileShape.deriveResolution`)
 */
export function readLockedWorkspaces(projectCwd: NativePath): LockedWorkspaces | null {
  const cached = lockfileCache.get(projectCwd);
  if (typeof cached !== `undefined`)
    return cached;

  let lock: string | null = null;
  try {
    lock = fs.readFileSync(path.join(projectCwd, Filename.lockfile), `utf8`);
  } catch {}

  let result: LockedWorkspaces | null = null;
  if (lock !== null) {
    const locked: LockedWorkspaces = {projectCwd, byCwd: new Map(), byName: new Map()};
    const add = (name: string, rel: string) => {
      const relativeCwd = (rel === `.` ? PortablePath.dot : rel) as PortablePath;
      const cwd = relativeCwd === PortablePath.dot ? projectCwd : path.join(projectCwd, npath.fromPortablePath(relativeCwd));
      const workspace = {name, relativeCwd, cwd};
      locked.byCwd.set(cwd, workspace);
      locked.byName.set(name, workspace);
    };

    const keyRe = /^"?([^ #\n][^\n]*@workspace:[^\n]*?)"?:$/gm;
    const descriptorRe = /^((?:@[^@/\s]+\/)?[^@\s]+)@workspace:(.+)$/;
    for (let m = keyRe.exec(lock); m !== null; m = keyRe.exec(lock)) {
      for (const descriptor of m[1].split(`, `)) {
        const dm = descriptorRe.exec(descriptor);
        // `workspace:^`, `workspace:*`, `workspace:^1.2.3`, ... are ranges, not folders (as in `lockfileShape`)
        if (dm !== null && dm[2] !== `^` && dm[2] !== `~` && semverUtils.validRange(dm[2]) === null) {
          add(dm[1], dm[2]);
        }
      }
    }

    const resolutionRe = /^ {2}resolution: "?((?:@[^@/"\s]+\/)?[^@"\s]+)@workspace:([^"\n]+?)"?$/gm;
    for (let m = resolutionRe.exec(lock); m !== null; m = resolutionRe.exec(lock))
      add(m[1], m[2]);

    result = locked;
  }

  lockfileCache.set(projectCwd, result);
  return result;
}

// --- Packages ---------------------------------------------------------------------------------------------

export type FastPackage = {
  cwd: NativePath;
  /** relative to the project, `.` for the top-level workspace */
  relativeCwd: PortablePath;
  manifestPath: NativePath;
  raw: {[key: string]: any};
  scripts: Map<string, string>;
  /** `<name>@workspace:<relativeCwd>`, named as Workspace names it (anonymous packages included) */
  locator: Locator;
};

/** `Project.find`'s package folder: the nearest folder with a package.json, from the starting folder up to the project */
export function findPackageCwd(startingCwd: NativePath, projectCwd: NativePath): NativePath {
  let current = path.resolve(startingCwd);
  for (;;) {
    if (fs.existsSync(path.join(current, Filename.manifest)))
      return current;
    if (current === projectCwd || path.dirname(current) === current)
      return projectCwd;
    current = path.dirname(current);
  }
}

/** The package.json in `cwd`, with its scripts as Manifest reads them (string values only) */
export function loadPackage(cwd: NativePath, projectCwd: NativePath): FastPackage | null {
  const manifestPath = path.join(cwd, Filename.manifest);
  const raw = readJson(manifestPath);
  if (raw === null || typeof raw !== `object` || Array.isArray(raw))
    return null;

  const relativeCwd = (npath.toPortablePath(path.relative(projectCwd, cwd)) || PortablePath.dot) as PortablePath;

  let ident = null;
  if (typeof raw.name === `string`) {
    try {
      ident = structUtils.parseIdent(raw.name);
    } catch {}
  }

  // as Workspace names a workspace without a name
  if (ident === null) {
    const candidate = cwd === projectCwd ? `root-workspace` : (path.basename(cwd) || `unnamed-workspace`);
    ident = structUtils.makeIdent(null, `${candidate}-${hashUtils.makeHash<string>(relativeCwd).substring(0, 6)}`);
  }

  const scripts = new Map<string, string>();
  if (raw.scripts && typeof raw.scripts === `object`)
    for (const [key, value] of Object.entries(raw.scripts))
      if (typeof value === `string`)
        scripts.set(key, value);

  return {cwd, relativeCwd, manifestPath, raw, scripts, locator: structUtils.makeLocator(ident, `workspace:${relativeCwd}`)};
}

// --- Binaries ---------------------------------------------------------------------------------------------

/** A package.json's `bin` field, as Manifest reads it */
function binEntries(raw: {[key: string]: any}): Array<[string, string]> {
  if (typeof raw.bin === `string`) {
    if (raw.bin.trim() === `` || typeof raw.name !== `string`)
      return [];
    try {
      return [[structUtils.parseIdent(raw.name).name, raw.bin]];
    } catch {
      return [];
    }
  }

  const entries: Array<[string, string]> = [];
  if (typeof raw.bin === `object` && raw.bin !== null) {
    for (const [key, value] of Object.entries(raw.bin)) {
      if (typeof value !== `string` || value.trim() === ``)
        continue;
      try {
        entries.push([structUtils.parseIdent(key).name, value]);
      } catch {}
    }
  }
  return entries;
}

const aliasTarget = (range: unknown) => typeof range === `string` ? range.match(/^npm:((?:@[^/@]+\/)?[^@/]+)@/)?.[1] ?? null : null;

const manifestCache = new Map<string, any>();
const readManifest = (p: string) => {
  if (!manifestCache.has(p))
    manifestCache.set(p, readJson(p));
  return manifestCache.get(p);
};

/**
 * The packages a dependency may install: itself, the target of an `npm:<name>@<range>` alias, the range AFM's
 * root-protocol plugin gives a `root:` range (the product folder's resolutions, dependencies, devDependencies, then
 * the AFM root's), or a root resolution for its name (which applies to every range).
 */
function expectedPackageNames(name: string, range: unknown, pkg: FastPackage, projectCwd: NativePath) {
  const names = new Set([name]);
  const add = (candidate: unknown) => {
    const target = aliasTarget(candidate);
    if (target !== null) {
      names.add(target);
    }
  };

  const pick = (raw: any) => raw?.resolutions?.[name] ?? raw?.dependencies?.[name] ?? raw?.devDependencies?.[name];
  const rootRaw = readManifest(path.join(projectCwd, Filename.manifest));

  add(range);
  add(rootRaw?.resolutions?.[name]);
  if (typeof range === `string` && range.startsWith(`root:`)) {
    const product = rootRaw?.name === `atlassian-frontend-monorepo`
      ? readManifest(path.join(projectCwd, pkg.relativeCwd.split(`/`)[0], Filename.manifest))
      : null;
    add(pick(product) ?? pick(rootRaw));
  }

  return names;
}

const yarnBinariesCache = new Map<NativePath, scriptUtils.PackageAccessibleBinaries>();

/**
 * getPackageAccessibleBinaries without the project: the package's own bins, then those of each dependency and
 * devDependency (sorted by `name@`, as in the install state; a later one wins a name), each found where Node finds it
 * from the package. A folder whose package.json names another package is skipped (leftovers Yarn doesn't know about).
 */
export function yarnBinaries(pkg: FastPackage, projectCwd: NativePath): scriptUtils.PackageAccessibleBinaries {
  const cached = yarnBinariesCache.get(pkg.cwd);
  if (cached)
    return cached;

  const binaries: scriptUtils.PackageAccessibleBinaries = new Map();
  const addBins = (raw: any, location: NativePath) => {
    for (const [name, target] of binEntries(raw)) {
      const binaryPath = path.resolve(location, target);
      binaries.set(name, [pkg.locator, binaryPath, scriptUtils.isNodeScript(npath.toPortablePath(binaryPath))]);
    }
  };

  addBins(pkg.raw, pkg.cwd);

  const ranges = new Map<string, unknown>([...Object.entries(pkg.raw.dependencies ?? {}), ...Object.entries(pkg.raw.devDependencies ?? {})]);
  for (const name of [...ranges.keys()].sort((a, b) => `${a}@` < `${b}@` ? -1 : `${a}@` > `${b}@` ? 1 : 0)) {
    const expected = expectedPackageNames(name, ranges.get(name), pkg, projectCwd);
    for (let dir = pkg.cwd; ; dir = path.dirname(dir)) {
      const folder = path.join(dir, `node_modules`, name);
      const raw = readJson(path.join(folder, Filename.manifest));
      if (raw !== null && typeof raw.name === `string` && expected.has(raw.name)) {
        if (raw.bin) {
          // workspaces are linked into node_modules; Yarn locates them at their own folder
          let location = folder;
          try {
            if (fs.lstatSync(folder).isSymbolicLink()) {
              location = fs.realpathSync(folder);
            }
          } catch {}
          addBins(raw, location);
        }
        break;
      }
      if (dir === projectCwd || path.dirname(dir) === dir) {
        break;
      }
    }
  }

  yarnBinariesCache.set(pkg.cwd, binaries);
  return binaries;
}

export type FastBinary = {binaryPath: NativePath, isNodeScript: boolean};

/** `yarn <bin>`: the package's binary as Yarn picks it */
export function findBinary(name: string, pkg: FastPackage, projectCwd: NativePath): FastBinary | null {
  const binary = yarnBinaries(pkg, projectCwd).get(name);
  return binary ? {binaryPath: binary[1], isNodeScript: binary[2]} : null;
}

// --- Colon scripts ----------------------------------------------------------------------------------------

const colonIndexCache = new Map<NativePath, Map<string, Array<FastPackage>>>();

/** The workspaces of yarn.lock (as their package.json now reads) that define `name` */
export function colonScriptWorkspaces(projectCwd: NativePath, name: string): Array<FastPackage> {
  let index = colonIndexCache.get(projectCwd);
  if (!index) {
    index = new Map();
    for (const locked of readLockedWorkspaces(projectCwd)?.byCwd.values() ?? []) {
      const pkg = loadPackage(locked.cwd, projectCwd);
      for (const scriptName of pkg?.scripts.keys() ?? []) {
        if (scriptName.includes(`:`)) {
          const list = index.get(scriptName) ?? [];
          list.push(pkg!);
          index.set(scriptName, list);
        }
      }
    }
    colonIndexCache.set(projectCwd, index);
  }

  return index.get(name) ?? [];
}

// --- What to run ------------------------------------------------------------------------------------------

export type FastPlan =
  | {kind: `script`, pkg: FastPackage, scriptName: string, script: string}
  | ({kind: `bin`, pkg: FastPackage, binName: string} & FastBinary)
  | {kind: `missing`, pkg: FastPackage};

export type PlanOptions = {
  projectCwd: NativePath;
  startingCwd: NativePath;
  name: string;
  /** -T: the top-level workspace only */
  topLevel?: boolean;
  /** -B: binaries only */
  binariesOnly?: boolean;
};

/** What `yarn run <name>` runs, in RunCommand's order: the package's script, its binary, a colon script defined once */
export function planRun({projectCwd, startingCwd, name, topLevel = false, binariesOnly = false}: PlanOptions): FastPlan {
  const packageCwd = topLevel ? projectCwd : findPackageCwd(startingCwd, projectCwd);
  const pkg = loadPackage(packageCwd, projectCwd);
  if (pkg === null)
    throw new UsageError(`Couldn't read ${path.join(packageCwd, Filename.manifest)}`);

  if (!binariesOnly) {
    const script = pkg.scripts.get(name);
    if (typeof script !== `undefined`) {
      return {kind: `script`, pkg, scriptName: name, script};
    }
  }

  const binary = findBinary(name, pkg, projectCwd);
  if (binary)
    return {kind: `bin`, pkg, binName: name, ...binary};

  if (!topLevel && !binariesOnly && name.includes(`:`)) {
    const candidates = colonScriptWorkspaces(projectCwd, name);
    if (candidates.length === 1) {
      return {kind: `script`, pkg: candidates[0], scriptName: name, script: candidates[0].scripts.get(name)!};
    }
  }

  return {kind: `missing`, pkg};
}

/** The folder `yarn workspace <name>` runs in (yarn.lock, then the locked workspaces' package.json), or every name */
export function findWorkspace({projectCwd, name}: {projectCwd: NativePath, name: string}): {cwd: NativePath} | {cwd: null, names: Array<string>} {
  const locked = readLockedWorkspaces(projectCwd);
  const hit = locked?.byName.get(name);
  if (hit && readJson(path.join(hit.cwd, Filename.manifest))?.name === name)
    return {cwd: hit.cwd};

  // renamed since the last install: the package.json names it
  const names = new Set<string>();
  for (const workspace of locked?.byCwd.values() ?? []) {
    const current = readJson(path.join(workspace.cwd, Filename.manifest))?.name;
    if (current === name)
      return {cwd: workspace.cwd};
    if (typeof current === `string`) {
      names.add(current);
    }
  }

  return {cwd: null, names: [...names].sort()};
}

// --- The minimal project the hooks see --------------------------------------------------------------------

/** Thrown when a plugin hook reads a part of the project the fast path does not hold */
export class FastPathStubAccess extends UsageError {
  constructor(public property: string) {
    super(`A Yarn plugin read ${property}, which enableAfmScriptsFastPath does not provide; set YARN_ENABLE_AFM_SCRIPTS_FAST_PATH=0 for this call, or add it to the fast path's project`);
  }
}

const guard = <T extends object>(what: string, target: T): T => new Proxy(target, {
  get(object, property, receiver) {
    if (typeof property === `symbol` || property === `then` || property === `toJSON` || property in object)
      return Reflect.get(object, property, receiver);
    throw new FastPathStubAccess(`${what}.${property}`);
  },
});

function makeProjectStub(configuration: Configuration, projectCwd: NativePath, pkg: FastPackage): Project {
  const workspaceStub = (target: FastPackage) => guard(`workspace`, {
    project: null as any,
    cwd: npath.toPortablePath(target.cwd),
    relativeCwd: target.relativeCwd,
    anchoredLocator: target.locator,
    locator: target.locator,
    manifest: guard(`manifest`, {
      raw: target.raw,
      name: target.locator,
      version: typeof target.raw.version === `string` ? target.raw.version : null,
      scripts: target.scripts,
    }),
  });

  const targets = [pkg];
  const rootPkg = pkg.cwd === projectCwd ? null : loadPackage(projectCwd, projectCwd);
  if (rootPkg !== null)
    targets.push(rootPkg);

  const workspaces = targets.map(target => ({target, stub: workspaceStub(target)}));
  const root = workspaces.find(({target}) => target.cwd === projectCwd)?.stub ?? null;

  const byCwd = (cwd: PortablePath) => workspaces.find(({target}) => npath.toPortablePath(target.cwd) === cwd)?.stub;
  const byLocator = (locator: Locator) => workspaces.find(({target}) => target.locator.locatorHash === locator.locatorHash)?.stub;

  const project: any = {
    cwd: npath.toPortablePath(projectCwd),
    configuration,
    topLevelWorkspace: root ?? guard(`topLevelWorkspace`, {}),
    tryWorkspaceByLocator: (locator: Locator) => {
      const stub = byLocator(locator);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByLocator(${structUtils.stringifyLocator(locator)})`);
      return stub;
    },
    tryWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.tryWorkspaceByCwd(${cwd})`);
      return stub;
    },
    getWorkspaceByCwd: (cwd: PortablePath) => {
      const stub = byCwd(cwd);
      if (!stub)
        throw new FastPathStubAccess(`project.getWorkspaceByCwd(${cwd})`);
      return stub;
    },
    tryWorkspaceByIdent: () => {
      throw new FastPathStubAccess(`project.tryWorkspaceByIdent`);
    },
  };

  const guarded = guard(`project`, project);
  for (const {stub} of workspaces)
    (stub as any).project = guarded;

  return guarded;
}

// --- Running ----------------------------------------------------------------------------------------------

export type ExecuteFastOptions = {
  configuration: Configuration;
  projectCwd: NativePath;
  /** the command's cwd (binaries run there, as `yarn <bin>` does) */
  cwd: NativePath;
  args: Array<string>;
  /** --inspect, --inspect-brk, --require: for node binaries, as RunCommand passes them */
  nodeArgs?: Array<string>;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
};

export async function executeFastPlan(plan: Exclude<FastPlan, {kind: `missing`}>, {configuration, projectCwd, cwd, args, nodeArgs = [], stdin, stdout, stderr}: ExecuteFastOptions): Promise<number> {
  return await xfs.mktempPromise(async binFolder => {
    const {pkg} = plan;
    const project = makeProjectStub(configuration, projectCwd, pkg);

    if (plan.kind === `bin`) {
      const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder});
      await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

      const result = plan.isNodeScript
        ? await execUtils.pipevp(process.execPath, [...nodeArgs, plan.binaryPath, ...args], {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr})
        : await execUtils.pipevp(plan.binaryPath, args, {cwd: npath.toPortablePath(cwd), env, stdin, stdout, stderr});

      return result.code;
    }

    const env = await scriptUtils.makeScriptEnv({project, locator: pkg.locator, binFolder, lifecycleScript: plan.scriptName});
    await scriptUtils.installBinaries(binFolder, yarnBinaries(pkg, projectCwd));

    // as Yarn: the package's real folder
    const scriptCwd = ppath.dirname(await xfs.realpathPromise(npath.toPortablePath(pkg.manifestPath)));
    const {script, scriptName} = plan;

    const realExecutor = async () => {
      return await execute(script, args, {cwd: scriptCwd, env, stdin, stdout, stderr});
    };

    const executor = await configuration.reduceHook(hooks => {
      return hooks.wrapScriptExecution;
    }, realExecutor, project, pkg.locator, scriptName, {
      script, args, cwd: scriptCwd, env, stdin, stdout, stderr,
    });

    return await executor();
  });
}

// --- install --delta's script runners ---------------------------------------------------------------------
//
// Used by `install --delta` (plugin-nm delta/ci.ts), not by `yarn run`:
//
//   - `runAfmScript`: AFM's way of running a package.json script (afm-core `script_exec`, as `afm run` does), for
//     the workspace install scripts --delta reruns. It runs as `sh -c <script>` from the folder that defines it;
//     PATH holds a `yarn`/`node` wrapper folder, AFM's pinned Node (`bin/node-runtime`), the project root's
//     node_modules/.bin, then the match's `walkBins`, then the inherited PATH; the environment is AFM's: INIT_CWD,
//     PROJECT_CWD, npm_package_*, npm_node_execpath, npm_execpath, and npm_lifecycle_event (the script's name, as
//     Yarn sets it).
//   - `runPackageBuildScript`: Yarn's own runner, for the build of a dependency (see there).
//
// Both predate the fast path above and do not share its code (install --delta rebased onto it).

/**
 * Set to 1 in the environment of the workspace scripts install --delta runs. It was the switch of the delta
 * branch's own fast path; no Yarn code reads it since enableAfmScriptsFastPath (kept so the scripts see the
 * environment they saw before the rebase)
 */
export const AFM_SCRIPTS_ENV = `AFM_YARN_SCRIPTS`;

export type AfmScriptMatch = {
  /** the command string `sh -c` runs */
  script: string;
  /** folder of the package.json that defines it */
  cwd: string;
  packageJson: string;
  packageName: string;
  packageVersion: string;
  /** node_modules/.bin of the package folders from the starting folder up, closest first (project root excluded) */
  walkBins: Array<string>;
};

const isExecutable = (p: string) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const shellQuote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

const writeWrapper = (dir: string, name: string, argv0: string, args: Array<string>) => {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec ${shellQuote(argv0)} ${args.map(shellQuote).join(` `)} "$@"\n`, {mode: 0o755});
};

export type RunAfmScriptOptions = {
  initCwd: string;
  projectCwd: string;
  /** npm_lifecycle_event: the script's name */
  scriptName: string;
  args: Array<string>;
  stdin: Readable | null;
  stdout: Writable;
  stderr: Writable;
  /** extra environment for the script (on top of the inherited one) */
  env?: Record<string, string | undefined>;
};

/** afm `prepare_script` and process run: `sh -c <script> sh <args>` from the defining folder */
export async function runAfmScript(match: AfmScriptMatch, {initCwd, projectCwd, scriptName, args, stdin, stdout, stderr, env: extraEnv}: RunAfmScriptOptions): Promise<number> {
  const wrapDir = fs.mkdtempSync(path.join(os.tmpdir(), `yarn-afm-`));
  try {
    // the Yarn that runs this, as Yarn's own script environment provides it
    const yarnBin = process.argv[1];
    writeWrapper(wrapDir, `yarn`, process.execPath, [yarnBin]);
    writeWrapper(wrapDir, `yarnpkg`, process.execPath, [yarnBin]);
    writeWrapper(wrapDir, `run`, process.execPath, [yarnBin, `run`]);

    const pinnedNode = path.join(projectCwd, `bin/afm-node`);
    const pinnedNodeDir = path.join(projectCwd, `bin/node-runtime`);
    const hasPinnedNode = fs.existsSync(pinnedNode) && fs.existsSync(path.join(pinnedNodeDir, `node`));
    if (!hasPinnedNode)
      writeWrapper(wrapDir, `node`, process.execPath, []);

    const inherited = (process.env.PATH ?? ``).split(path.delimiter).filter(p => p !== `` && p !== pinnedNodeDir);
    const PATH = [
      wrapDir,
      ...(hasPinnedNode ? [pinnedNodeDir] : []),
      path.join(projectCwd, `node_modules/.bin`),
      ...match.walkBins,
      ...inherited,
    ].join(path.delimiter);

    const which = (cmd: string) => {
      for (const d of PATH.split(path.delimiter))
        if (isExecutable(path.join(d, cmd)))
          return path.join(d, cmd);
      return cmd;
    };

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...extraEnv,
      INIT_CWD: initCwd,
      PROJECT_CWD: projectCwd,
      npm_config_user_agent: `yarn-afm`,
      PATH,
      npm_package_json: match.packageJson,
      npm_package_name: match.packageName,
      npm_package_version: match.packageVersion,
      npm_node_execpath: hasPinnedNode ? pinnedNode : process.execPath,
      npm_execpath: which(`afm`),
      // shell code keeps what it inherits (Yarn's executePackageShellcode sets no lifecycle event)
      npm_lifecycle_event: scriptName === `` ? process.env.npm_lifecycle_event : scriptName,
    };
    for (const [k, v] of Object.entries(env))
      if (typeof v === `undefined`)
        delete env[k];

    const script = args.length === 0 || match.script.includes(`$@`) || match.script.includes(`\${@}`)
      ? match.script
      : `${match.script} "$@"`;

    return await new Promise<number>((resolve, reject) => {
      // the process's own streams are handed over as they are (a terminal stays a terminal)
      const inIo = stdin === process.stdin ? `inherit` : stdin ? `pipe` : `ignore`;
      const outIo = stdout === process.stdout ? `inherit` : `pipe`;
      const errIo = stderr === process.stderr ? `inherit` : `pipe`;
      const child = spawn(`sh`, [`-c`, script, `sh`, ...args], {cwd: match.cwd, env, stdio: [inIo, outIo, errIo]});
      if (inIo === `pipe` && stdin && child.stdin)
        stdin.pipe(child.stdin);
      if (outIo === `pipe`)
        child.stdout!.pipe(stdout, {end: false});
      if (errIo === `pipe`)
        child.stderr!.pipe(stderr, {end: false});
      child.on(`error`, reject);
      child.on(`close`, (code, signal) => {
        if (inIo === `pipe` && stdin && child.stdin)
          stdin.unpipe(child.stdin);
        resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
      });
    });
  } finally {
    fs.rmSync(wrapDir, {recursive: true, force: true});
  }
}

/** scriptUtils makePathWrapper (POSIX): `exec "<argv0>" '<arg>'... "$@"` */
const writeYarnWrapper = (dir: string, name: string, argv0: string, args: Array<string> = []) => {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${argv0}" ${args.map(arg => `'${arg.replace(/'/g, `'"'"'`)}'`).join(` `)} "$@"\n`, {mode: 0o755});
};

export type RunPackageBuildOptions = {
  /** Yarn's `configuration.env`: the environment the install started with */
  baseEnv: Record<string, string | undefined>;
  /** Yarn's `configuration.startingCwd` (INIT_CWD) */
  startingCwd: string;
  projectCwd: string;
  packageName: string;
  packageVersion: string;
  /** where Yarn finds the package (NodeModulesLinker.findPackageLocation), for npm_package_json */
  packageLocation: string;
  /** the binaries of the package and its dependencies at their Yarn locations, in Yarn's order (a later one wins) */
  binaries: Array<[name: string, binaryPath: string]>;
  script: string;
  /** npm_lifecycle_event */
  scriptName: string;
  /** the build location */
  cwd: string;
  stdout: Writable;
  stderr: Writable;
};

/**
 * Yarn's build of a dependency (Project build step -> scriptUtils.executePackageScript), without a project,
 * through scriptUtils.makeScriptEnv and @yarnpkg/shell:
 * the environment is makeScriptEnv's for a package locator and the script runs in Yarn's shell from the build
 * location. That is: the environment Yarn started with; a fresh temp bin folder (BERRY_BIN_FOLDER) holding
 * `node`, `run`, `yarn`, `yarnpkg` and `node-gyp` wrappers, then the package's and its dependencies' binaries,
 * prepended to PATH; INIT_CWD, PROJECT_CWD; npm_execpath and npm_node_execpath in that folder; npm_package_name,
 * npm_package_version, npm_package_json; npm_config_user_agent `yarn/<version> npm/? node/<v> <platform> <arch>`
 * (packages check it: esbuild's install.js keeps its JS wrapper only under Yarn); npm_lifecycle_event.
 * No setupScriptEnvironment or wrapScriptExecution hook changes a dependency's build in AFM (plugin-pnp's needs
 * pnp; AFM's plugins pass node_modules scripts through).
 */
export async function runPackageBuildScript(opts: RunPackageBuildOptions): Promise<number> {
  return await xfs.mktempPromise(async binFolder => {
    // Yarn's own environment builder; without a project it leaves out INIT_CWD, PROJECT_CWD and npm_package_*,
    // which it would set from the project and locator
    const env = await scriptUtils.makeScriptEnv({binFolder, lifecycleScript: opts.scriptName, baseEnv: opts.baseEnv});
    env.INIT_CWD = opts.startingCwd;
    env.PROJECT_CWD = opts.projectCwd;
    env.npm_package_name = opts.packageName;
    env.npm_package_version = opts.packageVersion;
    env.npm_package_json = path.join(opts.packageLocation, `package.json`);

    // installBinaries, after makeScriptEnv's wrappers (a dependency's `node-gyp` replaces Yarn's)
    const binaries = new Map<string, string>();
    for (const [name, binaryPath] of opts.binaries)
      binaries.set(name, binaryPath);
    const nBinFolder = npath.fromPortablePath(binFolder);
    for (const [name, binaryPath] of binaries) {
      if (scriptUtils.isNodeScript(npath.toPortablePath(binaryPath)))
        writeYarnWrapper(nBinFolder, name, process.execPath, [binaryPath]);
      else
        writeYarnWrapper(nBinFolder, name, binaryPath, []);
    }

    // Configuration.getSubprocessStreams: the shell gets pass-through streams piped into the log, never the log's
    // own file stream (a stream without an fd yet is no valid stdio for spawn)
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.pipe(opts.stdout, {end: false});
    stderr.pipe(opts.stderr, {end: false});
    try {
      return await execute(opts.script, [], {cwd: npath.toPortablePath(opts.cwd), env, stdin: null, stdout, stderr});
    } finally {
      await Promise.all([stdout, stderr].map(s => new Promise<void>(resolve => {
        s.once(`end`, () => resolve());
        s.end();
        s.resume();
      })));
    }
  });
}
