import {Configuration, structUtils} from '@yarnpkg/core';
import {PortablePath, ppath, xfs}   from '@yarnpkg/fslib';
import NpmPlugin, {npmConfigUtils}  from '@yarnpkg/plugin-npm';

import {makeConfiguration}          from './_makeConfiguration';

const REGISTRY = `https://registry.example.org`;
const OTHER_REGISTRY = `https://other.example.org`;

describe(`npmConfigUtils.getAuthConfiguration`, () => {
  it(`keeps the top-level auth when a registry entry sets no auth field`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      npmAuthToken: `top-level-token`,
      npmRegistries: {[REGISTRY]: {}},
    }, configuration.startingCwd, {overwrite: true});

    const auth = npmConfigUtils.getAuthConfiguration(REGISTRY, {configuration, ident: structUtils.makeIdent(`scope`, `name`)});

    expect(auth.get(`npmAuthToken`)).toEqual(`top-level-token`);
  });

  it(`uses the registry entry when it sets its own auth`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      npmAuthToken: `top-level-token`,
      npmRegistries: {[REGISTRY]: {npmAuthToken: `registry-token`}},
    }, configuration.startingCwd, {overwrite: true});

    const auth = npmConfigUtils.getAuthConfiguration(REGISTRY, {configuration});

    expect(auth.get(`npmAuthToken`)).toEqual(`registry-token`);
  });
});

describe(`npmConfigUtils.getTarballLayout`, () => {
  const withSetting = async (artifactoryLayoutRegistries: unknown) => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {artifactoryLayoutRegistries}, configuration.startingCwd, {overwrite: true});
    return configuration;
  };

  it(`uses the npm layout by default`, async () => {
    const configuration = await makeConfiguration();

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`npm`);
  });

  it(`uses the artifactory layout for the listed registries only`, async () => {
    const configuration = await withSetting([`${REGISTRY}/`]);

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`artifactory`);
    expect(npmConfigUtils.getTarballLayout(`${REGISTRY}/`, {configuration})).toEqual(`artifactory`);
    expect(npmConfigUtils.getTarballLayout(OTHER_REGISTRY, {configuration})).toEqual(`npm`);
  });

  it(`matches a protocol-less entry`, async () => {
    const configuration = await withSetting([REGISTRY.replace(/^https:/, ``)]);

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`artifactory`);
  });

  it(`uses the npm layout when the setting is false`, async () => {
    const configuration = await withSetting(false);

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`npm`);
  });

  it(`rejects a value that is neither a list of URLs nor false`, async () => {
    const configuration = await withSetting(true);

    expect(() => npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toThrow(/list of registry URLs or false/);
  });
});

describe(`artifactoryLayoutRegistries in rc files`, () => {
  // <root>/.yarnrc.yml lists REGISTRY; <root>/nested is a project with its own lockfile
  const withProjects = async <T>(nestedRc: string | null, cb: (dirs: {root: PortablePath, nested: PortablePath}) => Promise<T>) => {
    return await xfs.mktempPromise(async root => {
      const nested = ppath.join(root, `nested`);
      await xfs.mkdirPromise(nested);

      await xfs.writeFilePromise(ppath.join(root, `.yarnrc.yml`), `artifactoryLayoutRegistries:\n  - ${REGISTRY}\n`);
      for (const dir of [root, nested]) {
        await xfs.writeFilePromise(ppath.join(dir, `package.json`), `{}`);
        await xfs.writeFilePromise(ppath.join(dir, `yarn.lock`), ``);
      }

      if (nestedRc !== null)
        await xfs.writeFilePromise(ppath.join(nested, `.yarnrc.yml`), nestedRc);

      return await cb({root, nested});
    });
  };

  const getLayout = async (cwd: PortablePath, registry = REGISTRY) => {
    const configuration = await Configuration.find(cwd, {
      modules: new Map([[`@yarnpkg/plugin-npm`, NpmPlugin]]),
      plugins: new Set([`@yarnpkg/plugin-npm`]),
    });

    return npmConfigUtils.getTarballLayout(registry, {configuration});
  };

  it(`applies to the project whose rc file sets it`, async () => {
    await withProjects(null, async ({root}) => {
      expect(await getLayout(root)).toEqual(`artifactory`);
    });
  });

  it(`isn't inherited by a nested project`, async () => {
    await withProjects(null, async ({nested}) => {
      expect(await getLayout(nested)).toEqual(`npm`);
    });
  });

  it(`applies to a nested project that sets it itself`, async () => {
    await withProjects(`artifactoryLayoutRegistries:\n  - ${REGISTRY}\n`, async ({nested}) => {
      expect(await getLayout(nested)).toEqual(`artifactory`);
    });
  });

  it(`gives a nested project that sets its own list none of the parent's entries`, async () => {
    await withProjects(`artifactoryLayoutRegistries:\n  - ${OTHER_REGISTRY}\n`, async ({nested}) => {
      expect(await getLayout(nested, OTHER_REGISTRY)).toEqual(`artifactory`);
      expect(await getLayout(nested, REGISTRY)).toEqual(`npm`);
    });
  });

  it(`gives a nested project that sets an empty list none of the parent's entries`, async () => {
    await withProjects(`artifactoryLayoutRegistries: []\n`, async ({nested}) => {
      expect(await getLayout(nested)).toEqual(`npm`);
    });
  });

  it(`accepts false in a rc file`, async () => {
    await withProjects(`artifactoryLayoutRegistries: false\n`, async ({nested}) => {
      expect(await getLayout(nested)).toEqual(`npm`);
    });
  });
});
