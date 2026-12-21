// yarn.lock, read without parsing all of it: an index of keys and entries parsed on first use

import {Guard, LockEntry} from './common';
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

  private resolutionsByStart = new Map<number, string>();
  /** entryByKey(descriptor)?.resolution, parsed once per entry */
  resolutionByKey(descriptor: string): string | null {
    if (this.keys === null)
      this.entryByKey(descriptor);
    const at = this.keys!.get(descriptor);
    if (at === undefined)
      return null;
    let r = this.resolutionsByStart.get(at);
    if (r === undefined) {
      r = rawResolutionOf(this.buf, at) ?? parseEntry(this.buf, at).entry.resolution;
      this.resolutionsByStart.set(at, r);
    }
    return r;
  }

  private rawResolutionsByStart = new Map<number, string>();
  /** entryByKey(descriptor) as written (rawResolution ?? resolution), parsed once per entry */
  rawResolutionByKey(descriptor: string): string | null {
    if (this.keys === null)
      this.entryByKey(descriptor);
    const at = this.keys!.get(descriptor);
    if (at === undefined)
      return null;
    let r = this.rawResolutionsByStart.get(at);
    if (r === undefined) {
      r = rawResolutionOf(this.buf, at) ?? (e => e.rawResolution ?? e.resolution)(parseEntry(this.buf, at).entry);
      this.rawResolutionsByStart.set(at, r);
    }
    return r;
  }

  private resolutionLineStarts: Array<number> | null = null;
  private resolutionLinesByName: Map<string, Array<number>> | null = null;
  /** starts of the lines beginning `  resolution: "<prefix>`, in file order (one scan of the file for every prefix) */
  resolutionLinesStartingWith(prefix: string): Array<number> {
    const buf = this.buf;
    const skip = `  resolution: "`.length;
    if (this.resolutionLineStarts === null) {
      const starts: Array<number> = [];
      // by the bytes before the value's first `@` after its first byte (latin1: one char per byte)
      const byName = new Map<string, Array<number>>();
      const needle = Buffer.from(`\n  resolution: "`);
      for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) {
        const s = at + 1;
        starts.push(s);
        const v = s + skip;
        let nl = buf.indexOf(10, v);
        if (nl < 0)
          nl = buf.length;
        const q = buf.indexOf(64, v + 1);
        if (q < 0 || q >= nl)
          continue;
        const name = buf.toString(`latin1`, v, q);
        const l = byName.get(name);
        if (l)
          l.push(s);
        else
          byName.set(name, [s]);
      }
      this.resolutionLineStarts = starts;
      this.resolutionLinesByName = byName;
    }
    const p = Buffer.from(prefix);
    // `<name>@` with no other `@` after the name's first byte: the lines whose value's name is those bytes
    if (p.length >= 2 && p[p.length - 1] === 64 && p.indexOf(64, 1) === p.length - 1 && p.indexOf(10) < 0)
      return [...(this.resolutionLinesByName!.get(p.toString(`latin1`, 0, p.length - 1)) ?? [])];
    const out: Array<number> = [];
    for (const s of this.resolutionLineStarts)
      if (s + skip + p.length <= buf.length && buf.compare(p, 0, p.length, s + skip, s + skip + p.length) === 0)
        out.push(s);
    return out;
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

/** parseEntry(buf, start).entry.resolution when the resolution is its own hoister ident (then the peers do not
 * matter), reading only the lines parseEntry reads fields from; null otherwise */
const rawResolutionOf = (buf: Buffer, start: number): string | null => {
  let end = buf.indexOf(`\n\n`, start);
  if (end < 0)
    end = buf.length;
  let raw: string | undefined;
  let pos = buf.indexOf(10, start);
  if (pos < 0 || pos >= end)
    return null;
  pos++;
  while (pos <= end) {
    let nl = buf.indexOf(10, pos);
    if (nl < 0 || nl > end)
      nl = end;
    // (a dependency or other section line: parseEntry reads no field from it)
    if (!(buf[pos] === 32 && buf[pos + 1] === 32 && buf[pos + 2] === 32 && buf[pos + 3] === 32 && pos + 4 <= nl)) {
      const line = buf.toString(`utf8`, pos, nl);
      if (!line.startsWith(`    `)) {
        const m = line.trim().match(/^([A-Za-z]+):\s*(.*)$/);
        if (m && m[1] === `resolution`)
          raw = unquote(m[2]);
      }
    }
    if (nl >= end)
      break;
    pos = nl + 1;
  }
  if (raw === undefined || hoisterIdentOf(raw) !== raw)
    return null;
  return raw;
};

/**
 * The npm aliases a lockfile's dependency lines give (`<alias>: "npm:<name>@<range>"`): name -> aliases. The lines
 * `/^ +"?([^"\s:]+)"?: "?npm:((?:@[^/@"\s]+\/)?[^@"\s]+)@/gm` matches, without running it over the whole text (it
 * tries every offset there): each line with an `npm:<name>@` on it, then that line from its start (a line start as `^`
 * sees one: after \n, \r, U+2028 or U+2029). An `npm:` with no `<name>@` after it is passed over with the name it
 * could have had (no `npm:` inside that has one either), so that the scan stays linear on any text
 */
