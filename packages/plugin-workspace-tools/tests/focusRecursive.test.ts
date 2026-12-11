/* eslint-disable arca/import-ordering */
// Must come first: the TS transform here does not hoist jest.mock above the imports
import './focusRecursiveCoreMock';

import {parseResolution}                           from '@yarnpkg/parsers';
import {Cli}                                       from 'clipanion';

import {WorkspacesFocusRecursiveCommand, WARNINGS} from '../sources/commands/focusRecursive';

import {createMockWorkspaces}                      from './focusRecursiveMocks';

import {
  Configuration,
  Cache,
  type CommandContext,
  MessageName,
  Project,
  StreamReport,
} from '@yarnpkg/core';


describe(`WorkspacesFocusRecursiveCommand`, () => {
  let command: WorkspacesFocusRecursiveCommand;
  let mocks: ReturnType<typeof createMockWorkspaces>;

  beforeEach(() => {
    command = new WorkspacesFocusRecursiveCommand();
    mocks = createMockWorkspaces();
    (Cache.find as jest.Mock).mockResolvedValue({});
    (Configuration.find as jest.Mock).mockResolvedValue({
      values: new Map([]),
      reduceHook: jest.fn(async (_get, executor) => executor),
      format: jest.fn(),
      get: jest.fn(),
    });
    (Project.find as jest.Mock).mockResolvedValue({
      project: mocks.mockProject,
    });
    command.context = {cwd: `/mock/path`, plugins: {}} as CommandContext;
  });

  describe(`lockfile-only updates`, () => {
    beforeEach(() => {
      command.cli = Object.assign(new Cli<CommandContext>(), {
        run: jest.fn<Promise<number>, [Array<string>, Partial<CommandContext>?]>(),
      });
    });

    it.each([0, 1])(
      `delegates before loading the conflicted project and returns exit %s`,
      async exitCode => {
        command.mode = `update-lockfile`;
        const previousEnv = {
          AFM_YARN_INSTALL_MODE: process.env.AFM_YARN_INSTALL_MODE,
        };
        const run = jest.spyOn(command.cli, `run`).mockImplementation(async () => {
          expect(process.env.AFM_YARN_INSTALL_MODE).toBe(`update-lockfile`);
          return exitCode;
        });
        expect(await command.execute()).toBe(exitCode);
        expect(run).toHaveBeenCalledWith([`install`, `--mode`, `update-lockfile`]);
        expect(Project.find).not.toHaveBeenCalled();
        for (const [name, value] of Object.entries(previousEnv)) {
          expect(process.env[name]).toBe(value);
        }
      },
    );

    it(`restores the install environment when Yarn throws`, async () => {
      command.mode = `update-lockfile`;
      const previousEnv = {...process.env};
      try {
        delete process.env.AFM_YARN_INSTALL_MODE;
        jest.spyOn(command.cli, `run`).mockRejectedValue(new Error(`Yarn failed`));
        await expect(command.execute()).rejects.toThrow(`Yarn failed`);
        expect(process.env.AFM_YARN_INSTALL_MODE).toBeUndefined();
      } finally {
        process.env = previousEnv;
      }
    });
  });

  describe(`getWorkspacesToInstall`, () => {
    it(`should include all workspaces when no product names are specified`, () => {
      command.productPackageNames = [];
      const {workspacesToInstall, workspacesToInstallWithoutDevDeps} =
        command.getWorkspacesToInstall(mocks.mockProject as Project);
      expect(workspacesToInstall).toEqual(new Set(mocks.mockProject.workspaces));
      expect(workspacesToInstallWithoutDevDeps).toEqual(new Set());
    });

    it(`should handle product-a with its direct dependency on product-c/nested`, () => {
      command.productPackageNames = [`@product/product-a`];
      const {workspacesToInstall, workspacesToInstallWithoutDevDeps} =
        command.getWorkspacesToInstall(mocks.mockProject as Project);
      expect(workspacesToInstall).toEqual(
        new Set([
          mocks.mockRootWorkspace,
          mocks.mockProductAWorkspace,
          mocks.mockProductANestedWorkspace,
          mocks.mockPipelineDefinitionsWorkspace,
        ]),
      );
      expect(workspacesToInstallWithoutDevDeps).toEqual(
        new Set([mocks.mockProductCNestedWorkspace, mocks.mockSingletonPkg]),
      );
    });

    it(`should handle product-b with its direct dependency on product-c/nested`, () => {
      command.productPackageNames = [`@product/product-b`];
      const {workspacesToInstall, workspacesToInstallWithoutDevDeps} =
        command.getWorkspacesToInstall(mocks.mockProject as Project);
      expect(workspacesToInstall).toEqual(
        new Set([
          mocks.mockRootWorkspace,
          mocks.mockProductBWorkspace,
          mocks.mockProductBNestedWorkspace,
          mocks.mockPipelineDefinitionsWorkspace,
        ]),
      );
      expect(workspacesToInstallWithoutDevDeps).toEqual(
        new Set([mocks.mockProductCNestedWorkspace, mocks.mockSingletonPkg]),
      );
    });

    it(`should handle product-c which has no workspace dependencies`, () => {
      command.productPackageNames = [`@product/product-c`];
      const {workspacesToInstall, workspacesToInstallWithoutDevDeps} =
        command.getWorkspacesToInstall(mocks.mockProject as Project);
      expect(workspacesToInstall).toEqual(
        new Set([
          mocks.mockRootWorkspace,
          mocks.mockProductCWorkspace,
          mocks.mockProductCNestedWorkspace,
          mocks.mockPipelineDefinitionsWorkspace,
        ]),
      );
      expect(workspacesToInstallWithoutDevDeps).toEqual(new Set([mocks.mockSingletonPkg]));
    });

    it(`should handle non-enrolled product-d correctly`, () => {
      command.productPackageNames = [`@product/product-d`];
      const {workspacesToInstall, workspacesToInstallWithoutDevDeps} =
        command.getWorkspacesToInstall(mocks.mockProject as Project);
      expect(workspacesToInstall).toEqual(
        new Set([
          mocks.mockRootWorkspace,
          mocks.mockProductDWorkspace,
          mocks.mockProductDNestedWorkspace,
          mocks.mockPipelineDefinitionsWorkspace,
        ]),
      );
      expect(workspacesToInstallWithoutDevDeps).toEqual(new Set());
    });
  });

  describe(`setEnrolledAndNonEnrolledProducts`, () => {
    it(`should identify all products correctly when none are specified`, () => {
      command.productPackageNames = [];
      command.setEnrolledAndNonEnrolledProducts(mocks.mockProject as Project);
      expect(command.enrolledAndNonEnrolledProducts).toEqual({
        enrolledProducts: [`product-a`, `product-b`, `product-c`, `pipeline-definitions`],
        enrolledProductNames: [
          `@product/product-a`,
          `@product/product-b`,
          `@product/product-c`,
          `@product/pipeline-definitions`,
        ],
        enrolledProductsInSelection: [],
        enrolledProductNamesInSelection: [],
        nonEnrolledProducts: [`product-d`],
        nonEnrolledProductNames: [`@product/product-d`],
        nonEnrolledProductNamesInSelection: [],
        nonEnrolledProductsInSelection: [],
      });
    });

    it(`should identify a single enrolled product correctly`, () => {
      command.productPackageNames = [`@product/product-a`];
      command.setEnrolledAndNonEnrolledProducts(mocks.mockProject as Project);
      expect(command.enrolledAndNonEnrolledProducts).toEqual({
        enrolledProducts: [`product-a`, `product-b`, `product-c`, `pipeline-definitions`],
        enrolledProductNames: [
          `@product/product-a`,
          `@product/product-b`,
          `@product/product-c`,
          `@product/pipeline-definitions`,
        ],
        enrolledProductsInSelection: [`product-a`],
        enrolledProductNamesInSelection: [`@product/product-a`],
        nonEnrolledProducts: [`product-d`],
        nonEnrolledProductNames: [`@product/product-d`],
        nonEnrolledProductNamesInSelection: [],
        nonEnrolledProductsInSelection: [],
      });
    });

    it(`should identify a single non-enrolled product correctly`, () => {
      command.productPackageNames = [`@product/product-d`];
      command.setEnrolledAndNonEnrolledProducts(mocks.mockProject as Project);
      expect(command.enrolledAndNonEnrolledProducts).toEqual({
        enrolledProducts: [`product-a`, `product-b`, `product-c`, `pipeline-definitions`],
        enrolledProductNames: [
          `@product/product-a`,
          `@product/product-b`,
          `@product/product-c`,
          `@product/pipeline-definitions`,
        ],
        enrolledProductNamesInSelection: [],
        enrolledProductsInSelection: [],
        nonEnrolledProducts: [`product-d`],
        nonEnrolledProductNames: [`@product/product-d`],
        nonEnrolledProductNamesInSelection: [`@product/product-d`],
        nonEnrolledProductsInSelection: [`product-d`],
      });
    });

    it(`should handle mixed enrolled and non-enrolled product selection`, () => {
      command.productPackageNames = [`@product/product-a`, `@product/product-d`];
      command.setEnrolledAndNonEnrolledProducts(mocks.mockProject as Project);
      expect(command.enrolledAndNonEnrolledProducts).toEqual({
        enrolledProducts: [`product-a`, `product-b`, `product-c`, `pipeline-definitions`],
        enrolledProductNames: [
          `@product/product-a`,
          `@product/product-b`,
          `@product/product-c`,
          `@product/pipeline-definitions`,
        ],
        enrolledProductNamesInSelection: [`@product/product-a`],
        enrolledProductsInSelection: [`product-a`],
        nonEnrolledProducts: [`product-d`],
        nonEnrolledProductNames: [`@product/product-d`],
        nonEnrolledProductNamesInSelection: [`@product/product-d`],
        nonEnrolledProductsInSelection: [`product-d`],
      });
    });
  });

  describe(`Singleton package enforcement`, () => {
    it(`should apply singleton resolutions when installing an enrolled product`, async () => {
      command.productPackageNames = [`@product/product-a`];
      await command.execute();
      expect(mocks.mockProject.topLevelWorkspace!.manifest!.resolutions).toEqual([
        {
          pattern: parseResolution(`singleton-pkg`),
          reference: `workspace:^`,
        },
      ]);
    });

    it(`should apply singleton resolutions when installing a non-enrolled product`, async () => {
      command.productPackageNames = [`@product/product-d`];
      await command.execute();
      expect(mocks.mockProject.topLevelWorkspace!.manifest!.resolutions).toEqual([
        {
          pattern: parseResolution(`singleton-pkg`),
          reference: `2.0.0`,
        },
      ]);
    });

    it(`should apply singleton resolutions when installing an enrolled and non-enrolled product`, async () => {
      command.productPackageNames = [`@product/product-a`, `@product/product-d`];
      await command.execute();
      expect(mocks.mockProject.topLevelWorkspace!.manifest!.resolutions).toEqual([
        {
          pattern: parseResolution(`singleton-pkg`),
          reference: `2.0.0`,
        },
      ]);
    });

    it(`should apply singleton resolutions when installing an enrolled and non-enrolled product`, async () => {
      command.productPackageNames = [`@product/product-d`, `@product/product-a`];
      await command.execute();
      expect(mocks.mockProject.topLevelWorkspace!.manifest!.resolutions).toEqual([
        {
          pattern: parseResolution(`singleton-pkg`),
          reference: `2.0.0`,
        },
      ]);
    });
  });

  describe(`Install warnings`, () => {
    it(`should not display a warning when installing an enrolled product`, async () => {
      command.productPackageNames = [`@product/product-a`];
      await command.execute();
      expect(command.installWarning).toBeUndefined();
    });

    it(`should not display a warning when installing a non-enrolled product`, async () => {
      command.productPackageNames = [`@product/product-d`];
      await command.execute();
      expect(command.installWarning).toBeUndefined();
    });

    it(`should display a warning when performing a global install which has non-enrolled products`, async () => {
      command.productPackageNames = [];
      await command.execute();
      expect(command.installWarning).toEqual(WARNINGS.GLOBAL_INSTALL_HAS_NON_ENROLLED_PRODUCTS);
    });

    it(`should display a warning when installing a single enrolled product and a single non-enrolled product`, async () => {
      command.productPackageNames = [`@product/product-a`, `@product/product-d`];
      await command.execute();
      expect(command.installWarning).toEqual(
        WARNINGS.INSTALL_HAS_ENROLLED_AND_SINGLE_NON_ENROLLED_PRODUCTS_IN_SELECTION,
      );
    });

    it(`should display a warning when installing a single enrolled product and multiple non-enrolled products`, async () => {
      command.productPackageNames = [
        `@product/product-a`,
        `@product/product-d`,
        `@product/product-e`,
      ];
      await command.execute();
      expect(command.installWarning).toEqual(
        WARNINGS.INSTALL_HAS_ENROLLED_AND_SINGLE_NON_ENROLLED_PRODUCTS_IN_SELECTION,
      );
    });

    // Yarn exits 1 when anything is reported as an error, so these warnings must not fail the install
    it.each<[string, Array<string>]>([
      [`a global install which has non-enrolled products`, []],
      [
        `installing an enrolled product and a non-enrolled product`,
        [`@product/product-a`, `@product/product-d`],
      ],
    ])(`should report a warning, not an error, for %s`, async (_, productPackageNames) => {
      command.mode = `trust-lockfile`;
      command.productPackageNames = productPackageNames;
      await command.execute();
      const {results} = (StreamReport.start as jest.Mock).mock;
      const report = await results[results.length - 1]!.value;
      expect(report.reportWarning).toHaveBeenCalledWith(
        MessageName.UNNAMED,
        expect.stringContaining(`Warning: `),
      );
      expect(report.reportError).not.toHaveBeenCalled();
    });
  });

  describe(`Installing dependencies`, () => {
    // Everything the command changes before installing is part of what Yarn hashes to tell whether the install is up
    // to date, so the install can be skipped when nothing changed since the last one
    it(`should let Yarn skip the install when it is up to date`, async () => {
      command.mode = `trust-lockfile`;
      command.productPackageNames = [`@product/product-a`];
      await command.execute();
      expect(mocks.mockProject.install).toHaveBeenLastCalledWith(
        expect.objectContaining({persistProject: false, skipIfUpToDate: true}),
      );
    });
  });
});
