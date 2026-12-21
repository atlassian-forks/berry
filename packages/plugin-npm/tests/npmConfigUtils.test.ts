import {structUtils}       from '@yarnpkg/core';
import {npmConfigUtils}    from '@yarnpkg/plugin-npm';

import {makeConfiguration} from './_makeConfiguration';

const REGISTRY = `https://registry.example.org`;

describe(`npmConfigUtils.getAuthConfiguration`, () => {
  it(`keeps the top-level auth when a registry entry only sets the tarball layout`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      npmAuthToken: `top-level-token`,
      npmRegistries: {[REGISTRY]: {npmTarballLayout: `artifactory`}},
    }, configuration.startingCwd, {overwrite: true});

    const auth = npmConfigUtils.getAuthConfiguration(REGISTRY, {configuration, ident: structUtils.makeIdent(`scope`, `name`)});

    expect(auth.get(`npmAuthToken`)).toEqual(`top-level-token`);
  });

  it(`uses the registry entry when it sets its own auth`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      npmAuthToken: `top-level-token`,
      npmRegistries: {[REGISTRY]: {npmAuthToken: `registry-token`, npmTarballLayout: `artifactory`}},
    }, configuration.startingCwd, {overwrite: true});

    const auth = npmConfigUtils.getAuthConfiguration(REGISTRY, {configuration});

    expect(auth.get(`npmAuthToken`)).toEqual(`registry-token`);
  });
});

describe(`npmConfigUtils.getTarballLayout`, () => {
  it(`uses the registry's layout by default`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      npmRegistries: {[REGISTRY]: {npmTarballLayout: `artifactory`}},
    }, configuration.startingCwd, {overwrite: true});

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`artifactory`);
  });

  it(`uses the npm layout when enableNpmTarballLayout is false`, async () => {
    const configuration = await makeConfiguration();
    configuration.useWithSource(`test`, {
      enableNpmTarballLayout: false,
      npmRegistries: {[REGISTRY]: {npmTarballLayout: `artifactory`}},
    }, configuration.startingCwd, {overwrite: true});

    expect(npmConfigUtils.getTarballLayout(REGISTRY, {configuration})).toEqual(`npm`);
  });
});
