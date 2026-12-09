// Focus-recursive installs (`afm install [<product>]`, `workspaces focus-recursive [<product>]`; AFM's whole-repo
// install is the command with no products): the command's rules are plugin-workspace-tools' focusRecursive, shared
// with it. What is here is the part of Yarn the planner (planner/) has to model to apply them to B's manifests without
// a Project: the workspace children their `workspaces` patterns give, and the model (FocusModel) the planner reads.

import {focusRecursiveUtils}                       from '@yarnpkg/plugin-workspace-tools';
import path                                        from 'path';

import {StateFocus}                                from './state';

/** A model input the focus support does not cover: the install takes the exact path */
export class FocusUnsupported extends Error {}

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
 * The selection of the install `--delta` stands in for, one model for both kinds: a focused bake's (its header's
 * `focus`) or a whole-repo one's. AFM's whole-repo install is focus-recursive with no products, whose rules are
 * constants: every workspace `full` (getWorkspacesToInstall) and every singleton `workspace:^`
 * (getSingletonResolutionVersionToApply). The planner reads only this, so both kinds take the same code; what
 * differs is the workspace set and the singleton references, as in the command
 */
export type FocusModel = {
  /** the products the install focuses on ([]: every workspace) */
  products: Array<string>;
  /** the workspace paths of the products and the ones always included */
  productPaths: Array<string>;
  /** the product's own workspace path (null: no products) */
  productPath: string | null;
  /** a workspace's class at A (undefined: not a workspace of A) */
  classA: (p: string) => FocusClass | undefined;
  /** every workspace of A with its class */
  classesA: () => Array<[string, FocusClass]>;
  /** the singletons' resolutions at A, given the state file's singleton record (null: the bake recorded none) */
  singletonsA: (recorded: Array<string> | null) => Record<string, string | null> | null;
  /** the root's closure at A, by path */
  closureA: Array<string>;
  /** each workspace's `workspaces` patterns at A, by path (workspaces without any left out) */
  globsA: Record<string, Array<string>>;
  /** folders whose manifests the model reads, beyond the workspaces of A's and B's lockfiles */
  manifestFolders: Array<string>;
  /**
   * focus-recursive's selection (getWorkspacesToInstall) on a side's closure and workspace children; both are read
   * only when there are products, as the command reads them
   */
  select: (closure: () => Iterable<string>, childrenOf: () => (p: string) => Iterable<string>) => (p: string) => FocusClass;
  /**
   * the resolution focus-recursive gives singleton `name` at `key` (getSingletonResolutionVersionToApply), as a
   * function of the name and key: the product's children and manifest are read once, and only when there are products
   */
  singletonReferences: (productChildren: () => Set<string>, productManifest: () => any) => (name: string, key: string | null) => string | null;
};

type FocusClass = focusRecursiveUtils.FocusClass;

/** folders whose manifests the model reads beyond the lockfiles' workspaces (none for a whole-repo install) */
export function focusManifestFolders(focus: StateFocus | null): Array<string> {
  return focus === null ? [] : [...Object.keys(focus.classes), ...Object.keys(focus.globs)];
}

/**
 * The model: from a focused bake's header, or (`focus` null) a whole-repo bake's constants, where `workspacesA` gives
 * A's workspaces (lockfile A's entries, read when first needed)
 */
export function focusModelOf(focus: StateFocus | null, workspacesA: () => Iterable<string>): FocusModel {
  if (focus !== null) {
    return {
      products: focus.products,
      productPaths: Object.values(focus.productPaths),
      productPath: focus.productPaths[focus.products[0]],
      classA: p => focus.classes[p],
      classesA: () => Object.entries(focus.classes),
      singletonsA: () => focus.singletons,
      closureA: focus.closure,
      globsA: focus.globs,
      manifestFolders: focusManifestFolders(focus),
      select: (closure, childrenOf) => focusRecursiveUtils.selectFocus(Object.values(focus.productPaths), closure(), focusRecursiveUtils.recursiveChildren(childrenOf())),
      singletonReferences: (productChildren, productManifest) => {
        // focusRecursiveUtils.singletonReference with the product's ranges merged once
        let children: Set<string> | null = null;
        let ranges: Record<string, any> | null = null;
        return (name, key) => {
          if (key !== null && (children ??= productChildren()).has(key))
            return `workspace:^`;
          if (ranges === null) {
            const m = productManifest();
            ranges = {...m?.dependencies, ...m?.devDependencies};
          }
          return ranges![name] ?? null;
        };
      },
    };
  }
  let wsA: Set<string> | null = null;
  const isWsA = (p: string) => (wsA ??= new Set(workspacesA())).has(p);
  return {
    products: [],
    productPaths: [],
    productPath: null,
    classA: p => isWsA(p) ? `full` : undefined,
    classesA: () => {
      isWsA(``);
      return [...wsA!].map(p => [p, `full`]);
    },
    singletonsA: recorded => recorded === null ? null : Object.fromEntries(recorded.map(n => [n, `workspace:^`])),
    closureA: [],
    globsA: {},
    // the lockfiles' workspaces are every workspace of A and B
    manifestFolders: [],
    select: () => () => `full`,
    singletonReferences: () => () => `workspace:^`,
  };
}
