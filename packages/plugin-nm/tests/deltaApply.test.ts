import {npath, xfs} from '@yarnpkg/fslib';
import fs           from 'fs';
import path         from 'path';

import {Trash}      from '../sources/delta/apply';
import {Prefetch}   from '../sources/delta/prefetch';
import {WriterPool} from '../sources/delta/writer';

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

describe(`install --delta: fetches started during planning`, () => {
  const fetchResult = (released: Array<string>, name: string) => ({releaseFs: () => released.push(name)}) as any;

  it(`runs at most 16 at once, starts a queued one when taken, and starts no more once cancelled`, async () => {
    const prefetch = new Prefetch(Date.now());
    const pending: Array<{name: string, resolve: (r: any) => void}> = [];
    const released: Array<string> = [];
    const fetchOf = (name: string) => () => new Promise(resolve => pending.push({name, resolve}));
    const flush = () => new Promise(resolve => setImmediate(resolve));
    for (let n = 0; n < 20; n++)
      prefetch.start(`p${n}@npm:1.0.0`, `10/c${n}`, fetchOf(`p${n}`) as any);
    await flush();
    expect(prefetch.size).toBe(20);
    expect(pending.length).toBe(16);

    // one finishes: a queued one starts
    pending[0].resolve(fetchResult(released, `p0`));
    await flush();
    expect(pending.map(p => p.name)).toContain(`p16`);
    expect(pending.length).toBe(17);

    // a queued one taken starts at once, beyond the 16
    const p18 = prefetch.take(`p18@npm:1.0.0`, `10/c18`)!;
    await flush();
    expect(pending.length).toBe(18);
    expect(pending[17].name).toBe(`p18`);
    pending[17].resolve(fetchResult(released, `p18`));
    await expect(p18).resolves.toBeDefined();

    // another checksum: not taken (and released when it arrives)
    expect(prefetch.take(`p1@npm:1.0.0`, `10/other`)).toBeNull();
    expect(prefetch.take(`p1@npm:1.0.0`, `10/c1`)).toBeNull();
    pending[1].resolve(fetchResult(released, `p1`));
    await flush();
    expect(released).toEqual([`p1`]);
    // (p18 counted beyond the 16: p17 starts only once p1 is done)
    expect(pending.length).toBe(19);
    expect(pending[18].name).toBe(`p17`);

    prefetch.cancel();
    prefetch.cancel();
    expect(prefetch.take(`p19@npm:1.0.0`, `10/c19`)).toBeNull();
    // the queued one is rejected, the ones in flight are released when they arrive (p0 had arrived untaken)
    await flush();
    expect(released.sort()).toEqual([`p0`, `p1`]);
    pending[2].resolve(fetchResult(released, `p2`));
    await flush();
    expect(released.sort()).toEqual([`p0`, `p1`, `p2`]);
    expect(pending.map(p => p.name)).not.toContain(`p19`);
    prefetch.start(`late@npm:1.0.0`, null, fetchOf(`late`) as any);
    await flush();
    expect(pending.length).toBe(19);
  });

  it(`gives a failed fetch to the taker`, async () => {
    const prefetch = new Prefetch(Date.now());
    prefetch.start(`p@npm:1.0.0`, null, () => Promise.reject(new Error(`network`)));
    await expect(prefetch.take(`p@npm:1.0.0`, null)).rejects.toThrow(`network`);
    expect(prefetch.stats().prefetchFailed).toBe(1);
  });
});
