// Focused installs (`afm install <product>`, `workspaces focus-recursive <product>`): the model of what AFM's
// yarn-plugin-workspaces-focus-recursive does to the project before Yarn resolves. The bake (commands.ts focusOf)
// checks the model against the plugin's own edits at A; the install (ci.ts) runs it again on B's manifests.

import path                                        from 'path';

import {FocusClass}                                from './state';

/** A model input the focus support does not cover: the install takes the exact path */
export class FocusUnsupported extends Error {}

/**
 * focus-recursive's selection (getWorkspacesToInstall): installed with devDependencies are the root, the products
 * and the products' children (getRecursiveWorkspaceChildren) whose path starts with the product's; without them
 * (but for `@types/`) the root's closure and the products' other children; the rest is cleared.
 * `childrenOf` gives a workspace's direct children (Workspace#workspacesCwds), by path ('' for the root)
 */
export function selectFocus(productPaths: Array<string>, closure: Set<string>, childrenOf: (p: string) => Array<string>): (p: string) => FocusClass {
  const full = new Set<string>([``]);
  const runtime = new Set<string>(closure);
  for (const pp of productPaths) {
    full.add(pp);
    const seen = new Set<string>([pp]);
    for (const w of seen)
      for (const c of childrenOf(w))
        seen.add(c);
    seen.delete(pp);
    for (const c of seen)
      (c.startsWith(pp) ? full : runtime).add(c);
  }
  return (p: string): FocusClass => full.has(p) ? `full` : runtime.has(p) ? `runtime` : `cleared`;
}

/**
 * A workspace's manifest as Yarn reads it once focus-recursive has edited it for its class (peerDependencies, which
 * the plugin clears everywhere, are left: the global install clears them too, and the rules read them alike)
 */
export function focusView(m: any, cls: FocusClass) {
  if (m === null || m === undefined || cls === `full`)
    return m;
  if (cls === `runtime`)
    return {...m, devDependencies: Object.fromEntries(Object.entries<any>(m.devDependencies ?? {}).filter(([n]) => n.startsWith(`@types/`)))};
  return {...m, dependencies: {}, optionalDependencies: {}, devDependencies: {}, dependenciesMeta: {}, scripts: {}, installConfig: {...m.installConfig, selfReferences: false}};
}

/** A manifest's `workspaces` patterns (the array, or the `packages` of the object form) */
export function workspacePatterns(m: any): Array<string> {
  const list = Array.isArray(m?.workspaces) ? m.workspaces : Array.isArray(m?.workspaces?.packages) ? m.workspaces.packages : [];
  return list.filter((g: unknown) => typeof g === `string`);
}

const LITERAL_PATH = /^[a-zA-Z0-9_@.\-/]+$/;
const NON_LITERAL_SEGMENTS = new Set([``, `.`, `node_modules`, `.git`, `.yarn`]);
const PLAIN_SEGMENT = /^[a-zA-Z0-9_@.\-]+$/;
const isLiteralPath = (g: string) => LITERAL_PATH.test(g) && g.split(`/`).every(seg => !NON_LITERAL_SEGMENTS.has(seg));

/**
 * Workspace#workspacesCwds from patterns: a literal pattern (Yarn's isLiteralPath) is the folder it names, `../`
 * paths included; a glob is matched by fast-glob (onlyDirectories, no dot folders). A folder counts if it is one of
 * the project's workspaces. Globs are modelled with plain and `*` segments only; negated patterns are not
 */
export function workspaceChildren(wsPaths: Array<string>, patternsOf: (p: string) => Array<string>): (p: string) => Array<string> {
  const isWs = new Set(wsPaths);
  const bySegments = new Map<number, Array<Array<string>>>();
  for (const w of wsPaths) {
    if (w === ``)
      continue;
    const segs = w.split(`/`);
    let list = bySegments.get(segs.length);
    if (!list)
      bySegments.set(segs.length, list = []);
    list.push(segs);
  }
  const fileOf = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
  return (p: string): Array<string> => {
    const patterns = patternsOf(p);
    if (patterns.some(g => g.startsWith(`!`)))
      throw new FocusUnsupported(`focus: ${fileOf(p)} has a negated workspaces pattern (not modelled)`);
    const out: Array<string> = [];
    for (const g of patterns) {
      if (isLiteralPath(g)) {
        const c = path.posix.normalize(p === `` ? g : `${p}/${g}`).replace(/\/+$/, ``);
        if (c !== `.` && c !== `..` && !c.startsWith(`../`) && isWs.has(c))
          out.push(c);
        continue;
      }
      const segs = g.replace(/^(\.\/)+/, ``).replace(/\/+$/, ``).split(`/`);
      if (segs.some(seg => seg !== `*` && (!PLAIN_SEGMENT.test(seg) || NON_LITERAL_SEGMENTS.has(seg) || seg === `..`)))
        throw new FocusUnsupported(`focus: ${fileOf(p)} has the workspaces pattern ${g} (only plain and \`*\` segments are modelled)`);
      const full = [...(p === `` ? [] : p.split(`/`)), ...segs];
      for (const w of bySegments.get(full.length) ?? [])
        if (full.every((seg, k) => seg === `*` ? !w[k].startsWith(`.`) && !NON_LITERAL_SEGMENTS.has(w[k]) : seg === w[k]))
          out.push(w.join(`/`));
    }
    return out;
  };
}

/**
 * getSingletonResolutionVersionToApply for one product (getDependencyVersionFromProductWorkspace): `workspace:^` for
 * the product's own workspaces (its direct children), else the product's range (dependencies and devDependencies
 * merged, devDependencies winning), else none (null)
 */
export function singletonReference(name: string, wsPath: string | null, productChildren: Set<string>, productManifest: any): string | null {
  if (wsPath !== null && productChildren.has(wsPath))
    return `workspace:^`;
  return {...productManifest?.dependencies, ...productManifest?.devDependencies}[name] ?? null;
}
