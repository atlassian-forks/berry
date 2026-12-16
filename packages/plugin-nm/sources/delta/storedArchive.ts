// Stage verified tarballs directly when possible. Unsupported packages use Yarn's uncompressed ZIP.

import {Configuration, hashUtils, structUtils, tgzUtils}                    from '@yarnpkg/core';
import {AliasFS, FakeFS, Filename, LazyFS, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import {ZipFS}                                                              from '@yarnpkg/libzip';
import {mkdtemp}                                                            from 'fs/promises';
import path                                                                 from 'path';
import {workerData}                                                         from 'worker_threads';

import type {StageTarball, StagedPackage}                                   from './tarStage';

export type StoredArchive = {
  fs: FakeFS<PortablePath>;
  prefix: PortablePath;
  release: () => void;
};

/** A tarball read into a stored archive, in Yarn's worker pool */
export async function storedArchiveOf(configuration: Configuration, pkg: any, tgz: Buffer): Promise<StoredArchive> {
  const root: PortablePath | undefined = workerData?.afmArchiveRoot;
  const tmpFolder = root
    ? npath.toPortablePath(await mkdtemp(path.join(npath.fromPortablePath(root), `item-`)))
    : await xfs.mktempPromise();
  const tmpFile = ppath.join(tmpFolder, `archive.zip` as Filename);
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
  const tmpFile = ppath.join(tmpFolder, `archive.zip` as Filename);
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

export type Prepared = {
  staged?: StagedPackage;
  integrity: string;
  archive: StoredArchive | null;
  error: unknown;
  /** how long the check and the reading took (ms) */
  verifyMs: number;
  storeMs: number;
};

export async function prepareArchive(configuration: Configuration, pkg: any, tgz: Buffer, expected: string, stage?: StageTarball): Promise<Prepared> {
  const tv = Date.now();
  const integrity = await hashUtils.makeArchiveIntegrity(tgz);
  const verifyMs = Date.now() - tv;
  if (integrity !== expected)
    return {integrity, archive: null, error: null, verifyMs, storeMs: 0};
  if (stage) {
    const staged = await stage(tgz, structUtils.getIdentVendorPath(pkg));
    if (staged)
      return {integrity, staged, archive: null, error: null, verifyMs, storeMs: 0};
  }
  const ts = Date.now();
  try {
    return {integrity, archive: await storedArchiveOf(configuration, pkg, tgz), error: null, verifyMs, storeMs: Date.now() - ts};
  } catch (error) {
    return {integrity, archive: null, error, verifyMs, storeMs: Date.now() - ts};
  }
}
