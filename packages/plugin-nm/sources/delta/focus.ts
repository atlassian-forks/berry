// Focused installs (`afm install <product>`, `workspaces focus-recursive <product>`): the command's rules are
// plugin-workspace-tools' focusRecursive, shared with it. What is here is the part of Yarn the install (ci.ts) has to
// model to apply them to B's manifests without a Project: the workspace children their `workspaces` patterns give.

import path                                        from 'path';

/** A model input the focus support does not cover: the install takes the exact path */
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
      throw new FocusUnsupported(`focus: ${fileOf(p)} has a negated workspaces pattern (not modelled)`, `focus-negated-workspaces-pattern-not`);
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
        throw new FocusUnsupported(`focus: ${fileOf(p)} has the workspaces pattern ${g} (only plain and \`*\` segments are modelled)`, `focus-workspaces-pattern-only-plain`);
      const full = [...(p === `` ? [] : p.split(`/`)), ...segs];
      for (const w of bySegments.get(full.length) ?? [])
        if (full.every((seg, k) => seg === `*` ? !w[k].startsWith(`.`) && !NON_LITERAL_SEGMENTS.has(w[k]) : seg === w[k]))
          out.push(w.join(`/`));
    }
    return out;
  };
}
