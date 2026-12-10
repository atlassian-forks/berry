// Plugin hooks for `install --delta` (AFM). The delta is not Yarn's install: it loads no project, resolves nothing,
// fetches nothing and runs no linker, so Yarn's install hooks (validateProject, validateWorkspace,
// validateProjectAfterInstall, afterAllInstalled, wrapFocusedInstall) have nothing true to be called with. A plugin
// that wants to take part in a delta run adds these hooks to its `hooks`, next to Yarn's:
//
//   wrapDeltaInstall(executor, start)   wraps the whole run, as wrapFocusedInstall wraps an install; `start` is known
//                                       before anything is read (products, cwd, configuration)
//   validateDeltaInstall(context)       after the plan, before anything is written: what changed from A to B.
//                                       `context.fallback(reason)` stops the run and the caller runs a normal install
//   afterDeltaInstall(context, outcome) after the writes, builds and workspace scripts: the path taken and what it
//                                       changed. Not called when the run fell back (the normal install fires Yarn's)
//
// What stays as in Yarn's install:
//   - setupScriptEnvironment and wrapScriptExecution, for every build and workspace script the delta runs (the
//     `yarn run` fast path's runner, afmScripts: a minimal project);
//   - the hooks whose results are in the lockfile (reduceDependency, registerPackageExtensions) or that only matter
//     to a download (wrapNetworkRequest, getNpmAuthenticationHeader, fetchHostedRepository): the delta reads B's
//     lockfile and the cache, so they have nothing to add;
//   - the exact path (exact.ts) is Yarn's own install of B in-process: Yarn's install hooks fire inside it, as well
//     as these (outcome.path `exact`).
//
// A plugin with any of Yarn's install hooks and none of these, and not in `deltaIgnoredPlugins`, is listed on every run ("install hooks not run under
// --delta"); `deltaPluginsWithoutHooks: fallback` makes such a plugin stop the run instead. Yarn's own plugins (those
// bundled with Yarn) are not listed: their install hooks are about resolution, fetch and link, which the delta stands in for.
import {Configuration} from '@yarnpkg/core';

import type {DeltaResult} from './ci';

/** Yarn's install hooks: a plugin with one of them and no delta hook does not take part in a delta run */
export const INSTALL_HOOKS = [`validateProject`, `validateWorkspace`, `validateProjectAfterInstall`, `afterAllInstalled`, `wrapFocusedInstall`] as const;
export const DELTA_HOOKS = [`wrapDeltaInstall`, `validateDeltaInstall`, `afterDeltaInstall`] as const;
/** A guard reason that starts with this falls back to a normal install, never the exact path (ci.ts exactPathFor) */
export const PLUGIN_STOP = `a plugin stopped install --delta`;

export type DeltaInstallStart = {
  /** the project's folder (native path) */
  cwd: string;
  configuration: Configuration;
  /** the products the install stands in for (`workspaces focus-recursive <products>`); empty for a whole-repo install */
  products: Array<string>;
  /** false for a dry run: nothing is written and afterDeltaInstall is not called */
  apply: boolean;
};

export type DeltaInstallContext = DeltaInstallStart & {
  /** A (the bake's commit) and B (HEAD) */
  commits: {a: string, b: string};
  /** what changed from A to B: files, workspace manifest fields, lockfile entries (DeltaResult.source) */
  source: DeltaResult[`source`];
  /** a workspace's package.json as written at A or B (`.` or the workspace's folder), null when it has none there.
   * Read when asked */
  manifestAt: (workspace: string, side: `a` | `b`) => any | null;
  /** B's workspaces (folder -> name) from B's lockfile. Read when asked */
  workspacesB: () => Map<string, string>;
  /** stops the run before anything is written; the caller runs a normal install */
  fallback: (reason: string) => never;
};

export type DeltaInstallOutcome = {
  path: `fast` | `exact`;
  /** node_modules folders written or removed */
  folders: DeltaResult[`folders`];
  builds: DeltaResult[`builds`];
  /** the workspace install scripts the run ran again */
  scripts: DeltaResult[`scripts`];
  applied: DeltaResult[`applied`];
  timings: Record<string, number>;
  counts: Record<string, number>;
};

export interface DeltaHooks {
  wrapDeltaInstall?: (executor: () => Promise<DeltaResult>, start: DeltaInstallStart) => Promise<() => Promise<DeltaResult>>;
  validateDeltaInstall?: (context: DeltaInstallContext) => Promise<void> | void;
  afterDeltaInstall?: (context: DeltaInstallContext, outcome: DeltaInstallOutcome) => Promise<void> | void;
}

export class PluginStop extends Error {}

export function pluginHooksEnabled() {
  return process.env.NM_DELTA_PLUGIN_HOOKS !== `0`;
}

/** The configuration the hooks get: one load per process, shared with the delta's script runner (ci.ts) */
let loaded: Promise<Configuration> | null = null;
export function deltaConfiguration(cwd: string, plugins: any): Promise<Configuration> {
  const {npath} = require(`@yarnpkg/fslib`);
  loaded ??= Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
  return loaded;
}

/** The plugins with one of Yarn's install hooks and no delta hook. Yarn's own plugins (the bundle's, `builtins`: the
 * PluginConfiguration's names) are left out, whatever a project's own plugins are named */
export function pluginsWithoutDeltaHooks(configuration: Configuration, builtins: Set<string>): Array<{name: string, hooks: Array<string>}> {
  // the project's word that these plugins' install hooks have nothing to do under --delta
  const ignored = new Set<string>(configuration.get(`deltaIgnoredPlugins`) ?? []);
  const out: Array<{name: string, hooks: Array<string>}> = [];
  for (const [name, plugin] of configuration.plugins) {
    if (builtins.has(name) || name.startsWith(`@@`) || ignored.has(name))
      continue;
    const hooks = (plugin.hooks ?? {}) as Record<string, unknown>;
    if (DELTA_HOOKS.some(h => typeof hooks[h] === `function`))
      continue;
    const install = INSTALL_HOOKS.filter(h => typeof hooks[h] === `function`);
    if (install.length > 0)
      out.push({name, hooks: install});
  }
  return out;
}

export function describePlugins(list: Array<{name: string, hooks: Array<string>}>) {
  return list.map(p => `${p.name} (${p.hooks.join(`, `)})`).join(`, `);
}

export async function wrapRun(start: DeltaInstallStart, run: () => Promise<DeltaResult>): Promise<DeltaResult> {
  const executor = await start.configuration.reduceHook((hooks: DeltaHooks) => hooks.wrapDeltaInstall, run, start);
  return await executor();
}

export async function validateRun(context: DeltaInstallContext) {
  await context.configuration.triggerHook((hooks: DeltaHooks) => hooks.validateDeltaInstall, context);
}

export async function afterRun(context: DeltaInstallContext, outcome: DeltaInstallOutcome) {
  await context.configuration.triggerHook((hooks: DeltaHooks) => hooks.afterDeltaInstall, context, outcome);
}
