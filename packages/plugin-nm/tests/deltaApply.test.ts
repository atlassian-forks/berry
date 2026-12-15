import {npath, xfs}        from '@yarnpkg/fslib';
import fs                  from 'fs';
import path                from 'path';

import {Trash, applyDelta} from '../sources/delta/apply';
import {WriterPool}        from '../sources/delta/writer';

// the writers' ops on this thread: the same ops, without a worker per test
const withPool = async (fn: (pool: WriterPool) => Promise<void>) => {
  const before = process.env.NM_DELTA_WRITERS;
  process.env.NM_DELTA_WRITERS = `0`;
  const pool = WriterPool.create();
  try {
    await fn(pool);
  } finally {
    await pool.destroy();
    if (typeof before === `undefined`) {
      delete process.env.NM_DELTA_WRITERS;
    } else {
      process.env.NM_DELTA_WRITERS = before;
    }
  }
};

const inTmp = (fn: (tmp: string) => Promise<void>) => xfs.mktempPromise(async tmp => fn(npath.fromPortablePath(tmp)));

const writePackage = (dir: string) => {
  fs.mkdirSync(path.join(dir, `lib/deep`), {recursive: true});
  fs.writeFileSync(path.join(dir, `package.json`), `{}`);
  fs.writeFileSync(path.join(dir, `lib/deep/index.js`), `module.exports = 1;\n`);
  fs.symlinkSync(`lib/deep/index.js`, path.join(dir, `main.js`));
};

describe(`install --delta: the trash`, () => {
  it(`takes folders, files and symlinks out of the tree at once and removes them later`, async () => {
    await inTmp(async tmp => {
      const root = path.join(tmp, `node_modules/.cache/trash`);
      const pkg = path.join(tmp, `node_modules/pkg`);
      writePackage(pkg);
      const trash = new Trash(root);
      expect(trash.put(pkg)).toBe(true);
      expect(trash.put(path.join(tmp, `node_modules/missing`))).toBe(true);
      expect(fs.existsSync(pkg)).toBe(false);
      expect(fs.readdirSync(root)).toEqual([`0`]);

      await withPool(pool => trash.remove(pool));
      expect(fs.existsSync(root)).toBe(false);
      expect(fs.readdirSync(path.join(tmp, `node_modules`)).sort()).toEqual([`.cache`]);
    });
  });

  it(`leaves what the rename refuses in place for the caller`, async () => {
    await inTmp(async tmp => {
      const root = path.join(tmp, `trash`);
      const pkg = path.join(tmp, `node_modules/pkg`);
      writePackage(pkg);
      // a non-empty folder at the trash's first slot: the rename fails with ENOTEMPTY, as it would with EXDEV
      writePackage(path.join(root, `0`));
      const trash = new Trash(root);
      expect(trash.put(pkg)).toBe(false);
      expect(fs.readFileSync(path.join(pkg, `lib/deep/index.js`), `utf8`)).toEqual(`module.exports = 1;\n`);

      await withPool(pool => trash.remove(pool));
      expect(fs.existsSync(root)).toBe(false);
      expect(fs.existsSync(pkg)).toBe(true);
    });
  });

  it(`leaves a folder in place when the trash folder itself went missing`, async () => {
    await inTmp(async tmp => {
      const root = path.join(tmp, `node_modules/.cache/trash`);
      const pkg = path.join(tmp, `node_modules/pkg`);
      const other = path.join(tmp, `node_modules/other`);
      writePackage(pkg);
      writePackage(other);
      const trash = new Trash(root);
      expect(trash.put(pkg)).toBe(true);
      fs.rmSync(root, {recursive: true});
      // ENOENT here is the trash's: `other` is still in the tree, so the caller removes it
      expect(trash.put(other)).toBe(false);
      expect(fs.existsSync(path.join(other, `package.json`))).toBe(true);
    });
  });

  it(`does nothing when nothing was put`, async () => {
    await inTmp(async tmp => {
      const root = path.join(tmp, `trash`);
      await withPool(pool => new Trash(root).remove(pool));
      expect(fs.existsSync(root)).toBe(false);
    });
  });

  it(`finishes when a script removed the trash meanwhile`, async () => {
    await inTmp(async tmp => {
      const root = path.join(tmp, `node_modules/.cache/trash`);
      const pkg = path.join(tmp, `node_modules/pkg`);
      writePackage(pkg);
      const trash = new Trash(root);
      expect(trash.put(pkg)).toBe(true);
      fs.rmSync(path.join(tmp, `node_modules/.cache`), {recursive: true});

      await withPool(pool => trash.remove(pool));
      expect(fs.existsSync(root)).toBe(false);
    });
  });
});

describe(`install --delta: the writes`, () => {
  it(`stops the head start's downloads when no archive is written`, async () => {
    await inTmp(async tmp => {
      const fetchQueue: any = {stop: jest.fn(), narrow: jest.fn(), get: jest.fn()};
      const before = process.env.NM_DELTA_WRITERS;
      process.env.NM_DELTA_WRITERS = `0`;
      try {
        await applyDelta({cwd: tmp, folders: [], copyOf: () => null, checksumOf: () => null, resolutionOf: () => null, plugins: null, timings: {}, fetchQueue});
      } finally {
        if (typeof before === `undefined`) {
          delete process.env.NM_DELTA_WRITERS;
        } else {
          process.env.NM_DELTA_WRITERS = before;
        }
      }
      expect(fetchQueue.stop).toHaveBeenCalled();
      expect(fetchQueue.get).not.toHaveBeenCalled();
    });
  });
});
