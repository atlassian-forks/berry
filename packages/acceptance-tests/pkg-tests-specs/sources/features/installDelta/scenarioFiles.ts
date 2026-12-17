// The scenario files: read from scenarios/ (or another folder), or embedded by the standalone bundle.
import fs   from 'fs';
import path from 'path';

import {Scenario} from './runner';

export type ScenarioEntry = {file: string, s: Scenario};

/** set by the standalone bundle (bundle.ts) to the scenario files it was built with */
export const embedded: Array<{file: string, text: string}> | null = null;

export function parseScenarioFiles(files: Array<{file: string, text: string}>): Array<ScenarioEntry> {
  const out: Array<ScenarioEntry> = [];
  for (const {file, text} of [...files].sort((a, b) => a.file.localeCompare(b.file)))
    for (const line of text.split(`\n`))
      if (line.trim())
        out.push({file, s: JSON.parse(line)});
  return out;
}

const readDir = (from: string) => fs.readdirSync(from).filter(f => f.endsWith(`.jsonl`)).map(file => ({file, text: fs.readFileSync(path.join(from, file), `utf8`)}));

/** the suite's own scenarios (or those of `dir`), plus the folders in `extra` and DELTA_SCENARIOS_EXTRA (path-delimited):
 * scenarios mined from a private project live with that project, not in this public repository */
export function loadScenarios(dir?: string, extra: Array<string> = []): Array<ScenarioEntry> {
  const files = !dir && embedded ? [...embedded] : readDir(dir ?? path.join(__dirname, `scenarios`));
  const more = [...extra, ...(process.env.DELTA_SCENARIOS_EXTRA ?? ``).split(path.delimiter).filter(Boolean)];
  for (const from of more)
    files.push(...readDir(path.resolve(from)));
  return parseScenarioFiles(files);
}
