import {npath, ppath, xfs, PortablePath} from '@yarnpkg/fslib';
import * as tar                          from 'tar';
import zlib                              from 'zlib';

import {AsyncPool}                       from '../sources/TaskPool';
import * as tgzUtils                     from '../sources/tgzUtils';

const fixture = (name: string) => xfs.readFilePromise(npath.toPortablePath(npath.join(__dirname, `fixtures`, name)));

async function convertWithChunkBytes(data: Buffer, bytes: number) {
  const saved = [process.env.NM_ZIP_CHUNK_BYTES, process.env.NM_ZIP_CHUNK_RAW_BYTES];
  process.env.NM_ZIP_CHUNK_BYTES = process.env.NM_ZIP_CHUNK_RAW_BYTES = `${bytes}`;
  try {
    const zipFs = await tgzUtils.convertToZip(data, {
      compressionLevel: `mixed`,
      stripComponents: 1,
      prefixPath: `node_modules/pkg` as PortablePath,
    });
    const path = zipFs.getRealPath();
    const merged = tgzUtils.zipChunks.merged.delete(path);
    const bytesOut = await xfs.readFilePromise(path);
    zipFs.discardAndClose();
    return {merged, bytes: bytesOut};
  } finally {
    for (const [name, value] of [[`NM_ZIP_CHUNK_BYTES`, saved[0]], [`NM_ZIP_CHUNK_RAW_BYTES`, saved[1]]] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** A gzipped tarball with folders, an empty folder, a symlink, a big file and a path written again at the end */
async function makeTricky() {
  const dir = await xfs.mktempPromise();
  const pkg = ppath.join(dir, `package`);
  await xfs.mkdirPromise(ppath.join(pkg, `lib/empty`), {recursive: true});
  await xfs.writeFilePromise(ppath.join(pkg, `package.json`), `{"name": "pkg"}`);
  for (let t = 0; t < 40; t++)
    await xfs.writeFilePromise(ppath.join(pkg, `lib/file-${t}.js`), `module.exports = ${t};\n`.repeat(t * 50));
  await xfs.writeFilePromise(ppath.join(pkg, `lib/big.bin`), Buffer.alloc(3 << 20, 7));
  await xfs.symlinkPromise(`file-1.js` as PortablePath, ppath.join(pkg, `lib/link.js`));
  const out = npath.fromPortablePath(ppath.join(dir, `pkg.tar`));
  await tar.c({cwd: npath.fromPortablePath(dir), file: out, portable: true}, [`package`]);
  await tar.r({cwd: npath.fromPortablePath(dir), file: out, portable: true}, [`package/lib/file-3.js`]);
  return zlib.gzipSync(await xfs.readFilePromise(npath.toPortablePath(out)));
}

describe(`tgzUtils`, () => {
  describe(`convertToZip`, () => {
    it(`should be able to convert a tar with a lot of files without getting max callstack`, async () => {
      const data = await xfs.readFilePromise(
        npath.toPortablePath(
          npath.join(__dirname, `fixtures/carbon-icons-svelte-10.21.0.tgz`),
        ),
      );
      await expect(tgzUtils.convertToZip(data)).resolves.toBeTruthy();
    });

    it(`should be able to convert a tgz without compression`, async () => {
      const data = await xfs.readFilePromise(
        npath.toPortablePath(
          npath.join(__dirname, `fixtures/parse5-0.0.28.tgz`),
        ),
      );
      await expect(tgzUtils.convertToZip(data, {compressionLevel: 0})).resolves.toBeTruthy();
    });

    it(`should be able to convert a tgz without any workers`, async () => {
      const data = await xfs.readFilePromise(
        npath.toPortablePath(
          npath.join(__dirname, `fixtures/parse5-0.0.28.tgz`),
        ),
      );
      await expect(tgzUtils.convertToZip(data, {
        taskPool: new AsyncPool(tgzUtils.convertToZipWorker, {poolSize: 1}),
      })).resolves.toBeTruthy();
    });
  });

  describe(`chunked convertToZip`, () => {
    const cases: Array<[string, () => Promise<Buffer>, number]> = [
      [`a gzipped tarball with many files`, () => fixture(`carbon-icons-svelte-10.21.0.tgz`), 256 * 1024],
      [`an uncompressed tarball`, () => fixture(`parse5-0.0.28.tgz`), 1],
      [`folders, symlinks and a duplicate path`, makeTricky, 1],
    ];

    for (const [name, load, chunkBytes] of cases) {
      it(`should give the same zip as a whole conversion: ${name}`, async () => {
        const data = await load();
        const whole = await convertWithChunkBytes(data, 0);
        const chunked = await convertWithChunkBytes(data, chunkBytes);
        expect(whole.merged).toBe(false);
        expect(chunked.merged).toBe(true);
        expect(chunked.bytes.equals(whole.bytes)).toBe(true);
      });
    }

    it(`should not chunk an archive the lockfile gives no checksum for`, async () => {
      const data = await makeTricky();
      const unchecked = await tgzUtils.zipChunksAllowed.run(false, () => convertWithChunkBytes(data, 1));
      expect(unchecked.merged).toBe(false);
    });
  });
});
