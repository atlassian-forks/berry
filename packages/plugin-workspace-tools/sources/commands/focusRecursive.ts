import {BaseCommand}                                                                                     from '@yarnpkg/cli';
import {Cache, Configuration, formatUtils, InstallMode, MessageName, Project, StreamReport, structUtils} from '@yarnpkg/core';
import type {InstallOptions, Manifest, Workspace}                                                        from '@yarnpkg/core';
import {Command, Option, Usage}                                                                          from 'clipanion';

import {isSingletonManifest, selectFocus, singletonReference}                                            from '../focusRecursive';
import type {FocusClass}                                                                                 from '../focusRecursive';

// Moved from AFM's @atlassian/yarn-plugin-workspaces-focus-recursive with its behaviour unchanged: `afm install`
// (afm-tools afm_install) and plugin-nm's delta bake run it. The selection and singleton rules live in
// ../focusRecursive so that delta reads the same ones.

export interface FocusRecursiveHooks {
  /**
   * Wraps the focused install of `workspaces focus-recursive` (not its `--mode update-lockfile` path): AFM's
   * script-metrics plugin times it. Gets the install and returns what runs in its place
   */
  wrapFocusedInstall?: (executor: () => Promise<number>, project: Project) => Promise<() => Promise<number>>;
}

export const WARNINGS = {
  GLOBAL_INSTALL_HAS_NON_ENROLLED_PRODUCTS: `0`,
  INSTALL_HAS_MULTIPLE_NON_ENROLLED_PRODUCTS_IN_SELECTION: `1`,
  INSTALL_HAS_ENROLLED_AND_SINGLE_NON_ENROLLED_PRODUCTS_IN_SELECTION: `2`,
} as const;

export type WarningType = (typeof WARNINGS)[keyof typeof WARNINGS];

export function getInstallWarningMessage(
  installWarning: WarningType | undefined,
  enrolledProductsInSelection: Array<string>,
  nonEnrolledProducts: Array<string>,
  nonEnrolledProductsInSelection: Array<string>,
): string {
  switch (installWarning) {
    case WARNINGS.GLOBAL_INSTALL_HAS_NON_ENROLLED_PRODUCTS:
      return `Warning: Not all products being installed are fully enrolled into local consumption (${nonEnrolledProducts.join(`, `)}).` +
        `\nSingleton package resolutions will be applied using 'workspace:^' versions via in-memory resolutions.` +
        `\nThis could lead to unexpected behavior in products that are not fully enrolled into local consumption `;
    case WARNINGS.INSTALL_HAS_MULTIPLE_NON_ENROLLED_PRODUCTS_IN_SELECTION:
      return `Warning: Not all products being installed are fully enrolled into local consumption (${nonEnrolledProducts.join(`, `)}).` +
        `\nSingleton package resolutions will not be applied, which could lead to unexpected behavior in all products being installed.` +
        `\nTry installing a single product instead.`;
    case WARNINGS.INSTALL_HAS_ENROLLED_AND_SINGLE_NON_ENROLLED_PRODUCTS_IN_SELECTION:
      return `Warning: A mix of enrolled and non enrolled products have been selected for installation.` +
        `\nSingleton package resolutions will be applied using versions specified in '${nonEnrolledProductsInSelection[0]}/package.json' via in-memory resolutions.` +
        `\nThis could lead to unexpected behavior in products that are fully enrolled into local consumption (${enrolledProductsInSelection.join(`, `)}).` +
        `\nTry installing a single product instead.`;
    default:
      return ``;
  }
}

type EnrolledAndNonEnrolledProducts = {
  /** products in the root's `workspaces` that its `fullyEnrolledProducts` lists (e.g. platform) */
  enrolledProducts: Array<string>;
  /** their package names (e.g. @product/platform) */
  enrolledProductNames: Array<string>;
  /** the enrolled ones selected for installation (`afm install <product-1> <product-2>`) */
  enrolledProductsInSelection: Array<string>;
  enrolledProductNamesInSelection: Array<string>;
  /** products in the root's `workspaces` not yet fully enrolled (a product joining the root lockfile starts so) */
  nonEnrolledProducts: Array<string>;
  nonEnrolledProductNames: Array<string>;
  nonEnrolledProductsInSelection: Array<string>;
  nonEnrolledProductNamesInSelection: Array<string>;
};

