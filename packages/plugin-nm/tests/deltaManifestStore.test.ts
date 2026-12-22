import {execFileSync}                             from 'child_process';
import fs                                         from 'fs';
import os                                         from 'os';
import path                                       from 'path';

import {ManifestStore, blobIdOf, manifestsRecord} from '../sources/delta/manifestStore';
import {bakedManifests}                           from '../sources/delta/planner/manifests';

const manifest = (name: string, extra: Record<string, unknown> = {}) => Buffer.from(`${JSON.stringify({name, version: `1.0.0`, ...extra}, null, 2)}\n`);

describe(`install --delta manifest store`, () => {
  it(`gives each manifest back by its git blob id`, () => {
    const bodies = [manifest(`a`), manifest(`b`, {dependencies: {lodash: `^4.17.0`}}), manifest(`c`), Buffer.alloc(0)];
    for (const idLength of [20, 32]) {
      const store = ManifestStore.of(manifestsRecord([...bodies, bodies[0]], idLength))!;
      expect(store.count).toEqual(bodies.length);
      for (const body of bodies)
        expect(store.get(blobIdOf(body, idLength))).toEqual(body);
      // not held, or an id of the other length
      expect(store.get(blobIdOf(manifest(`d`), idLength))).toBeNull();
      expect(store.get(blobIdOf(bodies[0], idLength === 20 ? 32 : 20))).toBeNull();
    }
  });

  it(`uses git's blob ids`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nm-delta-store-`));
    try {
      const body = manifest(`a`, {scripts: {build: `tsc`}});
      fs.writeFileSync(path.join(dir, `package.json`), body);
      expect(blobIdOf(body, 20)).toEqual(execFileSync(`git`, [`hash-object`, `package.json`], {cwd: dir}).toString().trim());
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it(`never gives bytes that are not the blob's`, () => {
    const record = manifestsRecord([manifest(`a`), manifest(`b`)], 20)!;
    // another record (a key hashing alike), or one cut short
    expect(ManifestStore.of(null)).toBeNull();
    expect(ManifestStore.of(Buffer.from(`{"name":"a"}`))).toBeNull();
    expect(ManifestStore.of(record.subarray(0, 30))).toBeNull();
    // a body damaged in place: inflate fails, or gives other bytes
    const id = blobIdOf(manifest(`b`), 20);
    for (let k = record.length - 8; k < record.length; k++) {
      const damaged = Buffer.from(record);
      damaged[k] ^= 0xff;
      const got = ManifestStore.of(damaged)!.get(id);
      expect(got === null || got.equals(manifest(`b`))).toBe(true);
    }
    expect(manifestsRecord([], 20)).toBeNull();
  });

  it(`bakes the root's, the lockfile's folders' and the top-level folders' manifests`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nm-delta-bake-`));
    try {
      const files: Record<string, Buffer> = {
        [`package.json`]: manifest(`root`),
        [`packages/a/package.json`]: manifest(`a`),
        [`tools/package.json`]: manifest(`tools`),
        [`tools/inner/package.json`]: manifest(`not-a-workspace`),
      };
      for (const [f, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), {recursive: true});
        fs.writeFileSync(path.join(dir, f), body);
      }
      fs.mkdirSync(path.join(dir, `empty`));
      fs.writeFileSync(path.join(dir, `yarn.lock`), `__metadata:\n  version: 8\n\n"a@workspace:packages/a":\n  version: 1.0.0\n  resolution: "a@workspace:packages/a"\n  languageName: unknown\n  linkType: soft\n`);
      const got = (await bakedManifests(dir)).map(b => b.toString()).sort();
      expect(got).toEqual([files[`package.json`], files[`packages/a/package.json`], files[`tools/package.json`]].map(b => b.toString()).sort());
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});
