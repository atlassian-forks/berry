import {npath, xfs}       from '@yarnpkg/fslib';
import fs                 from 'fs';
import path               from 'path';

import {Trash, movableAt} from '../sources/delta/apply';
import {Prefetch}         from '../sources/delta/prefetch';
import {WriterPool}       from '../sources/delta/writer';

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

describe(`install --delta: copies of a package that moves`, () => {
  const cases: Array<[string, (dir: string) => void, boolean]> = [
    [`plain files`, () => {}, true],
    [`bins`, dir => fs.writeFileSync(path.join(dir, `package.json`), `{"bin": {"p": "lib/deep/index.js"}}`), false],
    [`a postinstall`, dir => fs.writeFileSync(path.join(dir, `package.json`), `{"scripts": {"postinstall": "node x"}}`), false],
    [`a binding.gyp`, dir => fs.writeFileSync(path.join(dir, `binding.gyp`), `{}`), false],
    [`its own node_modules`, dir => fs.mkdirSync(path.join(dir, `node_modules`)), false],
    [`its own .bin`, dir => fs.mkdirSync(path.join(dir, `.bin`)), false],
    [`no package.json`, dir => fs.rmSync(path.join(dir, `package.json`)), false],
  ];
  for (const [name, change, movable] of cases) {
    it(`${movable ? `copies` : `downloads`} one with ${name}`, async () => {
      await inTmp(async tmp => {
        const dir = path.join(tmp, `pkg`);
        writePackage(dir);
        change(dir);
        expect(movableAt(dir) !== null).toBe(movable);
      });
    });
  }
});

describe(`install --delta: downloads started during planning`, () => {
  it(`runs at most 16 at once, and starts no more once cancelled`, async () => {
    const prefetch = new Prefetch({configuration: null} as any, Date.now());
    const pending: Array<(buf: Buffer) => void> = [];
    const download = () => new Promise<Buffer>(resolve => pending.push(resolve));
    for (let n = 0; n < 20; n++)
      prefetch.start(`p${n}@npm:1.0.0`, download);
    expect(prefetch.size).toBe(20);
    expect(pending.length).toBe(16);

    // one finishes: a queued one starts
    pending[0](Buffer.from(``));
    await new Promise(resolve => setImmediate(resolve));
    expect(pending.length).toBe(17);

    prefetch.cancel();
    await expect(prefetch.take(`p19@npm:1.0.0`)!.tgz).rejects.toThrow(`cancelled`);
    // one in flight still arrives, and is not converted
    const first = prefetch.take(`p1@npm:1.0.0`)!;
    pending[1](Buffer.from(``));
    await expect(first.tgz).resolves.toBeInstanceOf(Buffer);
    await expect(first.zip).rejects.toThrow(`cancelled`);
    await new Promise(resolve => setImmediate(resolve));
    expect(pending.length).toBe(17);
    prefetch.start(`late@npm:1.0.0`, download);
    expect(pending.length).toBe(17);
  });
});