type WorkspacesToInstall = {
  workspacesToInstall: Set<Workspace>;
  workspacesToInstallWithoutDevDeps: Set<Workspace>;
};

/**
 * Edits a workspace's manifest in memory for its class; ../focusRecursive focusView is the same edit on a raw
 * manifest (tests/focusRecursiveRules.test.ts holds them together). Peer dependencies are cleared by the caller
 */
export function applyFocusClass(manifest: Manifest, cls: FocusClass, production: boolean): void {
  if (cls === `full`) {
    if (production)
      manifest.devDependencies.clear();
    return;
  }

  if (cls === `runtime`) {
    for (const [identHash, descriptor] of manifest.devDependencies)
      if (descriptor.scope !== `types`)
        manifest.devDependencies.delete(identHash);
    return;
  }

  manifest.installConfig = manifest.installConfig || {};
  manifest.installConfig.selfReferences = false;
  manifest.dependencies.clear();
  manifest.dependenciesMeta.clear();
  manifest.devDependencies.clear();
  manifest.scripts.clear();
}

export class WorkspacesFocusRecursiveCommand extends BaseCommand {
  static paths = [
    [`workspaces`, `focus-recursive`],
  ];

  static usage: Usage = Command.Usage({
    category: `Workspace-related commands`,
    description: `install products, all their child workspaces and the singleton resolutions they need`,
    details: `
      This command installs the given product workspaces as if they were the only ones in the project: the root, each product and its recursive child workspaces inside its folder keep all their dependencies; the root's recursive \`workspace:\` dependencies and the products' child workspaces outside their folders keep their dependencies but only the \`@types/*\` devDependencies; every other workspace is installed with no dependencies. Peer dependencies are dropped from every workspace.

      Singleton workspaces (\`atlassian.singleton: true\`, or published ones) get an in-memory resolution. The workspaces named by \`focusRecursiveAlwaysInclude\` are installed with every product.

      If no product is given, every workspace is installed.
    `,
  });

  production = Option.Boolean(`--production`, false, {
    description: `Only install regular dependencies by omitting dev dependencies`,
  });

  verbose = Option.Boolean(`--verbose`, false, {
    description: `Enable verbose logging for debugging purposes`,
  });

  mode = Option.String<`default` | `update-lockfile` | `skip-build` | `trust-lockfile`>(`--mode`, {
    description: `Change what artifacts installs generate.`,
  });

  /** product package names, e.g. ['@product/platform']; none: every workspace is installed */
  productPackageNames = Option.Rest();

  installWarning: WarningType | undefined = undefined;

  enrolledAndNonEnrolledProducts: EnrolledAndNonEnrolledProducts = {
    enrolledProducts: [],
    enrolledProductNames: [],
    enrolledProductsInSelection: [],
    enrolledProductNamesInSelection: [],
    nonEnrolledProducts: [],
    nonEnrolledProductNames: [],
    nonEnrolledProductsInSelection: [],
    nonEnrolledProductNamesInSelection: [],
  };

  logMessage(message: string): void {
    if (this.verbose) {
      console.log(message);
    }
  }

