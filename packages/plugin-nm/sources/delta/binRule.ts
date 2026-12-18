// `install --delta`: which package the running Yarn links when two packages in one `node_modules` share a bin name.
//
// NodeModulesLinker.ts createBinSymlinkMap merges the bins of a `node_modules` folder's children in creation order;
// whether the first or the last provider keeps the name changed upstream ("prefer direct dependency binaries",
// first wins from Yarn 4.18; the fork and older bundles: last wins). Rather than assume either, the rule is read
// from the linker this process runs: its own createBinSymlinkMap on two made-up packages in one folder.

import {LinkType}                    from '@yarnpkg/core';
import {Filename, PortablePath, ppath} from '@yarnpkg/fslib';

import {createBinSymlinkMap}         from '../NodeModulesLinker';

export type BinClashRule = `first` | `last`;

let known: Promise<BinClashRule | null> | null = null;

/**
 * `first` or `last` (null when the probe gives neither). The probe's packages `a` (made first) and `b` sit in
 * `<cwd>/node_modules` and both link `x`, to two paths that exist (the project folder and its package.json), so
 * createBinSymlinkMap's existence check keeps both; nothing is written
 */
export function binClashRule(cwd: PortablePath): Promise<BinClashRule | null> {
  known ??= (async () => {
    const nm = ppath.join(cwd, `node_modules` as Filename);
    const at = (n: string) => ppath.join(nm, n as Filename);
    const root = `nm-delta-probe-root@workspace:.`;
    const bins = new Map<string, Map<string, string>>([
      [`a@npm:1.0.0`, new Map([[`x`, `../../package.json`]])],
      [`b@npm:1.0.0`, new Map([[`x`, `../..`]])],
      [root, new Map()],
    ]);
    const installState: any = new Map([
      [root, {target: cwd, linkType: LinkType.SOFT, locations: [cwd], aliases: []}],
      [`a@npm:1.0.0`, {target: at(`a`), linkType: LinkType.HARD, locations: [at(`a`)], aliases: []}],
      [`b@npm:1.0.0`, {target: at(`b`), linkType: LinkType.HARD, locations: [at(`b`)], aliases: []}],
    ]);
    const leaf = (locator: string) => ({children: new Map(), locator, linkType: LinkType.HARD});
    const locationTree: any = new Map([
      [cwd, {locator: root, linkType: LinkType.SOFT, children: new Map([
        [`node_modules`, {linkType: LinkType.HARD, children: new Map([[`a`, leaf(`a@npm:1.0.0`)], [`b`, leaf(`b@npm:1.0.0`)]])}],
      ])}],
    ]);
    try {
      const map = await createBinSymlinkMap(installState, locationTree, cwd, {
        loadManifest: (async (locator: string) => ({bin: bins.get(locator) ?? new Map()})) as any,
        missingBinTargets: [],
      });
      const target = map.get(cwd)?.get(`x` as Filename);
      if (target === ppath.join(cwd, `package.json` as Filename))
        return `first`;
      if (target === cwd)
        return `last`;
    } catch {}
    return null;
  })();
  return known;
}
