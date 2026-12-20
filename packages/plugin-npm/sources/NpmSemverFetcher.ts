import {Configuration, Fetcher, FetchOptions, MinimalFetchOptions} from '@yarnpkg/core';
import {structUtils, semverUtils}                                  from '@yarnpkg/core';
import {Locator, MessageName, ReportError}                         from '@yarnpkg/core';
import semver                                                      from 'semver';

import {PROTOCOL}                                                  from './constants';
import {convertTarball}                                            from './npmArchiveUtils';
import * as npmConfigUtils                                         from './npmConfigUtils';
import * as npmHttpUtils                                           from './npmHttpUtils';

const ARTIFACTORY_CONTEXT_PATH = /^(https?:\/\/[^/]+)\/artifactory(\/api\/npm\/)/;

export class NpmSemverFetcher implements Fetcher {
  supports(locator: Locator, opts: MinimalFetchOptions) {
    if (!locator.reference.startsWith(PROTOCOL))
      return false;

    const url = new URL(locator.reference);

    if (!semver.valid(url.pathname))
      return false;
    if (url.searchParams.has(`__archiveUrl`))
      return false;

    return true;
  }

  getLocalPath(locator: Locator, opts: FetchOptions) {
    return null;
  }

  async fetch(locator: Locator, opts: FetchOptions) {
    const expectedChecksum = opts.checksums.get(locator.locatorHash) || null;

    // the integrity of the archive the loader downloads (none when the package comes from the cache or its mirror, or
    // when the install has no use for it: npmArchiveUtils.convertTarball)
    let integrity: string | null = null;

    const [packageFs, releaseFs, checksum] = await opts.cache.fetchPackageFromCache(locator, expectedChecksum, {
      onHit: () => opts.report.reportCacheHit(locator),
      onMiss: () => opts.report.reportCacheMiss(locator, `${structUtils.prettyLocator(opts.project.configuration, locator)} can't be found in the cache and will be fetched from the remote registry`),
      loader: async () => {
        const archive = await this.fetchFromNetwork(locator, opts);
        integrity = archive.integrity;
        return archive.zipFs;
      },
      ...opts.cacheOptions,
    });

    return {
      packageFs,
      releaseFs,
      prefixPath: structUtils.getIdentVendorPath(locator),
      checksum,
      integrity,
    };
  }

  private async fetchFromNetwork(locator: Locator, opts: FetchOptions) {
    const {configuration} = opts.project;
    const urls = NpmSemverFetcher.getFetchUrls(locator, {configuration});

    let sourceBuffer: Buffer | undefined;
    for (const [index, url] of urls.entries()) {
      try {
        sourceBuffer = await npmHttpUtils.get(url, {
          customErrorMessage: npmHttpUtils.customPackageError,
          configuration,
          ident: locator,
        });
        break;
      } catch (error) {
        if (index === urls.length - 1) {
          throw error;
        }
      }
    }

    if (typeof sourceBuffer === `undefined`)
      throw new Error(`Assertion failed: The tarball should have been fetched`);

    return await convertTarball(locator, sourceBuffer, opts);
  }

  // The URLs to try, in order, for a locator without `__archiveUrl`; shared
  // with the nm delta direct fetch so both download the same tarball
  static getFetchUrls(locator: Locator, {configuration}: {configuration: Configuration}) {
    const tarballLayout = npmConfigUtils.getTarballLayout(npmConfigUtils.getScopeRegistry(locator.scope, {configuration}), {configuration});

    const paths = [NpmSemverFetcher.getLocatorPath(locator, tarballLayout)];
    // Entries locked before the registry got a layout carry no `__archiveUrl`
    // even when their tarball only exists under the npm name, which Artifactory
    // keeps serving for every tarball; the checksum still guards the content
    if (tarballLayout !== npmConfigUtils.TarballLayout.NPM)
      paths.push(NpmSemverFetcher.getLocatorPath(locator, npmConfigUtils.TarballLayout.NPM));

    // The npm registry doesn't always support %2f when fetching the package tarballs 🤡
    // OK: https://registry.yarnpkg.com/@emotion%2fbabel-preset-css-prop/-/babel-preset-css-prop-10.0.7.tgz
    // KO: https://registry.yarnpkg.com/@xtuc%2fieee754/-/ieee754-1.2.0.tgz
    return [...new Set(paths.flatMap(path => [path, path.replace(/%2f/g, `/`)]))];
  }

  static isConventionalTarballUrl(locator: Locator, url: string, {configuration}: {configuration: Configuration}) {
    let registry = npmConfigUtils.getScopeRegistry(locator.scope, {configuration});
    const tarballLayout = npmConfigUtils.getTarballLayout(registry, {configuration});
    const path = NpmSemverFetcher.getLocatorUrl(locator, {configuration});

    // From time to time the npm registry returns http urls instead of https 🤡
    url = url.replace(/^https?:(\/\/(?:[^/]+\.)?npmjs.org(?:$|\/))/, `https:$1`);

    // The yarnpkg and npmjs registries are interchangeable for that matter, so we uniformize them
    registry = registry.replace(/^https:\/\/registry\.npmjs\.org($|\/)/, `https://registry.yarnpkg.com$1`);
    url = url.replace(/^https:\/\/registry\.npmjs\.org($|\/)/, `https://registry.yarnpkg.com$1`);

    // Artifactory serves its npm API both with and without the `/artifactory`
    // context path, but only ever returns tarball URLs without it; treating
    // both as the same registry keeps the lockfile identical for users of
    // either form
    if (tarballLayout === npmConfigUtils.TarballLayout.ARTIFACTORY) {
      registry = registry.replace(ARTIFACTORY_CONTEXT_PATH, `$1$2`);
      url = url.replace(ARTIFACTORY_CONTEXT_PATH, `$1$2`);
    }

    if (url === registry + path)
      return true;
    if (url === registry + path.replace(/%2f/g, `/`))
      return true;

    return false;
  }

  static getLocatorUrl(locator: Locator, {configuration}: {configuration: Configuration}) {
    const registry = npmConfigUtils.getScopeRegistry(locator.scope, {configuration});

    return NpmSemverFetcher.getLocatorPath(locator, npmConfigUtils.getTarballLayout(registry, {configuration}));
  }

  private static getLocatorPath(locator: Locator, tarballLayout: npmConfigUtils.TarballLayout) {
    const version = semverUtils.clean(locator.reference.slice(PROTOCOL.length));
    if (version === null)
      throw new ReportError(MessageName.RESOLVER_NOT_FOUND, `The npm semver resolver got selected, but the version isn't semver`);

    const encodedVersion = encodeURIComponent(version);

    // Artifactory names scoped tarballs `@scope/name-version.tgz` where the npm
    // registry uses `name-version.tgz`; the result must be the exact URL the
    // registry returns, or every such package gets an `__archiveUrl`
    const encodedFileName = tarballLayout === npmConfigUtils.TarballLayout.ARTIFACTORY && locator.scope !== null
      ? `@${encodeURIComponent(locator.scope)}%2f${encodeURIComponent(locator.name)}`
      : encodeURIComponent(locator.name);

    return `${npmHttpUtils.getIdentUrl(locator)}/-/${encodedFileName}-${encodedVersion}.tgz`;
  }
}
