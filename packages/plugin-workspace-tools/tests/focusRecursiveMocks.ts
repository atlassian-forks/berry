import {type Project, type Workspace, type Ident} from '@yarnpkg/core';
import {structUtils}                              from '@yarnpkg/core';

type DeepPartial<T> = T extends object ? {[P in keyof T]?: DeepPartial<T[P]>} : T;

/**
 * Mock Workspace Structure to test the plugin functionality.
 * This structure simulates a monorepo with multiple products, some of which are fully enrolled into local consumption.
 *
 * Project workspace structure:
 *
 * - product-a (fully enrolled into local consumption, 1 nested package)
 *   └── product-a/nested-pkg (depends on product-c/nested)
 *
 * - product-b (fully enrolled into local consumption, 1 nested package)
 *   └── product-b/nested-pkg (depends on product-c/nested)
 *
 * - product-c (fully enrolled into local consumption, 1 nested package)
 *   └── product-c/nested-pkg (depends on singleton-pkg)
 *
 * - product-d (not enrolled into local consumption, 1 nested package)
 *   └── product-d/nested-pkg (only external dependencies)
 *
 * - product-e (not enrolled into local consumption, no nested packages)
 *   └── only external dependencies
 *
 * - singleton-pkg (represents a singleton package used by product-c)
 *
 * Dependencies flow:
 * product-a/nested → product-c/nested
 * product-b/nested → product-c/nested
 * product-c/nested → singleton-pkg
 * product-d/nested → only external dependencies (not enrolled)
 * product-e → only external dependencies (not enrolled)
 */

type MockWorkspaces = {
  mockProject: DeepPartial<Project>;
  mockRootWorkspace: DeepPartial<Workspace>;

  // Product A (depends on Product C nested)
  mockProductAWorkspace: DeepPartial<Workspace>;
  mockProductANestedWorkspace: DeepPartial<Workspace>;

  // Product B (depends on Product C nested)
  mockProductBWorkspace: DeepPartial<Workspace>;
  mockProductBNestedWorkspace: DeepPartial<Workspace>;

  // Product C (Base workspace with no dependencies)
  mockProductCWorkspace: DeepPartial<Workspace>;
  mockProductCNestedWorkspace: DeepPartial<Workspace>;

  // Product D (not enrolled, npm deps only)
  mockProductDWorkspace: DeepPartial<Workspace>;
  mockProductDNestedWorkspace: DeepPartial<Workspace>;

  // Product E (not enrolled, npm deps only)
  mockProductEWorkspace: DeepPartial<Workspace>;

  // Singleton package (used by Product C)
  mockSingletonPkg: DeepPartial<Workspace>;

  // Pipeline definitions (used by all products)
  mockPipelineDefinitionsWorkspace: DeepPartial<Workspace>;
};

