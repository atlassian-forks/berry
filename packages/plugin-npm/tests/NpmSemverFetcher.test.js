import {structUtils}       from '@yarnpkg/core';
import {PortablePath}      from '@yarnpkg/fslib';

import {NpmSemverFetcher}  from '../sources/NpmSemverFetcher';

import {makeConfiguration} from './_makeConfiguration';

describe(`NpmSemverFetcher`, () => {
  describe(`isConventionalTarballUrl`, () => {
    it(`it should detect a conventional path (foo)`, async () => {
      const configuration = await makeConfiguration();

      const locator = structUtils.makeLocator(structUtils.makeIdent(null, `foo`), `npm:1.0.0`);
      const url = `${configuration.get(`npmRegistryServer`)}/foo/-/foo-1.0.0.tgz`;

      expect(NpmSemverFetcher.isConventionalTarballUrl(locator, url, {configuration})).toEqual(true);
    });

    it(`it should detect a conventional path (@scope/foo)`, async () => {
      const configuration = await makeConfiguration();

      const locator = structUtils.makeLocator(structUtils.makeIdent(`scope`, `foo`), `npm:1.0.0`);
      const url = `${configuration.get(`npmRegistryServer`)}/@scope/foo/-/foo-1.0.0.tgz`;

      expect(NpmSemverFetcher.isConventionalTarballUrl(locator, url, {configuration})).toEqual(true);
    });

    it(`it should detect a conventional path (@scope%2ffoo)`, async () => {
      const configuration = await makeConfiguration();

      const locator = structUtils.makeLocator(structUtils.makeIdent(`scope`, `foo`), `npm:1.0.0`);
      const url = `${configuration.get(`npmRegistryServer`)}/@scope%2ffoo/-/foo-1.0.0.tgz`;

      expect(NpmSemverFetcher.isConventionalTarballUrl(locator, url, {configuration})).toEqual(true);
    });

    it(`it should detect non-conventional path (different registry)`, async () => {
      const configuration = await makeConfiguration();

      const locator = structUtils.makeLocator(structUtils.makeIdent(null, `foo`), `npm:1.0.0`);
      const url = `https://not-the-right-registry/foo/-/foo-1.0.0.tgz`;

      expect(NpmSemverFetcher.isConventionalTarballUrl(locator, url, {configuration})).toEqual(false);
    });

    it(`it should detect non-conventional path (different path)`, async () => {
      const configuration = await makeConfiguration();

      const locator = structUtils.makeLocator(structUtils.makeIdent(null, `foo`), `npm:1.0.0`);
      const url = `${configuration.get(`npmRegistryServer`)}/archives/foo/foo-1.0.0.tgz`;

      expect(NpmSemverFetcher.isConventionalTarballUrl(locator, url, {configuration})).toEqual(false);
    });
  });
  describe(`npmTarballLayout: artifactory`, () => {
    const REGISTRY = `https://packages.example.com/api/npm/local-npm`;

    const makeArtifactoryConfiguration = async ({registry = REGISTRY, layoutRegistry = registry} = {}) => {
      const configuration = await makeConfiguration();

      configuration.use(`<test>`, {
        npmRegistryServer: registry,
        npmRegistries: {[layoutRegistry]: {npmTarballLayout: `artifactory`}},
      }, PortablePath.root, {overwrite: true});

      return configuration;
    };

    const scoped = structUtils.makeLocator(structUtils.makeIdent(`scope`, `foo`), `npm:1.0.0`);
    const unscoped = structUtils.makeLocator(structUtils.makeIdent(null, `foo`), `npm:1.0.0`);

    it(`should build the doubled-scope tarball URL for scoped packages`, async () => {
      const configuration = await makeArtifactoryConfiguration();

      expect(NpmSemverFetcher.getLocatorUrl(scoped, {configuration})).toEqual(`/@scope%2ffoo/-/@scope%2ffoo-1.0.0.tgz`);
    });

    it(`should leave unscoped packages unchanged`, async () => {
      const configuration = await makeArtifactoryConfiguration();

      expect(NpmSemverFetcher.getLocatorUrl(unscoped, {configuration})).toEqual(`/foo/-/foo-1.0.0.tgz`);
      expect(NpmSemverFetcher.isConventionalTarballUrl(unscoped, `${REGISTRY}/foo/-/foo-1.0.0.tgz`, {configuration})).toEqual(true);
    });

    it(`should detect the doubled-scope URL as conventional`, async () => {
      const configuration = await makeArtifactoryConfiguration();

      expect(NpmSemverFetcher.isConventionalTarballUrl(scoped, `${REGISTRY}/@scope/foo/-/@scope/foo-1.0.0.tgz`, {configuration})).toEqual(true);
    });

    it(`should detect the npm-layout URL as non-conventional`, async () => {
      const configuration = await makeArtifactoryConfiguration();

      expect(NpmSemverFetcher.isConventionalTarballUrl(scoped, `${REGISTRY}/@scope/foo/-/foo-1.0.0.tgz`, {configuration})).toEqual(false);
    });

    it(`should match a returned URL without /artifactory against a registry configured with it`, async () => {
      const configuration = await makeArtifactoryConfiguration({registry: `https://packages.example.com/artifactory/api/npm/local-npm`});

      expect(NpmSemverFetcher.isConventionalTarballUrl(scoped, `${REGISTRY}/@scope/foo/-/@scope/foo-1.0.0.tgz`, {configuration})).toEqual(true);
    });

    it(`should detect a tarball on another repository as non-conventional`, async () => {
      const configuration = await makeArtifactoryConfiguration();

      expect(NpmSemverFetcher.isConventionalTarballUrl(scoped, `https://packages.example.com/api/npm/other-npm/@scope/foo/-/@scope/foo-1.0.0.tgz`, {configuration})).toEqual(false);
    });

    it(`should only apply to the registry it is configured for`, async () => {
      const configuration = await makeArtifactoryConfiguration({layoutRegistry: `https://packages.example.com/api/npm/other-npm`});

      expect(NpmSemverFetcher.getLocatorUrl(scoped, {configuration})).toEqual(`/@scope%2ffoo/-/foo-1.0.0.tgz`);
      expect(NpmSemverFetcher.isConventionalTarballUrl(scoped, `${REGISTRY}/@scope/foo/-/@scope/foo-1.0.0.tgz`, {configuration})).toEqual(false);
    });

    it(`should reject unknown layouts`, async () => {
      const configuration = await makeConfiguration();

      expect(() => configuration.use(`<test>`, {
        npmRegistries: {[REGISTRY]: {npmTarballLayout: `nexus`}},
      }, PortablePath.root, {overwrite: true})).toThrow(/expected one of npm, artifactory/);
    });
  });
});
