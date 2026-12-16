import {hashUtils, structUtils, tgzUtils}    from '@yarnpkg/core';
import {PortablePath, npath, xfs}            from '@yarnpkg/fslib';
import fs                                    from 'fs';
import path                                  from 'path';
import zlib                                  from 'zlib';

import {prepareArchive, storedArchiveOf}     from '../sources/delta/storedArchive';
import {stagePackage}                        from '../sources/delta/tarStage';
import {TarUnsupported, partsOf, readTarTree} from '../sources/delta/tarTree';
import {writerOps}                           from '../sources/delta/writer';

type TarEntry = {name: string, type?: string, mode?: number, data?: string | Buffer, linkname?: string, pax?: Record<string, string>, gnuLong?: boolean};

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, `0`)}\0`;

function header(name: string, {type = `0`, mode = 0o644, size = 0, linkname = ``}: {type?: string, mode?: number, size?: number, linkname?: string}) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, `utf8`);
  h.write(octal(mode, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136);
  h.write(`        `, 148);
  h.write(type, 156);
  h.write(linkname, 157);
  h.write(`ustar\0`, 257);
  h.write(`00`, 263);
  let sum = 0;
  for (const b of h)
    sum += b;
  h.write(`${sum.toString(8).padStart(6, `0`)}\0 `, 148);
  return h;
}

const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);

/** A tarball written by hand, so it can hold what tar.c would refuse or tidy away */
function makeTar(entries: Array<TarEntry>, gzip = true) {
  const blocks: Array<Buffer> = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? ``);
    if (e.pax) {
      const body = Buffer.from(Object.entries(e.pax).map(([k, v]) => {
        const rest = ` ${k}=${v}\n`;
        let len = Buffer.byteLength(rest) + 1;
        while (String(len).length + Buffer.byteLength(rest) !== len)
          len = String(len).length + Buffer.byteLength(rest);
        return `${len}${rest}`;
      }).join(``));
      blocks.push(header(`PaxHeader`, {type: `x`, size: body.length}), padded(body));
    }
    if (e.gnuLong) {
      const body = Buffer.from(`${e.name}\0`);
      blocks.push(header(`././@LongLink`, {type: `L`, size: body.length}), padded(body));
    }
    const type = e.type ?? `0`;
    const size = type === `0` || type === `\0` ? data.length : 0;
    blocks.push(header(e.name, {type, mode: e.mode, size, linkname: e.linkname}));
    if (size > 0) {
      blocks.push(padded(data));
    }
  }
  blocks.push(Buffer.alloc(1024));
  const tar = Buffer.concat(blocks);
  return gzip ? zlib.gzipSync(tar) : tar;
}

const PREFIX = `node_modules/@scope/pkg` as PortablePath;

/** Every path under `root`, with its type, mode and content */
function snapshot(root: string) {
  const out: Record<string, string> = {};
  const visit = (rel: string) => {
    for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const p = path.join(root, r);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        out[r] = `dir ${(st.mode & 0o777).toString(8)}`;
        visit(r);
      } else if (st.isSymbolicLink()) {
        out[r] = `link ${fs.readlinkSync(p)}`;
      } else {
        out[r] = `file ${(st.mode & 0o777).toString(8)} ${fs.readFileSync(p).toString(`base64`)}`;
      }
    }
  };
  visit(``);
  return out;
}

async function zipRoute(tgz: Buffer, dir: string) {
  const zipFs = await tgzUtils.convertToZip(tgz, {compressionLevel: `mixed`, prefixPath: PREFIX, stripComponents: 1});
  const zipPath = npath.fromPortablePath(zipFs.getRealPath());
  zipFs.discardAndClose();
  const r = writerOps(fs, path, zlib).extract({zipPath, prefix: `/${PREFIX}`, dir, finalDir: dir});
  return {files: new Set(r.files), manifest: r.manifest};
}

async function directRoute(tgz: Buffer, dir: string, count: number) {
  const tree = await readTarTree(tgz, PREFIX);
  const ops = writerOps(fs, path, zlib);
  for (const args of partsOf(tree, dir, count))
    ops.write(args);
  return {files: new Set(tree.entries), manifest: tree.manifest};
}

const big = Buffer.alloc(3 << 20, 7);
const longDir = `d`.repeat(90);

const cases: Array<[string, Array<TarEntry>, boolean?]> = [
  [`files, folders, an empty folder and exec bits`, [
    {name: `package/`, type: `5`, mode: 0o755},
    {name: `package/package.json`, data: `{"name": "@scope/pkg", "bin": "bin/cli.js"}`},
    {name: `package/lib/`, type: `5`, mode: 0o700},
    {name: `package/lib/index.js`, data: `module.exports = 1;\n`},
    {name: `package/lib/empty/`, type: `5`},
    {name: `package/bin/cli.js`, data: `#!/usr/bin/env node\n`, mode: 0o700},
    {name: `package/bin/other`, data: `x`, mode: 0o610},
    {name: `package/bin/all`, data: `y`, mode: 0o777},
    {name: `package/private`, data: `z`, mode: 0o600},
    {name: `package/old`, type: `\0`, data: `an old-style file`},
    {name: `package/big.bin`, data: big},
  ]],
  [`a path written twice (the later entry wins, mode too)`, [
    {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `package/a.js`, data: `first`, mode: 0o755},
    {name: `package/b.js`, data: `b`},
    {name: `package/a.js`, data: `second`, mode: 0o644},
    {name: `package/package.json`, data: `{"name": "@scope/pkg", "version": "2.0.0"}`},
  ]],
  [`other first components, dot segments, .. and absolute paths`, [
    {name: `pkg-1.0.0/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `other/lib/x.js`, data: `x`},
    {name: `package/./lib//y.js`, data: `y`},
    {name: `package/lib/../../escape.js`, data: `no`},
    {name: `/etc/abs`, data: `no`},
    {name: `top-level-file`, data: `dropped by stripComponents`},
    {name: `package/a/b/../c.js`, data: `no`},
  ]],
  [`hardlinks, devices and fifos (not written)`, [
    {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `package/target.js`, data: `t`},
    {name: `package/hard.js`, type: `1`, linkname: `package/target.js`},
    {name: `package/chr`, type: `3`},
    {name: `package/fifo`, type: `6`},
    {name: `package/deep/hard.js`, type: `1`, linkname: `package/target.js`},
  ]],
  [`pax and GNU long names, unicode names`, [
    {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `package/short-pax`, pax: {path: `package/${longDir}/${longDir}/long-pax.js`}, data: `pax`},
    {name: `package/${longDir}/${longDir}/long-gnu.js`, gnuLong: true, data: `gnu`},
    {name: `package/ünïcödé/日本語.js`, data: `unicode`},
    {name: `package/NFD-é.js`, data: `nfd`},
  ]],
  [`the package's own node_modules and .bin`, [
    {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `package/node_modules/dep/package.json`, data: `{"name": "dep"}`},
    {name: `package/node_modules/.bin/x`, data: `x`},
    {name: `package/.bin/y`, data: `y`},
    {name: `package/lib/node_modules/inner/index.js`, data: `inner`},
  ]],
  [`an uncompressed tarball`, [
    {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
    {name: `package/index.js`, data: `plain`},
  ], false],
];

describe(`install --delta: stage verified tarballs during planning`, () => {
  const pkg = structUtils.makeIdent(`scope`, `pkg`);

  for (const [name, entries, gzip] of cases) {
    it(`matches Yarn's ZIP output for ${name}`, async () => {
      await xfs.mktempPromise(async root => {
        const tgz = makeTar(entries, gzip ?? true);
        const integrity = await hashUtils.makeArchiveIntegrity(tgz);
        const result = await prepareArchive(undefined as any, pkg, tgz, integrity, (data, prefix) => stagePackage(data, prefix, root));
        expect(result.archive).toBeNull();
        const staged = result.staged!;
        const zipDir = path.join(npath.fromPortablePath(root), `zip`);
        const zip = await zipRoute(tgz, zipDir);
        expect(snapshot(path.join(npath.fromPortablePath(staged.folder), `stage`))).toEqual(snapshot(zipDir));
        expect(staged.entries.sort()).toEqual([...zip.files].sort());
        expect(staged.manifest).toEqual(zip.manifest);
      });
    });
  }

  it(`rejects mismatching bytes before handing them to the extractor`, async () => {
    const stage = jest.fn();
    const result = await prepareArchive(undefined as any, pkg, makeTar([]), `sha512-wrong`, stage);
    expect(stage).not.toHaveBeenCalled();
    expect(result.integrity).not.toBe(`sha512-wrong`);
    expect(result.archive).toBeNull();
    expect(result.staged).toBeUndefined();
  });

  it(`uses the verified ZIP path when the extractor declines a symlink`, async () => {
    await xfs.mktempPromise(async root => {
      const tgz = makeTar([
        {name: `package/package.json`, data: `{"name":"@scope/pkg"}`},
        {name: `package/file.js`, data: `x`},
        {name: `package/link.js`, type: `2`, linkname: `file.js`},
      ]);
      const integrity = await hashUtils.makeArchiveIntegrity(tgz);
      const result = await prepareArchive(undefined as any, pkg, tgz, integrity, (data, prefix) => stagePackage(data, prefix, root).catch(() => null));
      expect(result.staged).toBeUndefined();
      expect(result.archive).not.toBeNull();
      result.archive?.release();
    });
  });
});

describe(`install --delta: tarball straight to its folder`, () => {
  for (const [name, entries, gzip] of cases) {
    for (const count of [1, 3]) {
      it(`writes what the zip route writes: ${name} (${count} part${count > 1 ? `s` : ``})`, async () => {
        await xfs.mktempPromise(async tmp => {
          const tgz = makeTar(entries, gzip ?? true);
          const zipDir = path.join(npath.fromPortablePath(tmp), `zip`);
          const directDir = path.join(npath.fromPortablePath(tmp), `direct`);
          const viaZip = await zipRoute(tgz, zipDir);
          const direct = await directRoute(tgz, directDir, count);
          const expected = snapshot(zipDir);
          expect(expected[`package.json`]).toBeDefined();
          expect(snapshot(directDir)).toEqual(expected);
          expect([...direct.files].sort()).toEqual([...viaZip.files].sort());
          expect(direct.manifest).toEqual(viaZip.manifest);
        });
      });
    }
  }

  for (const fixture of [`carbon-icons-svelte-10.21.0.tgz`, `parse5-0.0.28.tgz`]) {
    it(`writes what the zip route writes: ${fixture}`, async () => {
      await xfs.mktempPromise(async tmp => {
        const tgz = fs.readFileSync(path.join(__dirname, `../../yarnpkg-core/tests/fixtures`, fixture));
        const zipDir = path.join(npath.fromPortablePath(tmp), `zip`);
        const directDir = path.join(npath.fromPortablePath(tmp), `direct`);
        const viaZip = await zipRoute(tgz, zipDir);
        const direct = await directRoute(tgz, directDir, 4);
        const expected = snapshot(zipDir);
        expect(Object.keys(expected).length).toBeGreaterThan(1);
        expect(snapshot(directDir)).toEqual(expected);
        expect([...direct.files].sort()).toEqual([...viaZip.files].sort());
      });
    });
  }

  const unsupported: Array<[string, Array<TarEntry>, boolean]> = [
    [`a symlink`, [
      {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
      {name: `package/target.js`, data: `t`},
      {name: `package/link.js`, type: `2`, linkname: `target.js`},
    ], true],
    [`a folder entry after a file in it`, [
      {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
      {name: `package/lib/a.js`, data: `a`},
      {name: `package/lib/`, type: `5`},
    ], false],
    [`a file and a folder at one path`, [
      {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
      {name: `package/lib`, data: `a file`},
      {name: `package/lib/a.js`, data: `a`},
    ], false],
    [`no package.json`, [
      {name: `package/index.js`, data: `x`},
    ], true],
  ];
  for (const [name, entries, zipWorks] of unsupported) {
    it(`leaves the tarball to the zip route: ${name}`, async () => {
      await xfs.mktempPromise(async tmp => {
        const tgz = makeTar(entries);
        await expect(readTarTree(tgz, PREFIX)).rejects.toBeInstanceOf(TarUnsupported);
        const viaZip = zipRoute(tgz, path.join(npath.fromPortablePath(tmp), `zip`));
        if (zipWorks) {
          await expect(viaZip).resolves.toBeTruthy();
        } else {
          await expect(viaZip).rejects.toBeTruthy();
        }
      });
    });
  }
});

// a checked tarball read in Yarn's worker pool into a stored archive (storedArchive.ts), read out by the writers in
// parts as apply.ts reads a big archive out (each part reads only the entries it writes)
async function storedRoute(tgz: Buffer, dir: string, count: number) {
  const archive = await storedArchiveOf(undefined as any, structUtils.makeIdent(`scope`, `pkg`), tgz);
  const zipPath = npath.fromPortablePath((archive.fs as any).getRealPath());
  try {
    const ops = writerOps(fs, path, zlib);
    const done = Array.from({length: count}, (_, index) => ops.extract({zipPath, prefix: archive.prefix, dir, finalDir: dir, ...(count > 1 ? {part: {index, count}} : {})}));
    return {files: new Set(done[0].files), manifest: done.find(r => r.manifest !== null)?.manifest ?? null, zipPath};
  } finally {
    archive.release();
  }
}

describe(`install --delta: tarball to a stored archive the writers read out`, () => {
  const stored: Array<[string, Array<TarEntry>, boolean?]> = [
    ...cases,
    [`a symlink`, [
      {name: `package/package.json`, data: `{"name": "@scope/pkg"}`},
      {name: `package/target.js`, data: `t`},
      {name: `package/lib/link.js`, type: `2`, linkname: `../target.js`},
    ]],
  ];
  for (const [name, entries, gzip] of stored) {
    for (const count of [1, 3]) {
      it(`writes what the zip route writes: ${name} (${count} part${count > 1 ? `s` : ``})`, async () => {
        await xfs.mktempPromise(async tmp => {
          const tgz = makeTar(entries, gzip ?? true);
          const zipDir = path.join(npath.fromPortablePath(tmp), `zip`);
          const storedDir = path.join(npath.fromPortablePath(tmp), `stored`);
          const viaZip = await zipRoute(tgz, zipDir);
          const viaStored = await storedRoute(tgz, storedDir, count);
          const expected = snapshot(zipDir);
          expect(expected[`package.json`]).toBeDefined();
          expect(snapshot(storedDir)).toEqual(expected);
          expect([...viaStored.files].sort()).toEqual([...viaZip.files].sort());
          expect(viaStored.manifest).toEqual(viaZip.manifest);
          // removed once read out (in the background)
          for (let k = 0; k < 100 && fs.existsSync(viaStored.zipPath); k++)
            await new Promise(resolve => setTimeout(resolve, 10));
          expect(fs.existsSync(viaStored.zipPath)).toBe(false);
        });
      });
    }
  }

  for (const fixture of [`carbon-icons-svelte-10.21.0.tgz`, `parse5-0.0.28.tgz`]) {
    it(`writes what the zip route writes: ${fixture} (4 parts)`, async () => {
      await xfs.mktempPromise(async tmp => {
        const tgz = fs.readFileSync(path.join(__dirname, `../../yarnpkg-core/tests/fixtures`, fixture));
        const zipDir = path.join(npath.fromPortablePath(tmp), `zip`);
        const storedDir = path.join(npath.fromPortablePath(tmp), `stored`);
        const viaZip = await zipRoute(tgz, zipDir);
        const viaStored = await storedRoute(tgz, storedDir, 4);
        const expected = snapshot(zipDir);
        expect(Object.keys(expected).length).toBeGreaterThan(1);
        expect(snapshot(storedDir)).toEqual(expected);
        expect([...viaStored.files].sort()).toEqual([...viaZip.files].sort());
      });
    });
  }

  it(`reads a cache archive (mixed) in parts as in one go`, async () => {
    await xfs.mktempPromise(async tmp => {
      const tgz = fs.readFileSync(path.join(__dirname, `../../yarnpkg-core/tests/fixtures`, `carbon-icons-svelte-10.21.0.tgz`));
      const zipFs = await tgzUtils.convertToZip(tgz, {compressionLevel: `mixed`, prefixPath: PREFIX, stripComponents: 1});
      const zipPath = npath.fromPortablePath(zipFs.getRealPath());
      zipFs.discardAndClose();
      const ops = writerOps(fs, path, zlib);
      const oneDir = path.join(npath.fromPortablePath(tmp), `one`);
      const partsDir = path.join(npath.fromPortablePath(tmp), `parts`);
      ops.extract({zipPath, prefix: `/${PREFIX}`, dir: oneDir, finalDir: oneDir});
      for (let index = 0; index < 5; index++)
        ops.extract({zipPath, prefix: `/${PREFIX}`, dir: partsDir, finalDir: partsDir, part: {index, count: 5}});
      expect(snapshot(partsDir)).toEqual(snapshot(oneDir));
    });
  });
});