export function createMockWorkspaces(): MockWorkspaces {
  const mockSingletonPkg: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `singleton-pkg`,
        atlassian: {
          singleton: true,
        },
        dependencies: {},
      },
      name: structUtils.parseIdent(`singleton-pkg`),
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `singleton-pkg`,
    cwd: `/mock/path/singleton-pkg`,
  };

  const mockProductCNestedWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product-c/nested`,
        dependencies: {},
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-c/packages/nested`,
    cwd: `/mock/path/product-c/packages/nested`,
    workspacesCwds: new Set(),
  };
  const mockProductCWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/product-c`,
        dependencies: {
          '@singleton-pkg': `workspace:*`,
        },
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-c`,
    cwd: `/mock/path/product-c`,
    workspacesCwds: new Set([mockProductCNestedWorkspace.cwd, mockSingletonPkg.cwd]),
    getRecursiveWorkspaceChildren: () => [mockProductCNestedWorkspace, mockSingletonPkg],
  };
  const mockProductBNestedWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product-b/nested`,
        dependencies: {
          '@product-c/nested': `workspace:*`,
          'jest-when': `1.0.0`,
        },
        devDependencies: {
          '@storybook/react': `1.0.0`,
          '@types/jest-when': `1.0.0`,
        },
      },
      dependencies: new Map([[`jest-when`, `1.0.0`]]),
      devDependencies: new Map([
        [`@storybook/react@1.0.0`, structUtils.parseDescriptor(`@storybook/react`)],
        [`@types/jest-when@1.0.0`, structUtils.parseDescriptor(`@types/jest-when`)],
      ]),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-b/packages/nested`,
    cwd: `/mock/path/product-b/packages/nested`,
    workspacesCwds: new Set([mockProductCNestedWorkspace.cwd]),
  };
  const mockProductBWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/product-b`,
        dependencies: {},
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-b`,
    cwd: `/mock/path/product-b`,
    workspacesCwds: new Set([
      mockProductBNestedWorkspace.cwd,
      mockProductCNestedWorkspace.cwd,
      mockSingletonPkg.cwd,
    ]),
    getRecursiveWorkspaceChildren: () => [
      mockProductBNestedWorkspace,
      mockProductCNestedWorkspace,
      mockSingletonPkg,
    ],
  };

  const mockProductANestedWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product-a/nested`,
        dependencies: {
          '@product-c/nested': `workspace:*`,
        },
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-a/packages/nested`,
    cwd: `/mock/path/product-a/packages/nested`,
    workspacesCwds: new Set([mockProductCNestedWorkspace.cwd]),
  };
  const mockProductAWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/product-a`,
        workspaces: [`packages/*`, mockSingletonPkg.relativeCwd],
        dependencies: {},
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-a`,
    cwd: `/mock/path/product-a`,
    workspacesCwds: new Set([
      mockProductANestedWorkspace.cwd,
      mockProductCNestedWorkspace.cwd,
      mockSingletonPkg.cwd,
    ]),
    getRecursiveWorkspaceChildren: () => [
      mockProductANestedWorkspace,
      mockProductCNestedWorkspace,
      mockSingletonPkg,
    ],
  };

  const mockProductDNestedWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product-d/nested`,
        dependencies: {},
      },
      dependencies: new Map([[`external-package`, `1.0.0`]]),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-d/packages/nested`,
    cwd: `/mock/path/product-d/packages/nested`,
    workspacesCwds: new Set(),
  };
  const mockProductDWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/product-d`,
        dependencies: {
          // Dependencies to singleton packages
          'singleton-pkg': `2.0.0`, // Note: This does not use the workspace protocol
        },
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-d`,
    cwd: `/mock/path/product-d`,
    workspacesCwds: new Set([mockProductDNestedWorkspace.cwd]),
    getRecursiveWorkspaceChildren: () => [mockProductDNestedWorkspace],
  };

  const mockProductEWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/product-e`,
        dependencies: {},
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `product-e`,
    cwd: `/mock/path/product-e`,
    workspacesCwds: new Set(),
    getRecursiveWorkspaceChildren: () => [],
  };

  const mockPipelineDefinitionsWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `@product/pipeline-definitions`,
        dependencies: {},
      },
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: `pipeline-definitions`,
    cwd: `/mock/path/pipeline-definitions`,
    workspacesCwds: new Set(),
    getRecursiveWorkspaceChildren: () => [],
  };

  const mockRootWorkspace: DeepPartial<Workspace> = {
    manifest: {
      raw: {
        name: `root`,
        workspaces: [`product-a`, `product-b`, `product-c`, `product-d`, `pipeline-definitions`],
        fullyEnrolledProducts: [`product-a`, `product-b`, `product-c`, `pipeline-definitions`], // Note: product-d is not enrolled
      },
      resolutions: [],
      dependencies: new Map(),
      devDependencies: new Map(),
      peerDependencies: new Map(),
      peerDependenciesMeta: new Map(),
      dependenciesMeta: new Map(),
      scripts: new Map(),
    },
    relativeCwd: ``,
    cwd: `/mock/path`,
    getRecursiveWorkspaceDependencies: () => [],
  };

  const mockProject: DeepPartial<Project> = {
    // AFM's .yarnrc.yml setting (pipeline-definitions was hard-coded in the plugin)
    configuration: {
      get: ((key: string) => (key === `focusRecursiveAlwaysInclude` ? [`@product/pipeline-definitions`] : undefined)) as any,
    },
    topLevelWorkspace: mockRootWorkspace,
    workspaces: [
      mockProductAWorkspace,
      mockProductBWorkspace,
      mockProductCWorkspace,
      mockProductDWorkspace,
      mockProductANestedWorkspace,
      mockProductBNestedWorkspace,
      mockProductCNestedWorkspace,
      mockProductDNestedWorkspace,
      mockPipelineDefinitionsWorkspace,
      mockSingletonPkg,
    ],

    getWorkspaceByIdent: jest.fn((ident: Ident) => {
      const workspaces = {
        '@product/product-a': mockProductAWorkspace,
        '@product/product-b': mockProductBWorkspace,
        '@product/product-c': mockProductCWorkspace,
        '@product/product-d': mockProductDWorkspace,
        '@product/product-e': mockProductEWorkspace,
        '@product/pipeline-definitions': mockPipelineDefinitionsWorkspace,
      };
      return workspaces[structUtils.stringifyIdent(ident) as keyof typeof workspaces] || null;
    }),
    restoreInstallState: jest.fn(),
    install: jest.fn(),
  };

  // In Yarn, the project is accessible via the workspace which is why we set it here
  [
    mockRootWorkspace,
    mockProductAWorkspace,
    mockProductBWorkspace,
    mockProductCWorkspace,
    mockProductDWorkspace,
    mockProductANestedWorkspace,
    mockProductBNestedWorkspace,
    mockProductCNestedWorkspace,
    mockProductDNestedWorkspace,
    mockProductEWorkspace,
    mockPipelineDefinitionsWorkspace,
    mockSingletonPkg,
  ].forEach(workspace => {
    // @ts-expect-error - the mocks are partial workspaces
    workspace.project = mockProject as Project;
  });

  return {
    mockProject,
    mockRootWorkspace,
    mockProductAWorkspace,
    mockProductBWorkspace,
    mockProductCWorkspace,
    mockProductDWorkspace,
    mockProductANestedWorkspace,
    mockProductBNestedWorkspace,
    mockProductCNestedWorkspace,
    mockProductDNestedWorkspace,
    mockProductEWorkspace,
    mockSingletonPkg,
    mockPipelineDefinitionsWorkspace,
  };
}
