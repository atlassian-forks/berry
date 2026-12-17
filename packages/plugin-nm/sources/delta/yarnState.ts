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

type LayoutBlock = {key: string, locations: Array<string>, aliases: string, bin: Map<string, Array<[string, string]>> | null};

const parseBlock = (text: string): LayoutBlock => {
  const lines = text.split(`\n`);
  const key = JSON.parse(lines[0].slice(0, -1));
  const locations: Array<string> = [];
  let aliases = ``;
  let bin: Map<string, Array<[string, string]>> | null = null;
  let section = ``;
  let binLoc: Array<[string, string]> | null = null;
  for (const line of lines.slice(1)) {
    if (line === `  locations:` || line === `  aliases:` || line === `  bin:`) {
      section = line.trim().slice(0, -1);
      if (section === `aliases`)
        aliases += `${line}\n`;
      if (section === `bin`)
        bin = new Map();
      continue;
    }
    if (section === `locations`) {
      locations.push(JSON.parse(line.replace(/^ {4}- /, ``)));
    } else if (section === `aliases`) {
      aliases += `${line}\n`;
    } else if (section === `bin`) {
      if (/^ {4}"/.test(line)) {
        binLoc = [];
        bin!.set(JSON.parse(line.trim().slice(0, -1)), binLoc);
      } else {
        const m = /^ {6}("(?:[^"\\]|\\.)*"): (.*)$/.exec(line)!;
        binLoc!.push([JSON.parse(m[1]), JSON.parse(m[2])]);
      }
    } else {
      throw new Error(`unexpected line in node_modules/.yarn-state.yml: ${line}`);
    }
  }
  return {key, locations, aliases, bin};
};

const printBlock = (b: LayoutBlock) => {
  let out = `${JSON.stringify(b.key)}:\n  locations:\n${sortLocations(b.locations).map(l => `    - ${JSON.stringify(l)}`).join(`\n`)}`;
  if (b.aliases)
    out += `\n${b.aliases.replace(/\n$/, ``)}`;
  if (b.bin !== null && b.bin.size > 0) {
    out += `\n  bin:`;
    for (const [location, links] of b.bin) {
      out += `\n    ${JSON.stringify(location)}:`;
      for (const [name, target] of links)
        out += `\n      ${JSON.stringify(name)}: ${JSON.stringify(target)}`;
    }
  }
  return out;
};

/**
 * node_modules/.yarn-state.yml for the tree as `--delta` left it (treeState.ts): every folder under
 * the locator it now holds (its virtual instance aside: a later install that keys it otherwise writes it again) and
 * the `.bin` names it decided (the rest as Yarn recorded them). Byte for byte it is not Yarn's (that needs Yarn's
 * hoister), but a later normal install that reads it finds what is on disk, as it would after its own install
 */
export function patchLayout(cwd: string, folders: Array<{folder: string, to: string | null}>, bins: Array<{location: string, links: Array<[string, string]>, removed?: Array<string>, partial: boolean}>, topLevel: string) {
  if (folders.length === 0 && bins.every(b => b.links.length === 0 && (b.removed ?? []).length === 0))
    return;
  const statePath = path.join(cwd, `node_modules/.yarn-state.yml`);
  const content = fs.readFileSync(statePath, `utf8`);
  const {head, blocks} = split(content);
  const byKey = new Map<string, LayoutBlock>();
  const holder = new Map<string, LayoutBlock>();
  for (const raw of blocks) {
    const b = parseBlock(raw.text);
    byKey.set(b.key, b);
    for (const l of b.locations)
      holder.set(l, b);
  }
  const touched = new Set<LayoutBlock>();
  for (const {folder, to} of folders) {
    const prev = holder.get(folder);
    if (prev) {
      prev.locations = prev.locations.filter(l => l !== folder);
      touched.add(prev);
      holder.delete(folder);
    }
    if (to === null)
      continue;
    let b = byKey.get(to);
    if (!b) {
      b = {key: to, locations: [], aliases: ``, bin: null};
      byKey.set(to, b);
    }
    if (!b.locations.includes(folder))
      b.locations.push(folder);
    holder.set(folder, b);
    touched.add(b);
  }
  const top = byKey.get(topLevel);
  if (top && bins.length > 0) {
    top.bin ??= new Map();
    for (const {location, links, removed = [], partial} of bins) {
      const key = location === `` ? `.` : location;
      const nm = path.join(cwd, location, `node_modules`);
      const rel: Array<[string, string]> = links.map(([name, target]) => [name, path.relative(nm, target)]);
      let list = rel;
      if (partial) {
        const m = new Map(top.bin.get(key) ?? []);
        for (const name of removed)
          m.delete(name);
        for (const [name, target] of rel)
          m.set(name, target);
        list = [...m];
      }
      if (list.length === 0)
        top.bin.delete(key);
      else
        top.bin.set(key, list);
    }
  }
  for (const b of touched)
    if (b.locations.length === 0 && b !== top)
      byKey.delete(b.key);
  const keys = [...byKey.keys()].sort();
  fs.writeFileSync(statePath, `${head}\n\n${keys.map(k => printBlock(byKey.get(k)!)).join(`\n\n`)}\n`);
}