  getWorkspacesToInstall(project: Project): WorkspacesToInstall {
    if (this.productPackageNames.length === 0) {
      this.logMessage(`No product package names specified, installing all workspaces`);
      return {
        workspacesToInstall: new Set(project.workspaces),
        workspacesToInstallWithoutDevDeps: new Set(),
      };
    }

    // the workspaces the selection can place, by relativeCwd (the key selectFocus compares paths on)
    const known = new Map<string, Workspace>();
    const top = project.topLevelWorkspace;
    known.set(top.relativeCwd, top);

    const closure: Array<string> = [];
    for (const wsDependency of top.getRecursiveWorkspaceDependencies({dependencies: [`dependencies`]})) {
      this.logMessage(`Found 'workspace:' dependency '${wsDependency.manifest.raw.name}' in root package.json`);
      known.set(wsDependency.relativeCwd, wsDependency);
      closure.push(wsDependency.relativeCwd);
    }

    const uniqueProductPackageNames = Array.from(new Set([
      ...this.productPackageNames,
      ...project.configuration.get(`focusRecursiveAlwaysInclude`),
    ]));

    const productPaths: Array<string> = [];
    const descendants = new Map<string, Array<string>>();
    for (const name of uniqueProductPackageNames) {
      const productWorkspace = project.getWorkspaceByIdent(structUtils.parseIdent(name));
      if (!productWorkspace)
        throw new Error(`Workspace '${name}' not found`);

      known.set(productWorkspace.relativeCwd, productWorkspace);
      productPaths.push(productWorkspace.relativeCwd);

      const children = productWorkspace.getRecursiveWorkspaceChildren();
      for (const child of children)
        known.set(child.relativeCwd, child);
      descendants.set(productWorkspace.relativeCwd, children.map(child => child.relativeCwd));
    }

    const classOf = selectFocus(productPaths, closure, p => descendants.get(p) ?? [], top.relativeCwd);

    const workspacesToInstall = new Set<Workspace>();
    const workspacesToInstallWithoutDevDeps = new Set<Workspace>();
    for (const [p, workspace] of known) {
      const cls = classOf(p);
      if (cls === `full`) {
        workspacesToInstall.add(workspace);
      } else if (cls === `runtime`) {
        workspacesToInstallWithoutDevDeps.add(workspace);
      }
    }

    return {workspacesToInstall, workspacesToInstallWithoutDevDeps};
  }

  setEnrolledAndNonEnrolledProducts(project: Project): void {
    const {workspaces: allProducts, fullyEnrolledProducts} = project.topLevelWorkspace.manifest.raw as {workspaces: Array<string>, fullyEnrolledProducts: Array<string>};

    const enrolledProducts = allProducts.filter(p => fullyEnrolledProducts.includes(p));
    const enrolledProductNames = enrolledProducts.map(p => `@product/${p}`);
    const enrolledProductNamesInSelection = this.productPackageNames.filter(p => enrolledProductNames.includes(p));
    const enrolledProductsInSelection = enrolledProductNamesInSelection.map(p => p.replace(`@product/`, ``));

    const nonEnrolledProducts = allProducts.filter(p => !fullyEnrolledProducts.includes(p));
    const nonEnrolledProductNames = nonEnrolledProducts.map(p => `@product/${p}`);
    const nonEnrolledProductNamesInSelection = this.productPackageNames.filter(p => nonEnrolledProductNames.includes(p));
    const nonEnrolledProductsInSelection = nonEnrolledProductNamesInSelection.map(p => p.replace(`@product/`, ``));

    this.enrolledAndNonEnrolledProducts = {
      enrolledProducts,
      enrolledProductNames,
      enrolledProductsInSelection,
      enrolledProductNamesInSelection,
      nonEnrolledProducts,
      nonEnrolledProductNames,
      nonEnrolledProductNamesInSelection,
      nonEnrolledProductsInSelection,
    };
  }

  /** the resolution one product gives a singleton (null or undefined: none) */
  singletonReferenceFromProduct(productName: string, workspace: Workspace): string | null {
    const productWorkspace = workspace.project.getWorkspaceByIdent(structUtils.parseIdent(productName));
    return singletonReference(structUtils.stringifyIdent(workspace.manifest.name!), workspace.cwd, productWorkspace.workspacesCwds, productWorkspace.manifest.raw);
  }

