// yarn.lock, read without parsing all of it: an index of keys and entries parsed on first use

import {LockEntry}      from './common';
import {hoisterIdentOf} from '../placer';
import {typesNameOf}    from './ranges';
import {ruleHit}        from '../rules';
import {nameOfIdent}    from '../state';

/** Lockfile lookups by key and by resolution line, from one scan of the file (instead of a scan per lookup) */
export class LockIndex {
  private keys: Map<string, number> | null = null;
  private resolutions: Map<string, number> | null = null;
  constructor(public buf: Buffer) {}

  /** the first entry (in file order) whose key list holds `descriptor`: only header lines (starting with `"` or `? `)
   * hold keys, and a key matches only as a whole */
  entryByKey(descriptor: string): LockEntry | null {
    if (this.keys === null) {
      const buf = this.buf;
      const starts: Array<number> = [];
      if (buf[0] === 34 || (buf[0] === 63 && buf[1] === 32))
        starts.push(0);
      for (let at = buf.indexOf(`\n"`); at >= 0; at = buf.indexOf(`\n"`, at + 1))
        starts.push(at + 1);
      for (let at = buf.indexOf(`\n? `); at >= 0; at = buf.indexOf(`\n? `, at + 1))
        starts.push(at + 1);
      starts.sort((x, y) => x - y);
      const m = new Map<string, number>();
      for (const s of starts) {
        let nl = buf.indexOf(10, s);
        if (nl < 0)
          nl = buf.length;
        const line = buf.toString(`utf8`, s, nl);
        const header = line.startsWith(`? `) ? line.slice(2) : line.replace(/:$/, ``);
        let keys: Array<string>;
        try {
          keys = unquote(header).split(`, `).map((k: string) => k.trim());
        } catch {
          continue;
        }
        for (const k of keys)
          if (!m.has(k))
            m.set(k, s);
      }
      this.keys = m;
    }
    const at = this.keys.get(descriptor);
    return at === undefined ? null : parseEntry(this.buf, at).entry;
  }

  /** start of the first line `  resolution: "<raw>"` (raw as written, without escapes) */
  resolutionLine(raw: string): number {
    if (this.resolutions === null) {
      const buf = this.buf;
      const m = new Map<string, number>();
      const needle = Buffer.from(`\n  resolution: "`);
      for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) {
        const from = at + needle.length;
        const end = buf.indexOf(34, from);
        if (end < 0 || buf[end + 1] !== 10)
          continue;
        const value = buf.toString(`utf8`, from, end);
        if (!m.has(value))
          m.set(value, at + 1);
      }
      this.resolutions = m;
    }
    return this.resolutions.get(raw) ?? -1;
  }

  private wsPaths: Map<string, string> | null = null;
  private wsNames: Map<string, string> | null = null;
  private indexWorkspaces() {
    this.resolutionLine(``);
    const byName = new Map<string, string>();
    const byPath = new Map<string, string>();
    for (const r of this.resolutions!.keys()) {
      const at = r.indexOf(`@workspace:`, 1);
      if (at <= 0)
        continue;
      const name = r.slice(0, at);
      const raw = r.slice(at + `@workspace:`.length);
      const p = raw === `.` ? `` : raw;
      if (!byName.has(name))
        byName.set(name, p);
      if (!byPath.has(p))
        byPath.set(p, name);
    }
    this.wsPaths = byName;
    this.wsNames = byPath;
  }
  /** the path of the workspace called `name`, from its entry's resolution line `<name>@workspace:<path>` */
  workspacePath(name: string): string | null {
    if (this.wsPaths === null)
      this.indexWorkspaces();
    return this.wsPaths!.get(name) ?? null;
  }
  /** every workspace's name by path ('' for the root), from the resolution lines `<name>@workspace:<path>` */
  workspaceNames(): Map<string, string> {
    if (this.wsNames === null)
      this.indexWorkspaces();
    return this.wsNames!;
  }

  private patches: Map<string, number> | null = null;
  /** start of the first resolution line `  resolution: "<name>@patch:...#<ref>"` */
  patchLine(name: string, ref: string): number {
    if (this.patches === null) {
      this.resolutionLine(``);
      const m = new Map<string, number>();
      for (const [value, at] of this.resolutions!) {
        const p = value.indexOf(`@patch:`);
        if (p <= 0)
          continue;
        const n = value.slice(0, p);
        for (let h = value.indexOf(`#`); h >= 0; h = value.indexOf(`#`, h + 1)) {
          const key = `${n}\0${value.slice(h + 1)}`;
          if (!m.has(key))
            m.set(key, at);
        }
      }
      this.patches = m;
    }
    return this.patches.get(`${name}\0${ref}`) ?? -1;
  }
}

