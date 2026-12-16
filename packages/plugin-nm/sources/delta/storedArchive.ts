// install --delta: a tarball with a lockfile integrity, checked against it, then read in Yarn's worker pool into a
// stored archive the writers read out (apply.ts readOut), as the zip route's archives are.
//
// The archive is the one Yarn's fetch makes from the tarball (tgzUtils.convertToZip: the same worker, the same tar
// reading, the same files and modes), but stored: compressionLevel 0, since the lockfile checksum, which needs the
// project's compression level, is not what is checked here (the integrity is). A temporary file, removed once read
// out (or when the process exits); ZipFS opens it only if the writers can't read it.

import {Configuration, hashUtils, structUtils, tgzUtils}   from '@yarnpkg/core';
import {AliasFS, FakeFS, LazyFS, PortablePath, ppath, xfs} from '@yarnpkg/fslib';
import {ZipFS}                                             from '@yarnpkg/libzip';

export type StoredArchive = {
  fs: FakeFS<PortablePath>;
  prefix: PortablePath;
  release: () => void;
};

/** A tarball read into a stored archive, in Yarn's worker pool */
export async function storedArchiveOf(configuration: Configuration, pkg: any, tgz: Buffer): Promise<StoredArchive> {
  const root = require('node:worker_threads').workerData?.afmArchiveRoot;
  const tmpFolder = root ? await require('fs').promises.mkdtemp(root + '/item-') : await xfs.mktempPromise();
  const tmpFile = ppath.join(tmpFolder, `archive.zip`);
  const prefixPath = structUtils.getIdentVendorPath(pkg);
  try {
    await tgzUtils.getTaskPoolForConfiguration(configuration).run({tmpFile, tgz, compressionLevel: 0, extractBufferOpts: {prefixPath, stripComponents: 1}});
  } catch (error) {
    xfs.removePromise(tmpFolder).catch(() => {});
    throw error;
  }
  return openStoredArchive(tmpFolder, pkg);
}

export function openStoredArchive(tmpFolder: PortablePath, pkg: any): StoredArchive {
  const tmpFile = ppath.join(tmpFolder, 'archive.zip');
  const prefixPath = structUtils.getIdentVendorPath(pkg);
  let zipFs: ZipFS | null = null;
  const lazyFs = new LazyFS<PortablePath>(() => zipFs ??= new ZipFS(tmpFile, {readOnly: true}), ppath);
  let released = false;
  return {
    fs: new AliasFS(tmpFile, {baseFs: lazyFs, pathUtils: ppath}) as FakeFS<PortablePath>,
    prefix: ppath.resolve(PortablePath.root, prefixPath),
    release: () => {
      if (released)
        return;
      released = true;
      zipFs?.discardAndClose();
      zipFs = null;
      xfs.removePromise(tmpFolder).catch(() => {});
    },
  };
}

/** A tarball's integrity (hashUtils.makeArchiveIntegrity), and its stored archive when that is the integrity
 * `expected` (null: it isn't, or the reading failed: `error`) */
export type Prepared = {
  integrity: string;
  archive: StoredArchive | null;
  error: unknown;
  /** how long the check and the reading took (ms) */
  verifyMs: number;
  storeMs: number;
};

export async function prepareArchive(configuration: Configuration, pkg: any, tgz: Buffer, expected: string): Promise<Prepared> {
  const tv = Date.now();
  const integrity = await hashUtils.makeArchiveIntegrity(tgz);
  const verifyMs = Date.now() - tv;
  if (integrity !== expected)
    return {integrity, archive: null, error: null, verifyMs, storeMs: 0};
  const ts = Date.now();
  try {
    return {integrity, archive: await storedArchiveOf(configuration, pkg, tgz), error: null, verifyMs, storeMs: Date.now() - ts};
  } catch (error) {
    return {integrity, archive: null, error, verifyMs, storeMs: Date.now() - ts};
  }
}