  getSingletonResolutionVersionToApply(workspace: Workspace): string | null | undefined {
    const pkgName = structUtils.stringifyIdent(workspace.manifest.name!);

    const {
      enrolledProductNamesInSelection,
      nonEnrolledProductNames,
      nonEnrolledProductNamesInSelection,
    } = this.enrolledAndNonEnrolledProducts;

    // a full install installs every product, so every singleton is the workspace
    if (this.productPackageNames.length === 0) {
      this.logMessage(`${pkgName}: Using 'workspace:^' resolution as a full install will be performed`);

      if (nonEnrolledProductNames.length)
        this.installWarning = WARNINGS.GLOBAL_INSTALL_HAS_NON_ENROLLED_PRODUCTS;

      return `workspace:^`;
    }

    if (this.productPackageNames.length === 1)
      return this.singletonReferenceFromProduct(this.productPackageNames[0], workspace);

    // several products: `workspace:^` when all are enrolled, the one non-enrolled product's range when there is one,
    // and no resolution when several are not enrolled (no single range can be right for all of them)
    if (nonEnrolledProductNamesInSelection.length === 0) {
      this.logMessage(`${pkgName}: Using 'workspace:^' as all selected products are fully enrolled.`);
      return `workspace:^`;
    }

    if (nonEnrolledProductNamesInSelection.length === 1) {
      if (enrolledProductNamesInSelection.length)
        this.installWarning = WARNINGS.INSTALL_HAS_ENROLLED_AND_SINGLE_NON_ENROLLED_PRODUCTS_IN_SELECTION;

      return this.singletonReferenceFromProduct(nonEnrolledProductNamesInSelection[0], workspace);
    }

    this.installWarning = WARNINGS.INSTALL_HAS_MULTIPLE_NON_ENROLLED_PRODUCTS_IN_SELECTION;

    return null;
  }

  logInstallWarnings(report: StreamReport, configuration: Configuration): void {
    const {nonEnrolledProducts, nonEnrolledProductsInSelection, enrolledProductsInSelection} = this.enrolledAndNonEnrolledProducts;

    const warningMessage = getInstallWarningMessage(
      this.installWarning,
      enrolledProductsInSelection,
      nonEnrolledProducts,
      nonEnrolledProductsInSelection,
    );

    // a warning, not an error: any reported error makes Yarn exit 1, which failed every all-products install once a
    // root workspace was not fully enrolled
    if (warningMessage) {
      report.reportWarning(MessageName.UNNAMED, formatUtils.pretty(configuration, warningMessage, `yellow`));
    }
  }

  async runInstall(project: Project, installOptions: InstallOptions, includeLogs: boolean): Promise<void> {
    // how AFM's Yarn plugins tell which install is running
    process.env.AFM_YARN_INSTALL_MODE = installOptions.mode;

    if (includeLogs === false) {
      // @ts-expect-error - StreamReport keeps these private
      installOptions.report.includeInfos = false;
      // @ts-expect-error - StreamReport keeps these private
      installOptions.report.includeWarnings = false;
    }

    await project.install(installOptions);

    if (includeLogs === false) {
      // @ts-expect-error - StreamReport keeps these private
      installOptions.report.includeInfos = true;
      // @ts-expect-error - StreamReport keeps these private
      installOptions.report.includeWarnings = true;
    }

    // kept as AFM's plugin had it (Node stores the string `undefined`)
    process.env.AFM_YARN_INSTALL_MODE = undefined;
  }

  /** Updates the lockfile first (30-60 seconds), unless the mode trusts it */
  async updateLockfile(report: StreamReport, project: Project, configuration: Configuration, cache: Cache): Promise<void> {
    // an `afm` CLI older than the `--mode` flag updated the lockfile itself
    if (this.mode === undefined) {
      report.reportWarning(
        MessageName.UNNAMED,
        formatUtils.pretty(
          configuration,
          `AFM CLI is outdated. Please update to the latest version. See 'go/afm-cli' for more information.`,
          `yellow`,
        ),
      );
      return;
    }

    if (this.mode === `trust-lockfile`) {
      report.reportInfo(MessageName.UNNAMED, formatUtils.pretty(configuration, `Trusting global lockfile is up to date...`, `blue`));
      return;
    }

    report.reportInfo(MessageName.UNNAMED, formatUtils.pretty(configuration, `Updating global lockfile...`, `blue`));

    await this.runInstall(
      project,
      {report, cache, mode: InstallMode.UpdateLockfile},
      // the focused install below reports its own logs
      false,
    );
  }