export const unquote = (s: string) => {
  s = s.trim();
  if (s.startsWith(`"`))
    return JSON.parse(s);
  return s;
};

// folder locators to idents, the hoister's way (virtual and patch references alike)
export const devirt = hoisterIdentOf;

/** Byte offsets of line starts, only as far as needed */
export class Lines {
  starts: Array<number> = [0];
  constructor(public buf: Buffer) {}
  offsetOf(line: number) {
    // 1-based line number
    while (this.starts.length < line) {
      const prev = this.starts[this.starts.length - 1];
      const nl = this.buf.indexOf(10, prev);
      if (nl < 0)
        return this.buf.length;
      this.starts.push(nl + 1);
    }
    return this.starts[line - 1];
  }
}

/** Parse the lockfile entry whose header starts at `start` */
/** The hoister's ident for a locator (hoist.ts makeIdent): the reference after its last `#`, which
 * devirtualises and also cuts a `patch:` locator down to its selector */
export function parseEntry(buf: Buffer, start: number): {entry: LockEntry, end: number} {
  let end = buf.indexOf(`\n\n`, start);
  if (end < 0)
    end = buf.length;
  const lines = buf.toString(`utf8`, start, end).split(`\n`);
  // a long key list is written as a YAML complex key: `? "a, b, ..."` then a line holding `:`
  const header = lines[0].startsWith(`? `) ? lines[0].slice(2) : lines[0].replace(/:$/, ``);
  const keys = unquote(header).split(`, `).map((k: string) => k.trim());
  const entry: LockEntry = {keys, resolution: ``, dependencies: {}, peerDependencies: {}, peerMeta: [], other: []};
  let section: string | null = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith(`    `)) {
      if (section === `dependencies` || section === `peerDependencies`) {
        const m = line.trim().match(/^("(?:[^"\\]|\\.)*"|[^:]+):\s*(.*)$/);
        if (m)
          entry[section][unquote(m[1])] = unquote(m[2]);
      } else if (section === `peerDependenciesMeta`) {
        if (!line.startsWith(`      `)) {
          const m = line.trim().match(/^("(?:[^"\\]|\\.)*"|[^:]+):\s*$/);
          if (m)
            entry.peerMeta.push(unquote(m[1]));
        }
      } else if (section !== null) {
        entry.other.push(`${section}:${line.trim()}`);
      }
      continue;
    }
    const m = line.trim().match(/^([A-Za-z]+):\s*(.*)$/);
    if (!m)
      continue;
    const [, field, value] = m;
    section = value === `` ? field : null;
    if (field === `resolution`)
      entry.rawResolution = unquote(value);
    else if (field === `version`)
      entry.version = unquote(value);
    else if (field === `checksum`)
      entry.checksum = unquote(value);
    else if (value !== `` && field !== `checksum`)
      entry.other.push(`${field}:${value}`);
  }
  // hoist.ts makeIdent cuts a reference after its first `#`. A package with peers is always a virtual copy
  // (`virtual:<hash>#patch:…#…`), so its ident keeps the whole patch reference; one without peers is not,
  // so a patch is cut down to its selector
  const raw = entry.rawResolution ?? ``;
  entry.resolution = (Object.keys(entry.peerDependencies).length > 0 || entry.peerMeta.length > 0) ? raw : hoisterIdentOf(raw);
  return {entry, end};
}

/** Start of the entry whose lines include the line starting at `off` (-1 on a blank line) */
export function entryStartAt(buf: Buffer, off: number) {
  let pos = off;
  for (;;) {
    if (pos >= buf.length || buf[pos] === 10)
      return -1;
    if (buf[pos] === 34 /* " */ || (buf[pos] === 63 /* ? */ && buf[pos + 1] === 32))
      return pos;
    if (pos === 0)
      return -1;
    const prev = buf.lastIndexOf(10, pos - 2);
    pos = prev < 0 ? 0 : prev + 1;
  }
}
export const peersOf = (e: LockEntry) => {
  const declared = new Set([...Object.keys(e.peerDependencies), ...e.peerMeta]);
  const out = new Set(declared);
  for (const p of declared) {
    if (p.startsWith(`@types/`))
      continue;
    const t = `@types/${typesNameOf(p)}`;
    if (!declared.has(t) && e.dependencies[t] === undefined) {
      out.add(t);
      ruleHit(`implicit-types-peers`, nameOfIdent(e.resolution));
    }
  }
  return [...out].sort();
};
