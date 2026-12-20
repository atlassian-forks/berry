// Which of RULES.md's rules, stop sub-cases and exact-path codes the passing scenarios reached.
import fs   from 'fs';
import path from 'path';

import {ScenarioResult, passed} from './check';

/** set by the Yarn bundle build (embed.js) to plugin-nm's RULES.md */
export const embeddedRulesDoc: string | null = null;

export function rulesDoc(): string {
  return embeddedRulesDoc ?? fs.readFileSync(path.join(__dirname, `../../../../../plugin-nm/sources/delta/RULES.md`), `utf8`);
}

export type Targets = {rules: Array<string>, subcases: Array<string>, exact: Array<string>};

export function parseRulesDoc(text: string): Targets {
  const section = (title: string) => {
    const start = text.indexOf(`\n## ${title}\n`);
    if (start < 0)
      return ``;
    const end = text.indexOf(`\n## `, start + 4);
    return text.slice(start, end < 0 ? undefined : end);
  };
  const rules = [...section(`Rules`).matchAll(/^#### `([a-z0-9-]+)`/gm)].map(m => m[1]);
  const subcases = [...section(`Sub-case codes`).matchAll(/^\| `(stop-[a-z0-9-]+)` \| `([a-z0-9-]+)` \|/gm)].map(m => `${m[1]}/${m[2]}`);
  const exact = [...section(`Exact-path codes`).matchAll(/^\| `(exact-[a-z0-9-]+)` \|/gm)].map(m => m[1]);
  return {rules: [...new Set(rules)], subcases: [...new Set(subcases)], exact: [...new Set(exact)]};
}

export type Coverage = {[K in keyof Targets]: {reached: Array<string>, missing: Array<string>}};

export function coverageOf(targets: Targets, results: Array<ScenarioResult>): Coverage {
  const rules = new Set<string>();
  const subcases = new Set<string>();
  const exact = new Set<string>();
  for (const r of results) {
    if (!passed(r))
      continue;
    for (const id of r.outcome.rules ?? [])
      rules.add(id);
    if (r.outcome.stop && r.outcome.subcase)
      subcases.add(`${r.outcome.stop}/${r.outcome.subcase}`);
    if (r.outcome.exactSubcase)
      exact.add(r.outcome.exactSubcase.startsWith(`exact-apply-`) ? `exact-apply-<code>` : r.outcome.exactSubcase);
  }
  const split = (all: Array<string>, got: Set<string>) => ({reached: all.filter(x => got.has(x)), missing: all.filter(x => !got.has(x))});
  return {rules: split(targets.rules, rules), subcases: split(targets.subcases, subcases), exact: split(targets.exact, exact)};
}

export function formatCoverage(c: Coverage, detail: boolean) {
  const line = (name: string, x: {reached: Array<string>, missing: Array<string>}) =>
    `  ${name}: ${x.reached.length} of ${x.reached.length + x.missing.length}${detail && x.missing.length > 0 ? `\n    not reached: ${x.missing.join(` `)}` : ``}`;
  return [`Coverage of RULES.md by passing scenarios:`, line(`rules`, c.rules), line(`stop sub-cases`, c.subcases), line(`exact-path codes`, c.exact)].join(`\n`);
}
