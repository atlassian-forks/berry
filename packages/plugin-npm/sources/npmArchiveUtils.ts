import {FetchOptions, Locator, structUtils, tgzUtils} from '@yarnpkg/core';

/**
 * The cache archive of an npm tarball the fetchers downloaded (Yarn's conversion), and the tarball's integrity,
 * checked against the lockfile's while it is converted, before the archive goes into the cache
 * (Project.checkArchiveIntegrity). The integrity is null when the install has no use for it, or when the project
 * isn't one that keeps a lockfile integrity (`install --delta`'s fetches give a stand-in)
 */
export async function convertTarball(locator: Locator, tgz: Buffer, opts: FetchOptions) {
  const integrityPromise = typeof opts.project.checkArchiveIntegrity === `function`
    ? opts.project.checkArchiveIntegrity(locator, tgz, {cache: opts.cache})
    : Promise.resolve(null);

  const zipPromise = tgzUtils.convertToZip(tgz, {
    configuration: opts.project.configuration,
    prefixPath: structUtils.getIdentVendorPath(locator),
    stripComponents: 1,
  });

  const [integrity, zipFs] = await Promise.allSettled([integrityPromise, zipPromise]);

  if (integrity.status === `rejected`) {
    if (zipFs.status === `fulfilled`)
      zipFs.value.discardAndClose();

    throw integrity.reason;
  }

  if (zipFs.status === `rejected`)
    throw zipFs.reason;

  return {zipFs: zipFs.value, integrity: integrity.value};
}