export function npmAliasNamesOf(text: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const hit = /npm:(?:((?:@[^/@"\s]+\/)?[^@"\s]+@)|[^@"\s]*)/g;
  const line = / +"?([^"\s:]+)"?: "?npm:((?:@[^/@"\s]+\/)?[^@"\s]+)@/y;
  const isEol = (c: number) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
  for (let h = hit.exec(text); h !== null; h = hit.exec(text)) {
    if (h[1] === undefined)
      continue;
    let start = h.index;
    while (start > 0 && !isEol(text.charCodeAt(start - 1)))
      start--;
    line.lastIndex = start;
    const m = line.exec(text);
    if (m !== null && m[1] !== m[2]) {
      let l = out.get(m[2]);
      if (!l)
        out.set(m[2], l = new Set());
      l.add(m[1]);
    }
    let end = h.index;
    while (end < text.length && !isEol(text.charCodeAt(end)))
      end++;
    hit.lastIndex = end;
  }
  return out;
}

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
  // each entry is parsed once per buffer (and workspace edges source); readers get their own copy to edit
  let m = parsedEntries.get(buf);
  if (m === undefined)
    parsedEntries.set(buf, m = new Map());
  const edgesOf = workspaceEdgeSources.get(buf);
  let hit = m.get(start);
  if (hit === undefined || hit.edgesOf !== edgesOf) {
    hit = {...parseEntryOnce(buf, start), edgesOf};
    m.set(start, hit);
  }
  return {entry: copyEntry(hit.entry), end: hit.end};
}
const parsedEntries = new WeakMap<Buffer, Map<number, {entry: LockEntry, end: number, edgesOf: WorkspaceEdgesOf | undefined}>>();
const copyEntry = (e: LockEntry): LockEntry => ({
  ...e,
  keys: [...e.keys],
  dependencies: {...e.dependencies},
  peerDependencies: {...e.peerDependencies},
  peerMeta: [...e.peerMeta],
  other: [...e.other],
});
function parseEntryOnce(buf: Buffer, start: number): {entry: LockEntry, end: number} {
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
    if (field === `resolution`) {
      entry.rawResolution = unquote(value);
    } else if (field === `version`) {
      entry.version = unquote(value);
    } else if (field === `checksum`) {
      entry.checksum = unquote(value);
    } else if (field === `integrity`) {
      entry.integrity = unquote(value);
    } else if (value !== ``) {
      entry.other.push(`${field}:${value}`);
    }
  }
  // hoist.ts makeIdent cuts a reference after its first `#`. A package with peers is always a virtual copy
  // (`virtual:<hash>#patch:…#…`), so its ident keeps the whole patch reference; one without peers is not,
  // so a patch is cut down to its selector
  const raw = entry.rawResolution ?? ``;
  entry.resolution = (Object.keys(entry.peerDependencies).length > 0 || entry.peerMeta.length > 0) ? raw : hoisterIdentOf(raw);
  const edgesOf = workspaceEdgeSources.get(buf);
  if (edgesOf !== undefined)
    putWorkspaceEdgesBack(entry, edgesOf);
  return {entry, end};
}

/**
 * A workspace's `workspace:` dependencies that compactLockfile `workspaceEdges` leaves out of its entry, by name, as
 * its manifest at that side declares them; null when the side has no manifest at that path
 */
export type WorkspaceEdgesOf = (wsPath: string) => ReadonlyMap<string, string> | null;

// A view of a lockfile that leaves out workspace edges (lockfileView.ts) -> where its workspaces' edges come from.
// Every entry parsed out of the view gets them back, so each reader sees the full format's entry while only the
// workspaces a plan reads have their manifests read
const workspaceEdgeSources = new WeakMap<Buffer, WorkspaceEdgesOf>();

/** Entries parsed out of `view` (a lockfile view without workspace edges) get their workspace edges from `edgesOf` */
export function lendWorkspaceEdges(view: Buffer, edgesOf: WorkspaceEdgesOf) {
  workspaceEdgeSources.set(view, edgesOf);
}

// The full format lists a workspace's dependencies sorted by name (syml.ts); an entry it lists kept a range other
// than the manifest's (a reduced one), and Yarn asserts none of the manifest's `workspace:` ones is missing
function putWorkspaceEdgesBack(entry: LockEntry, edgesOf: WorkspaceEdgesOf) {
  const raw = entry.rawResolution ?? ``;
  const at = raw.indexOf(`@workspace:`, 1);
  if (at < 0)
    return;
  const ref = raw.slice(at + `@workspace:`.length);
  const edges = edgesOf(ref === `.` ? `` : ref);
  if (edges === null)
    throw new Guard(`yarn.lock lists the workspace ${ref}, which has no manifest: its workspace edges are not known`, `lock-workspace-no-manifest`);
  let added = false;
  for (const [name, range] of edges) {
    if (!(name in entry.dependencies)) {
      entry.dependencies[name] = range;
      added = true;
    }
  }
  if (added) {
    const sorted: Record<string, string> = {};
    for (const name of Object.keys(entry.dependencies).sort((x, y) => x < y ? -1 : x > y ? 1 : 0))
      sorted[name] = entry.dependencies[name];
    entry.dependencies = sorted;
  }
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
/** an entry's peers: declared ones and the @types peers they imply (`hit`: records implicit-types-peers) */
export const peersOf = (e: LockEntry, hit = true) => {
  const declared = new Set([...Object.keys(e.peerDependencies), ...e.peerMeta]);
  const out = new Set(declared);
  for (const p of declared) {
    if (p.startsWith(`@types/`))
      continue;
    const t = `@types/${typesNameOf(p)}`;
    if (!declared.has(t) && e.dependencies[t] === undefined) {
      out.add(t);
      if (hit)
        ruleHit(`implicit-types-peers`, nameOfIdent(e.resolution));
    }
  }
  return [...out].sort();
};
