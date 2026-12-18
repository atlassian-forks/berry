// Focused installs (`afm install <product>`, `workspaces focus-recursive <product>`): the command's rules are
// plugin-workspace-tools' focusRecursive, shared with it. What is here is the part of Yarn the install (ci.ts) has to
// model to apply them to B's manifests without a Project: the workspace children their `workspaces` patterns give.

import path                                        from 'path';

import {globToRegExp}                              from './walk';

/** A model input the focus support does not cover: the install takes the replay path */
export class FocusUnsupported extends Error {
  constructor(message: string, readonly subcase: string | null = null) {
    super(message);
  }
}

/** A manifest's `workspaces` patterns (the array, or the `packages` of the object form) */
export function workspacePatterns(m: any): Array<string> {
  const list = Array.isArray(m?.workspaces) ? m.workspaces : Array.isArray(m?.workspaces?.packages) ? m.workspaces.packages : [];
  return list.filter((g: unknown) => typeof g === `string`);
}

const LITERAL_PATH = /^[a-zA-Z0-9_@.\-/]+$/;
const NON_LITERAL_SEGMENTS = new Set([``, `.`, `node_modules`, `.git`, `.yarn`]);
const isLiteralPath = (g: string) => LITERAL_PATH.test(g) && g.split(`/`).every(seg => !NON_LITERAL_SEGMENTS.has(seg));

/**
 * Workspace#workspacesCwds from patterns: a literal pattern (Yarn's isLiteralPath) is the folder it names, `../`
 * paths included; a glob is matched by fast-glob (onlyDirectories, no dot folders, node_modules ignored), as
 * walk.ts globToRegExp models it (`*`, `?` and `**` segments). A folder counts if it is one of the project's
 * workspaces. Negated patterns, braces and globs reaching above the workspace are not modelled
 */
export function workspaceChildren(wsPaths: Array<string>, patternsOf: (p: string) => Array<string>): (p: string) => Array<string> {
  const isWs = new Set(wsPaths);
  const fileOf = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
  return (p: string): Array<string> => {
    const patterns = patternsOf(p);
    if (patterns.some(g => g.startsWith(`!`)))
      throw new FocusUnsupported(`focus: ${fileOf(p)} has a negated workspaces pattern (not modelled)`, `focus-pattern-negated`);
    const out: Array<string> = [];
    for (const g of patterns) {
      if (isLiteralPath(g)) {
        const c = path.posix.normalize(p === `` ? g : `${p}/${g}`).replace(/\/+$/, ``);
        if (c !== `.` && c !== `..` && !c.startsWith(`../`) && isWs.has(c))
          out.push(c);
        continue;
      }
      const segs = g.replace(/^(\.\/)+/, ``).replace(/\/+$/, ``).split(`/`);
      const re = segs.some(seg => NON_LITERAL_SEGMENTS.has(seg) || seg === `..`) ? null : globToRegExp(g);
      if (re === null)
        throw new FocusUnsupported(`focus: ${fileOf(p)} has the workspaces pattern ${g} (only \`*\`, \`?\` and \`**\` globs below the workspace are modelled)`, `focus-pattern-not-glob`);
      const prefix = p === `` ? `` : `${p}/`;
      for (const w of wsPaths) {
        if (w === `` || !w.startsWith(prefix))
          continue;
        const rel = w.slice(prefix.length);
        if (rel.split(`/`).some(seg => NON_LITERAL_SEGMENTS.has(seg)))
          continue;
        if (re.test(rel))
          out.push(w);
      }
    }
    return out;
  };
}