  async installDependencies(report: StreamReport, project: Project, configuration: Configuration, cache: Cache): Promise<void> {
    this.setEnrolledAndNonEnrolledProducts(project);

    const {workspacesToInstall, workspacesToInstallWithoutDevDeps} = this.getWorkspacesToInstall(project);

    const installableSingletonWorkspaces: Array<Workspace> = [];

    for (const workspace of project.workspaces) {
      // peer dependencies do not change the node_modules layout here, and dropping them speeds up resolution
      workspace.manifest.peerDependencies.clear();
      workspace.manifest.peerDependenciesMeta.clear();

      if (isSingletonManifest(workspace.manifest.raw))
        installableSingletonWorkspaces.push(workspace);

      const cls = workspacesToInstall.has(workspace) ? `full` : workspacesToInstallWithoutDevDeps.has(workspace) ? `runtime` : `cleared`;
      applyFocusClass(workspace.manifest, cls, this.production);
    }

    const existingResolutions = [...project.topLevelWorkspace.manifest.resolutions];

    if (installableSingletonWorkspaces.length > 0) {
      this.logMessage(`\nAdding virtual singleton resolutions for ${installableSingletonWorkspaces.length} packages...`);

      for (const workspace of installableSingletonWorkspaces) {
        const fullName = structUtils.stringifyIdent(workspace.manifest.name!);

        this.logMessage(`\n${fullName}: Getting resolution version to apply ...`);

        const resolutionVersionToApply = this.getSingletonResolutionVersionToApply(workspace);
        if (!resolutionVersionToApply) {
          this.logMessage(`${fullName}: Skipping resolution no version could be determined`);
          continue;
        }

        project.topLevelWorkspace.manifest.resolutions.push({
          pattern: {descriptor: {fullName}},
          reference: resolutionVersionToApply,
        });
      }
    }

    if (this.verbose) {
      const newResolutions = project.topLevelWorkspace.manifest.resolutions.filter(resolution => existingResolutions.indexOf(resolution) === -1);
      this.logMessage(`\nApplied ${newResolutions.length} new resolutions`);
      for (const newResolution of newResolutions) {
        this.logMessage(`${newResolution.pattern.descriptor.fullName}@${newResolution.reference}`);
      }
    }

    this.logInstallWarnings(report, configuration);

    await this.runInstall(
      project,
      // what this command changed (the stripped dependencies, the pushed resolutions) is part of what Yarn hashes to
      // tell whether the install is up to date
      {report, cache, persistProject: false, skipIfUpToDate: true},
      true,
    );
  }

  /**
   * The lockfile update and the focused install share one report, but the project shrinks between them: cache hits
   * the first recorded for packages the second no longer has crash its fetch report ("Cannot read properties of
   * undefined (reading 'reference')" when the cache is stale and the lockfile needs updating)
   */
  resetCacheHitsAndMisses(report: StreamReport): void {
    report.cacheHits = new Set();
    report.cacheMisses = new Set();
  }

  async execute(): Promise<number> {
    if (this.mode === `update-lockfile`) {
      // Yarn's install command repairs lockfile conflicts before Project.find parses the file
      const previousEnv = {
        AFM_YARN_INSTALL_MODE: process.env.AFM_YARN_INSTALL_MODE,
      };
      process.env.AFM_YARN_INSTALL_MODE = this.mode;
      try {
        return await this.cli.run([`install`, `--mode`, `update-lockfile`]);
      } finally {
        for (const [name, value] of Object.entries(previousEnv)) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }
    }

    const configuration = await Configuration.find(this.context.cwd, this.context.plugins);
    const {project} = await Project.find(configuration, this.context.cwd);
    const cache = await Cache.find(configuration);

    await project.restoreInstallState({
      restoreResolutions: false,
    });

    const execute = async (): Promise<number> => {
      const report = await StreamReport.start({
        configuration,
        json: false,
        stdout: this.context.stdout,
        forceSectionAlignment: true,
        includeVersion: true,
        includeLogs: true,
      }, async report => {
        await this.updateLockfile(report, project, configuration, cache);

        this.resetCacheHitsAndMisses(report);

        await this.installDependencies(report, project, configuration, cache);
      });

      return report.exitCode();
    };

    const executor = await configuration.reduceHook((hooks: FocusRecursiveHooks) => hooks.wrapFocusedInstall, execute, project);
    return executor();
  }
}
