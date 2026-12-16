import {PortablePath, npath} from '@yarnpkg/fslib';
import fs                    from 'fs';
import path                  from 'path';

import {readTarTree}         from './tarTree';

export type StagedPackage = {
  folder: PortablePath;
  entries: Array<string>;
  manifest: string;
  bytes: number;
  parseMs: number;
  writeMs: number;
};

export type StageTarball = (tgz: Buffer, prefix: PortablePath) => Promise<StagedPackage | null>;

export async function stagePackage(tgz: Buffer, prefix: PortablePath, root: PortablePath): Promise<StagedPackage> {
  const start = Date.now();
  const tree = await readTarTree(tgz, prefix);
  const parsed = Date.now();
  const folder = fs.mkdtempSync(path.join(npath.fromPortablePath(root), `item-`));
  const dir = path.join(folder, `stage`);
  let bytes = 0;
  try {
    fs.mkdirSync(dir);
    for (const rel of tree.dirs)
      fs.mkdirSync(path.join(dir, rel), {recursive: true});

    for (const {rel, data, mode} of tree.files) {
      const dest = path.join(dir, rel);
      fs.writeFileSync(dest, data, {flag: `wx`});
      if (mode !== 0o644)
        fs.chmodSync(dest, mode);
      bytes += data.length;
    }
  } catch (error) {
    fs.rmSync(folder, {recursive: true, force: true});
    throw error;
  }

  return {
    folder: npath.toPortablePath(folder),
    entries: tree.entries,
    manifest: tree.manifest,
    bytes,
    parseMs: parsed - start,
    writeMs: Date.now() - parsed,
  };
}
