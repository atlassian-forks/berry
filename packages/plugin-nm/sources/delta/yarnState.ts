// `install --delta` and node_modules/.yarn-state.yml: the workspace entries only.
//
// afm reads this file for the workspaces a checkout declares, so when workspaces are added, removed, moved or
// renamed, their entries (`name@workspace:path`, never virtual) are written for B the way Yarn's
// writeInstallState writes them: blocks sorted by locator (JavaScript's default sort), locations sorted the way
// buildLocatorMap sorts them. Every other entry keeps what tree A had (the virtual names need Yarn's own walk).

import fs   from 'fs';
import path from 'path';

type Block = {key: string, text: string};

const split = (content: string) => {
  // header and __metadata come first; then one block per locator, separated by blank lines
  const parts = content.split(/\n\n(?=")/);
  const head = parts.shift()!;
  const blocks: Array<Block> = parts.map(text => ({key: JSON.parse(text.slice(0, text.indexOf(`:\n`))), text: text.replace(/\n+$/, ``)}));
  return {head, blocks};
};

// buildLocatorMap: split on `:` (always one part), then descending
const sortLocations = (locations: Array<string>) => locations.slice().sort((a, b) => a === b ? 0 : b > a ? 1 : -1);

/** Workspace entries changed: locator -> its locations at B (empty: the entry goes) */
export function updateWorkspaceEntries(cwd: string, changes: Map<string, Array<string>>) {
  const statePath = path.join(cwd, `node_modules/.yarn-state.yml`);
  let content: string;
  try {
    content = fs.readFileSync(statePath, `utf8`);
  } catch {
    return 0;
  }
  const {head, blocks} = split(content);
  const byKey = new Map(blocks.map(b => [b.key, b]));
  let changed = 0;
  for (const [key, locations] of changes) {
    const prev = byKey.get(key);
    if (locations.length === 0) {
      if (prev) {
        byKey.delete(key);
        changed++;
      }
      continue;
    }
    // a workspace entry has its locations only (the top-level one also carries the bin map: left alone)
    if (prev && prev.text.includes(`\n  bin:\n`))
      continue;
    const text = `${JSON.stringify(key)}:\n  locations:\n${sortLocations(locations).map(l => `    - ${JSON.stringify(l)}`).join(`\n`)}`;
    if (prev?.text !== text) {
      byKey.set(key, {key, text});
      changed++;
    }
  }
  if (changed === 0)
    return 0;
  const keys = [...byKey.keys()].sort();
  const out = `${head}\n\n${keys.map(k => byKey.get(k)!.text).join(`\n\n`)}\n`;
  fs.writeFileSync(statePath, out);
  return changed;
}
