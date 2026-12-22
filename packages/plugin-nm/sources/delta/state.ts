// `node_modules/.yarn-delta-state`: what `install --delta` knows about tree A.
//
// Layout (little endian):
//   0   8 bytes  magic `NMDELTA1`
//   8   u32      header length H, then H bytes of JSON (keys and counts)
//   ..  u32      slot count S (power of two), then S slots of 16 bytes:
//                u32 FNV-1a hash of the key, u32 record offset, u32 record length, u32 flags
//                (flags bit 0: deflate-raw compressed; length 0: empty slot)
//   ..  records, each the UTF-8 JSON of one key (except the raw lockfile, the string table and, from
//       format 4, name records)
//
// From format 4, name records are binary: their uses and containers are ids into shared tables
// (`\0strings`, `\0useshapes`, `\0usevalues`, `\0containers`), which the reader resolves.
//
// Keys are package names (alias names, as folders are named) and `\0ws:<path>`
// for workspace folders. The CI path reads the header, then one slot probe and
// one record per key it needs; it never reads the whole file.

import {Configuration, PackageExtensionType, Project, YarnVersion, structUtils} from '@yarnpkg/core';
import {PortablePath, npath, ppath, xfs}  from '@yarnpkg/fslib';
import {parseSyml}                        from '@yarnpkg/parsers';
import {focusRecursiveUtils}             from '@yarnpkg/plugin-workspace-tools';
import {spawnSync}                        from 'child_process';
import crypto                             from 'crypto';
import fs                                 from 'fs';
import zlib                               from 'zlib';

import {bakeBinClashes}                  from './binOrder';
import {DeltaGraph, DeltaNameRecord}      from './graph';
import {MANIFESTS_KEY, manifestsRecord}   from './manifestStore';
import {hoisterIdentOf}                  from './placer';
import type {GhostUse}                   from './placer';
import {deltaVersionOf}                  from './tooling';
import {yarnStateHash, keptTree}         from './treeState';

const MAGIC = `NMDELTA1`;
/** record holding the raw bytes of tree A's yarn.lock (read with getRaw) */
export const LOCKFILE_KEY = `\u0000lockfile`;

/**
 * What the bake records, as one number. `install --delta` only uses a state file of exactly this
 * format: a bake from another build may lack records the placer leans on (the root's walk windows,
 * nested windows, singletons, ...) or hold them differently, and a missing record must never turn
 * into a wrong placement, so any other format falls back to a normal install with the reason.
 * Bump it whenever the bake writes a new record or field, or changes what an existing one means.
 *   1 (or absent): every bake before this field (fork 72a3026 and older)
 *   2: `format` and `yarnVersion` in the header; records as of fork 72a3026 (the root's `pref[4]`
 *      walk ends, nested [ident, first, end] windows, singletons, scripts)
 *   3: a raw `\0lockfile` record (tree A's yarn.lock); uses no longer carry `dm`
 *   4: binary name records (NAME_MAGIC): uses as ids over `\0strings`, `\0useshapes` and `\0usevalues`,
 *      containers as ids into `\0containers`
 *   5: `\0walk` (the root's first-round walk input, walk.ts) and `\0ties` (names with root ties)
 *   6: a `\0extensions` record (the configuration's package extensions, in registration order)
 *   7: `\0builds` (built packages' dependency trees and the virtual instances in them) and `nodeVersion` in the
 *      header
 *   8: `\0binorder` carries `wsWindows` (each workspace's stretch of tree A's walk, also when it holds no folder)
 *   9: `\0prepeer` (Yarn's prepared package graph before the peer pass, for the exact path)
 *  10: `gh` (uses of nodes Yarn merged away) and `hist` (history regions) on the names the placer reproduces
 *      only with them or not at all
 *  11: `\0walk` carries `nestedCheck` (walk.ts walkNested checked against Yarn's walk at every nested hoisting root)
 *  12: `bakeCommit` in the header is the full commit id the bake ran at (HEAD, or NM_DELTA_BAKE_COMMIT); `--delta`
 *      takes A from it
 *  14: `deltaVersion` in the header (the project .yarnrc.yml's deltaVersion at the bake; `--delta` runs a normal
 *      install when B's .yarnrc.yml holds another); 13 is skipped, an earlier build's focused format
 * (`\0manifests`, manifestStore.ts, came without a bump: a state file without it reads the same manifests out of
 * git, and each one it holds is checked against its blob id. `hu` and `hx` on name records came without one too: the
 * header's `records` lists them (BAKE_RECORDS), and where a bake without them would decide a placement the planner
 * stops instead of reading their absence as none)
 */
export const STATE_FORMAT = 14;

/**
 * Name record fields a bake of this format may lack (older builds wrote the same format without them); the header's
 * `records` lists the ones the bake wrote.
 *   hu: per folder, the uses below its container whose instance can be the folder's while the folders up from them
 *       resolve them elsewhere
 *   hx: folders holding a reference no use below them targets
 */
export const BAKE_RECORDS = [`hu`, `hx`];

/** whether the bake wrote every one of these optional name record fields (BAKE_RECORDS) */
export const bakeHasRecords = (header: StateHeader, ...keys: Array<string>) => keys.every(k => header.records?.includes(k) ?? false);

/**
 * A focused bake (`nm-delta bake <product>`, tree A from `workspaces focus-recursive <product>`, as `afm install
 * <product>` installs) writes this format instead, so a build that knows only global bakes stops on it rather than
 * planning a global tree from it. Its header carries `focus`. Kept apart from the global numbers (1000 above them),
 * so it follows every global format bump without taking a number a later global format needs.
 */
export const STATE_FORMAT_FOCUSED = 1000 + STATE_FORMAT;

export type StateFocus = {
  /** the products the bake focused on (package names, sorted) */
  products: Array<string>;
  /** every workspace's class at A, by path ('' for the root) */
  classes: Record<string, focusRecursiveUtils.FocusClass>;
  /** the singleton workspaces' resolution as focus-recursive added it at A (null: none added) */
  singletons: Record<string, string | null>;
  /** each product's workspace path */
  productPaths: Record<string, string>;
  /** each workspace's `workspaces` patterns at A, by path (workspaces without any left out) */
  globs: Record<string, Array<string>>;
  /** the root's recursive `workspace:` dependencies (`dependencies` only) at A, by path: the `runtime` workspaces a
   * dependency change can add or drop */
  closure: Array<string>;
};

/** NM_DELTA_FOCUS=<product>[,<product>...]: the products the install focuses on (`afm install <product> --delta`) */
export function focusProductsWanted(): Array<string> {
  return (process.env.NM_DELTA_FOCUS ?? ``).split(`,`).map(s => s.trim()).filter(s => s !== ``).sort();
}

export type StateHeader = {
  /** file layout (magic, slots, records) */
  version: 1;
  /** what the records hold (STATE_FORMAT at the bake); absent before format 2 */
  format?: number;
  /** the Yarn build that baked it */
  yarnVersion?: string | null;
  /** Node at the bake (Yarn's build hash starts from it); format 3 on */
  nodeVersion?: string;
  /** the full commit id of tree A (format 12 on: `--delta` reads A from it); null when the bake could not tell it */
  bakeCommit: string | null;
  /**
   * the deltaVersion key in the project's .yarnrc.yml at the bake, null when unset (format 14 on); `--delta` runs a
   * normal install when B's .yarnrc.yml holds another value
   */
  deltaVersion?: string | null;
  /** the optional name record fields the bake wrote (BAKE_RECORDS); absent: none of them */
  records?: Array<string>;
  /**
   * sha1 of node_modules/.yarn-state.yml the bake checked its layout against (treeState.ts): `--delta` uses the state
   * file only while the tree's still matches (absent: an older bake, not checked)
   */
  yarnStateSha1?: string;
  lockfileSha256: string;
  nmMode: string;
  createdAt: string;
  counts: Record<string, number>;
  /** root manifest fields that change how descriptors resolve (resolutions, root: protocol inputs) */
  rootManifestSha256: string;
  /**
   * the resolved settings the layout depends on, wherever they came from (rc files, `YARN_*` variables) and the
   * architectures as Yarn resolves them on the bake machine (`layoutSettingsOf`); the fast path stops when they differ
   */
  layoutSettings?: Record<string, unknown>;
  /** a focused bake (format STATE_FORMAT_FOCUSED): what focus-recursive did to the project at A */
  focus?: StateFocus;
};

/** What `layoutSettings` holds: the settings that change which folders a root install writes */
export function layoutSettingsOf(configuration: Configuration): Record<string, unknown> {
  const {os, cpu, libc} = configuration.getSupportedArchitectures();
  return {
    nodeLinker: configuration.get(`nodeLinker`),
    nmMode: configuration.get(`nmMode`),
    nmHoistingLimits: configuration.get(`nmHoistingLimits`),
    nmSelfReferences: configuration.get(`nmSelfReferences`),
    supportedArchitectures: {os, cpu, libc},
  };
}

export type StateContainer = [parent: string | null, locs: Array<string>, workspace: 0 | 1];

export type StateNameRecord = DeltaNameRecord & {
  containers: Record<string, StateContainer>;
  /** per ident of this name: the names it depends on */
  deps: Record<string, Array<string>>;
  unsupported?: string;
  /** with `unsupported`: the self-check branch that failed (the bake self-check stop's sub-case) */
  unsupportedSubcase?: string;
  /**
   * with `unsupported`: the containers below which the placer cannot follow Yarn's hoisting history (see placer.ts
   * `historyRegions`); `--delta` keeps the name's folders there while nothing in those subtrees changes
   */
  hist?: Array<string>;
  /**
   * uses of nodes Yarn merged away after they hoisted this name (placer.ts `GhostUse`): the bake self-check
   * reproduces the name with them, and `--delta` places it with them while what they stand for still holds
   */
  gh?: Array<GhostUse>;
  /** set when the name is also a workspace */
  workspace?: string;
};

export type StateWorkspaceRecord = {
  name: string;
  path: string;
  ident: string;
  containers: Record<string, StateContainer>;
};

export const fnv1a = (s: string) => {
  let h = 0x811c9dc5;
  const b = Buffer.from(s, `utf8`);
  for (let i = 0; i < b.length; i++) {
    h ^= b[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

const nameOfIdent = (ident: string) => ident.slice(0, ident.indexOf(`@`, 1));

/** string table of interned name records (not JSON: magic, u32 count, u32 end offset per string, UTF-8 bytes) */
export const STRINGS_KEY = `\u0000strings`;
/** use shapes of interned name records: per shape, [key, 1 when its value is a string id, 0 a value id] in key order */
const SHAPES_KEY = `\u0000useshapes`;
/** the other values of uses (numbers, peer name lists, peer decisions), each once */
const VALUES_KEY = `\u0000usevalues`;
/** containers of interned name records: per container id, [path string id, parent container id or -1, locs string ids, workspace] */
const CONTAINERS_KEY = `\u0000containers`;
const STRINGS_MAGIC = `NMDSTR1\n`;
/** first bytes of an interned name record (JSON never starts with a NUL) */
const NAME_MAGIC = `\u0000NR4`;
const LOCKFILE_HASH = fnv1a(LOCKFILE_KEY);
const STRINGS_HASH = fnv1a(STRINGS_KEY);
const MANIFESTS_HASH = fnv1a(MANIFESTS_KEY);

/**
 * From format 4 a name record is binary: NAME_MAGIC, u32 length J and u32 flags (bit 0: deflate-raw) of the
 * JSON part, the JSON part (the plain record with `uses` and `containers` set to 0, so its keys keep their
 * order), padding to 4 bytes, then i32s: the container count and container ids (in the order the plain
 * record listed them), the use count and per use its shape id and one id per key (a string id when the
 * shape says so, else a value id). The reader puts the decoded values back under the same keys, so `get`
 * returns what the plain record parsed to (values that are arrays or objects are shared between uses: the
 * CI path never changes them). The records the CI path reads were ~150 MB of JSON on a big change (react's
 * alone 5 MB: each use spells its folder, user and ident out, and each record repeats its containers'
 * chains); parsing and inflating them was most of the seeds stage. A name record under 4 KB is deflated
 * as a whole (its slot flag); a bigger one deflates only its JSON part, and its ids are read in place.
 */

type InternedShape = Array<[key: string, isString: 0 | 1]>;
type ContainerRow = [path: number, parent: number, locs: Array<number>, workspace: 0 | 1];

class InternedWriter {
  private ids = new Map<string, number>();
  private list: Array<string> = [];
  private shapeIds = new Map<string, number>();
  shapes: Array<InternedShape> = [];
  private valueIds = new Map<string, number>();
  values: Array<unknown> = [];

  get size() {
    return this.list.length;
  }

  sid(s: string) {
    let k = this.ids.get(s);
    if (k === undefined) {
      k = this.list.length;
      this.ids.set(s, k);
      this.list.push(s);
    }
    return k;
  }

  private vid(v: unknown) {
    const json = JSON.stringify(v);
    let k = this.valueIds.get(json);
    if (k === undefined) {
      k = this.values.length;
      this.valueIds.set(json, k);
      this.values.push(JSON.parse(json));
    }
    return k;
  }

  /** one use as [shape, ...ids]: its keys in order, leaving out the values JSON.stringify leaves out */
  row(u: Record<string, unknown>): Array<number> {
    const shape: InternedShape = [];
    const row: Array<number> = [0];
    for (const k of Object.keys(u)) {
      const v = u[k];
      if (v === undefined || typeof v === `function` || typeof v === `symbol`)
        continue;
      if (typeof v === `string`) {
        shape.push([k, 1]);
        row.push(this.sid(v));
      } else {
        shape.push([k, 0]);
        row.push(this.vid(v));
      }
    }
    const tag = JSON.stringify(shape);
    let sh = this.shapeIds.get(tag);
    if (sh === undefined) {
      sh = this.shapes.length;
      this.shapeIds.set(tag, sh);
      this.shapes.push(shape);
    }
    row[0] = sh;
    return row;
  }

  /**
   * a name record: the JSON part, then the container ids and the use rows; `whole` says the record is small
   * enough to be deflated as a whole (else its JSON part is deflated when over 512 bytes and the ids stay
   * as they are, read in place)
   */
  record(json: unknown, containers: Array<number>, rows: Array<Array<number>>): {body: Buffer, whole: boolean} {
    let text = Buffer.from(JSON.stringify(json), `utf8`);
    let ints = 2 + containers.length;
    for (const row of rows)
      ints += row.length;
    const whole = 12 + text.length + 4 * ints < 4096;
    let flags = 0;
    if (!whole && text.length > 512) {
      text = zlib.deflateRawSync(text, {level: 6});
      flags = 1;
    }
    const head = 12 + text.length;
    const pad = (4 - head % 4) % 4;
    const out = Buffer.alloc(head + pad + 4 * ints);
    out.write(NAME_MAGIC, 0, `latin1`);
    out.writeUInt32LE(text.length, 4);
    out.writeUInt32LE(flags, 8);
    text.copy(out, 12);
    let at = head + pad;
    const put = (n: number) => {
      out.writeInt32LE(n, at);
      at += 4;
    };
    put(containers.length);
    for (const c of containers)
      put(c);
    put(rows.length);
    for (const row of rows)
      for (const n of row)
        put(n);
    return {body: out, whole};
  }

  table(): Buffer {
    const bodies = this.list.map(s => Buffer.from(s, `utf8`));
    const head = Buffer.alloc(12 + 4 * bodies.length);
    head.write(STRINGS_MAGIC, 0, `latin1`);
    head.writeUInt32LE(bodies.length, 8);
    let end = 0;
    bodies.forEach((b, k) => {
      end += b.length;
      head.writeUInt32LE(end, 12 + 4 * k);
    });
    return Buffer.concat([head, ...bodies]);
  }
}

export type ScriptedWorkspace = {
  name: string;
  /** workspace folder relative to the project root */
  cwd: string;
  /** physical locator of the workspace (no `$wsroot$`) */
  ident: string;
  /** lifecycle scripts it has, in the order Yarn runs them */
  scripts: Array<string>;
  /** physical locators of every package its dependency tree reaches (Yarn's build hash covers them) */
  reach: Array<string>;
};

/** A `built: true` package at the bake, with what Yarn's build hash for it covers */
export type BakedBuild = {
  /** physical locator */
  ident: string;
  /** Yarn's locator (virtual for a package with peers) */
  locator: string;
  /** physical locators of every package its dependency tree reaches */
  reach: Array<string>;
  /** the virtual instances in that tree (its own included) */
  virtuals: Array<BakedVirtual>;
};

/**
 * A virtual instance: Yarn names it after the first parent its peer pass meets it under (Project.ts
 * virtualizePackage with the parent's locatorHash; the dedupe keeps the first instance of a package and peer
 * provisions), so it can get another locator, and a built package above it a new build hash, with nothing physical
 * changing. That needs its naming parent to stop using it, or another user of the same instance to appear
 */
export type BakedVirtual = {
  name: string;
  /** physical locator, as uses name it (hoister ident) */
  i: string;
  /** the uses' peer decisions for this instance (JSON of `pr`), null when the bake found no use from its parent */
  pr: string | null;
  /** the naming parent's user ident (null when Yarn dropped that parent in its dedupe) */
  parent: string | null;
};

export async function writeStateFile(path: PortablePath, project: Project, graph: DeltaGraph, unsupported: Map<string, {why: string, subcase: string}> | Set<string>, scripted: Array<ScriptedWorkspace> = [], builds: Array<BakedBuild> = [], prePeer: unknown = null, hist: Map<string, Array<string>> = new Map(), ghosted: Map<string, Array<GhostUse>> = new Map(), focus: StateFocus | null = null, manifests: Array<Buffer> = []): Promise<number> {
  const chainContainers = (c: string, into: Record<string, StateContainer>) => {
    let cur: string | null = c;
    while (cur !== null && !(cur in into)) {
      const info = graph.containers.get(cur)!;
      into[cur] = [info.parent, info.locs, info.workspace ? 1 : 0];
      cur = info.parent;
    }
  };

  const depsOf = new Map<string, Set<string>>();
  for (const rec of graph.names.values()) {
    for (const use of rec.uses) {
      let s = depsOf.get(use.u);
      if (!s) {
        s = new Set();
        depsOf.set(use.u, s);
      }
      s.add(rec.name);
    }
  }

  const workspaceNames = new Map<string, string>();
  for (const ws of project.workspaces)
    if (ws.manifest.name)
      workspaceNames.set(structUtils.stringifyIdent(ws.manifest.name), ws.relativeCwd === `.` ? `` : ws.relativeCwd);

  const records = new Map<string, Buffer>();
  const put = (key: string, value: unknown) => {
    records.set(key, Buffer.from(JSON.stringify(value), `utf8`));
  };
  // records stored as they are (not deflated as a whole): the string table, read in place, and the bigger
  // name records (their JSON part is deflated; inflating whole records was a third of the seeds stage)
  const stored = new Set<string>();

  // Name records hold their uses as ids into one string table and one value table and their containers as
  // ids into one container table (see NAME_MAGIC): the CI path decodes a few MB instead of ~150 MB of JSON
  const interned = new InternedWriter();
  const containerIds = new Map<string, number>();
  const containerRows: Array<[path: number, parent: number, locs: Array<number>, workspace: 0 | 1]> = [];
  const containerId = (c: string): number => {
    let k = containerIds.get(c);
    if (k === undefined) {
      const info = graph.containers.get(c);
      if (!info)
        throw new Error(`state file: no container ${c}`);
      const parent = info.parent === null ? -1 : containerId(info.parent);
      k = containerRows.length;
      containerIds.set(c, k);
      containerRows.push([interned.sid(c), parent, info.locs.map(l => interned.sid(l)), info.workspace ? 1 : 0]);
    }
    return k;
  };
  const chainIds = (c: string, into: Set<string>) => {
    let cur: string | null = c;
    while (cur !== null && !into.has(cur)) {
      into.add(cur);
      cur = graph.containers.get(cur)!.parent;
    }
  };

  for (const rec of graph.names.values()) {
    const chained = new Set<string>();
    for (const use of rec.uses)
      chainIds(use.c, chained);
    for (const f of rec.folders) {
      const host = f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
      chainIds(host, chained);
    }
    for (const g of ghosted.get(rec.name) ?? [])
      chainIds(g.r, chained);
    const containers = [...chained].map(containerId);
    const deps: Record<string, Array<string>> = {};
    for (const ident of new Set([...rec.folders.map(f => f.i), ...rec.uses.map(u => u.i)])) {
      const d = depsOf.get(ident);
      if (d)
        deps[ident] = [...d].sort();
    }
    // `dm` (what tree A hoisted out of each use's target) is not read by the CI path, and is a third of
    // the bytes of the records it reads
    const rows = rec.uses.map(u => {
      if (!(u as any).dm)
        return interned.row(u);
      const {dm, ...rest} = u as any;
      return interned.row(rest);
    });
    // same keys in the same order as the plain record: the reader puts the decoded values back in place
    const out = {...rec, uses: 0, containers: 0, deps} as unknown as StateNameRecord;
    const why = unsupported instanceof Map ? unsupported.get(rec.name) : (unsupported.has(rec.name) ? {why: `self-check failed`, subcase: `failed`} : undefined);
    if (why) {
      out.unsupported = why.why;
      out.unsupportedSubcase = why.subcase;
    }
    if (why && hist.has(rec.name))
      out.hist = hist.get(rec.name);
    const gh = ghosted.get(rec.name);
    if (gh)
      out.gh = gh;
    const wsPath = workspaceNames.get(rec.name);
    if (typeof wsPath !== `undefined`)
      out.workspace = wsPath;
    const {body, whole} = interned.record(out, containers, rows);
    records.set(rec.name, body);
    if (!whole)
      stored.add(rec.name);
  }

  put(CONTAINERS_KEY, containerRows);
  put(SHAPES_KEY, interned.shapes);
  put(VALUES_KEY, interned.values);
  records.set(STRINGS_KEY, interned.table());
  stored.add(STRINGS_KEY);

  for (const [c, info] of graph.containers) {
    if (!info.workspace)
      continue;
    const containers: Record<string, StateContainer> = {};
    chainContainers(c, containers);
    put(`\u0000ws:${c}`, {name: info.pkg, path: c, ident: info.ident, containers} satisfies StateWorkspaceRecord);
  }

  put(`\u0000scripts`, scripted);
  // format 9: Yarn's prepared graph before the peer pass (prepeer.ts), for the exact path
  if (prePeer !== null)
    put(`\u0000prepeer`, prePeer);
  put(`\u0000builds`, builds);

  // The root's first-round walk (walk.ts, from format 5), and the names whose root decision it can break: idents of a name
  // with the same hoist priority and number of users, which hoist.ts orders by that walk
  if (graph.walk)
    put(`\u0000walk`, graph.walk);
  if (graph.walk?.ok) {
    const ties: Array<[string, Array<Array<[string, number]>>]> = [];
    for (const rec of graph.names.values()) {
      const groups = new Map<string, Array<[string, number]>>();
      for (const [ident, p] of Object.entries(rec.pref)) {
        const k = `${p[1]}/${p[2] + p[3]}`;
        let g = groups.get(k);
        if (!g) {
          g = [];
          groups.set(k, g);
        }
        g.push([ident, p[0]]);
      }
      const tied = [...groups.values()].filter(g => g.length > 1);
      if (tied.length > 0)
        ties.push([rec.name, tied]);
    }
    put(`\u0000ties`, ties);
  }

  // `.bin` names two packages share in one node_modules (binOrder.ts): tree A's DFS order and Yarn's picks
  const layoutA = [...graph.layout];
  const binsByLocator = (locator: string, folders: Array<string>) => {
    const parsed = structUtils.parseLocator(locator);
    if (parsed.reference.startsWith(`link:`))
      return null;
    const pkg = project.storedPackages.get(parsed.locatorHash);
    if (!pkg || pkg.bin.size === 0)
      return null;
    // NodeModulesLinker createBinSymlinkMap: a bin counts when its target exists in the first location
    // (descending order); a tree that is not installed here (manifest-only bake) counts every bin
    const first = [...folders].sort((a, b) => a === b ? 0 : b > a ? 1 : -1)[0];
    const dir = ppath.join(project.cwd, first as PortablePath);
    const installed = xfs.existsSync(dir);
    const out = new Set<string>();
    for (const [name, value] of pkg.bin)
      if (value !== `` && (!installed || xfs.existsSync(ppath.join(dir, value))))
        out.add(name);
    return out;
  };
  const selfBinsOf = (container: string) => {
    const ws = project.tryWorkspaceByCwd(ppath.join(project.cwd, (container || `.`) as PortablePath));
    if (!ws || ws.manifest.bin.size === 0)
      return null;
    const out = new Set<string>();
    for (const [name, value] of ws.manifest.bin)
      if (value !== `` && xfs.existsSync(ppath.join(ws.cwd, value)))
        out.add(name);
    return out;
  };
  const binClashes = bakeBinClashes(layoutA, {binsOf: binsByLocator, selfBinsOf, identOf: hoisterIdentOf});
  put(`\u0000bins`, binClashes);
  // workspaces with bins: --delta checks whether B adds or removes one of their targets
  put(`\u0000wsbins`, project.workspaces.filter(ws => ws.manifest.name && ws.manifest.bin.size > 0).map(ws => ({
    path: ws.relativeCwd === `.` ? `` : ws.relativeCwd,
    name: structUtils.stringifyIdent(ws.manifest.name!),
    bins: Object.fromEntries(ws.manifest.bin),
  })));
  put(`\u0000binorder`, {layout: layoutA, rootOriginalsEnd: graph.rootOriginalsEnd ?? null, wsWindows: graph.wsWindows ? Object.fromEntries(graph.wsWindows) : null});

  // focus-recursive (whole-repo install) adds `name: workspace:^` after the root resolutions for
  // every singleton workspace: self-declared (`atlassian.singleton`) or published (not private, with a registry)
  // Configuration.normalizePackage applies every package extension (plugin-compat's built-in list, other plugins',
  // the .yarnrc.yml ones) to a package before it is linked; the lockfile keeps the package as published. The
  // delta reads new and changed packages from the lockfile, so it applies the same list (a bundle or plugin change
  // that alters it bumps deltaVersion; .yarnrc.yml packageExtensions are followed entry by entry). Registration
  // order, as Yarn walks them
  {
    const extensions: Array<[string, string, Array<Array<string | boolean | number | null>>]> = [];
    for (const perIdent of (await project.configuration.getPackageExtensions()).values()) {
      for (const [range, list] of perIdent) {
        if (list.length === 0)
          continue;
        const ops = list.map(e => e.type === PackageExtensionType.Dependency
          ? [`d`, structUtils.stringifyDescriptor(e.descriptor)]
          : e.type === PackageExtensionType.PeerDependency
            ? [`p`, structUtils.stringifyDescriptor(e.descriptor)]
            : [`m`, e.selector, e.key, e.value]);
        extensions.push([structUtils.stringifyIdent(list[0].parentDescriptor), range, ops]);
      }
    }
    put(`\u0000extensions`, extensions);
  }

  put(`\u0000singletons`, project.workspaces.filter(ws => ws.manifest.name && focusRecursiveUtils.isSingletonManifest(ws.manifest.raw)).map(ws => structUtils.stringifyIdent(ws.manifest.name!)).sort());

  const lockfile = await xfs.readFilePromise(ppath.join(project.cwd, `yarn.lock` as PortablePath));
  // A's lockfile itself (raw bytes, not JSON): the CI path diffs it against B's without reading it from git
  records.set(LOCKFILE_KEY, lockfile);
  const bakeCommit = bakeCommitOf(npath.fromPortablePath(project.cwd));
  const yarnStateSha1 = keptTree() ? yarnStateHash(npath.fromPortablePath(project.cwd)) : null;
  // A's manifests (manifestStore.ts), by blob id in the repository's object format
  const manifestsRec = bakeCommit !== null ? manifestsRecord(manifests, bakeCommit.length === 64 ? 32 : 20) : null;
  if (manifestsRec !== null) {
    records.set(MANIFESTS_KEY, manifestsRec);
    stored.add(MANIFESTS_KEY);
  }
  const rootManifest = await xfs.readFilePromise(ppath.join(project.cwd, `package.json` as PortablePath));
  // deltaVersion as `--delta` reads it: the key in the project's .yarnrc.yml, not the merged configuration (an
  // environment or home .yarnrc.yml value, or ${VAR} interpolation, would record a value B's file never holds)
  const rc = await xfs.readFilePromise(ppath.join(project.cwd, `.yarnrc.yml` as PortablePath), `utf8`).catch(() => null);
  const deltaVersion = deltaVersionOf(rc === null ? null : (parseSyml(rc) as any)?.deltaVersion);
  const header: StateHeader = {
    version: 1,
    format: focus ? STATE_FORMAT_FOCUSED : STATE_FORMAT,
    yarnVersion: YarnVersion,
    nodeVersion: process.versions.node,
    bakeCommit,
    deltaVersion,
    records: [...BAKE_RECORDS],
    ...(yarnStateSha1 !== null ? {yarnStateSha1} : {}),
    lockfileSha256: crypto.createHash(`sha256`).update(lockfile).digest(`hex`),
    rootManifestSha256: crypto.createHash(`sha256`).update(rootManifest).digest(`hex`),
    nmMode: String(project.configuration.get(`nmMode`)),
    layoutSettings: layoutSettingsOf(project.configuration),
    createdAt: new Date().toISOString(),
    ...(focus ? {focus} : {}),
    counts: {binClashes: binClashes.length, names: graph.names.size, containers: graph.containers.size, folders: graph.layout.size, records: records.size, unsupported: unsupported.size, strings: interned.size},
  };

  let slots = 1;
  while (slots < records.size * 2)
    slots <<= 1;
  const index = Buffer.alloc(slots * 16);
  const blobs: Array<Buffer> = [];
  let offset = 0;
  for (const [key, raw] of records) {
    let body = raw;
    let flags = 0;
    if (raw.length > 512 && !stored.has(key)) {
      body = zlib.deflateRawSync(raw, {level: 6});
      flags = 1;
    }
    const h = fnv1a(key);
    let slot = h & (slots - 1);
    while (index.readUInt32LE(slot * 16 + 8) !== 0)
      slot = (slot + 1) & (slots - 1);
    index.writeUInt32LE(h, slot * 16);
    index.writeUInt32LE(offset, slot * 16 + 4);
    index.writeUInt32LE(body.length, slot * 16 + 8);
    index.writeUInt32LE(flags, slot * 16 + 12);
    blobs.push(body);
    offset += body.length;
  }

  const headerBuf = Buffer.from(JSON.stringify(header), `utf8`);
  const pre = Buffer.alloc(8 + 4);
  pre.write(MAGIC, 0, `latin1`);
  pre.writeUInt32LE(headerBuf.length, 8);
  const slotsBuf = Buffer.alloc(4);
  slotsBuf.writeUInt32LE(slots, 0);
  const all = Buffer.concat([pre, headerBuf, slotsBuf, index, ...blobs]);
  await xfs.writeFilePromise(path, all);
  return all.length;
}

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The commit tree A is installed at: HEAD of the checkout, or NM_DELTA_BAKE_COMMIT (a project extracted outside its
 * clone, as the layout check bakes), as a full commit id. Null, with a warning, when git cannot tell it: `--delta`
 * then exits 3
 */
function bakeCommitOf(cwd: string): string | null {
  const given = process.env.NM_DELTA_BAKE_COMMIT;
  const env = {...process.env, GIT_OPTIONAL_LOCKS: `0`};
  const res = spawnSync(`git`, [`rev-parse`, `--verify`, `--quiet`, `${given ?? `HEAD`}^{commit}`], {cwd, env});
  const sha = res.status === 0 ? res.stdout.toString().trim() : ``;
  if (FULL_COMMIT.test(sha))
    return sha;
  if (given !== undefined && FULL_COMMIT.test(given))
    return given;
  process.stderr.write(`nm-delta bake: cannot tell the commit of tree A (${given !== undefined ? `NM_DELTA_BAKE_COMMIT=${given}` : `HEAD`} in ${cwd}); install --delta will not use this state file\n`);
  return null;
}

/** the JSON part of a binary name record and where its i32s start, or null when body is not one */
function nameRecordJson(body: Buffer): {text: Buffer, ints: number} | null {
  if (body.length < 12 || body[0] !== 0 || body.toString(`latin1`, 0, 4) !== NAME_MAGIC)
    return null;
  const length = body.readUInt32LE(4);
  const head = 12 + length;
  if (head > body.length)
    throw new StateFileError(`state file name record is truncated`, `state-name-record-head-truncated`);
  let text = body.subarray(12, head);
  if (body.readUInt32LE(8) & 1)
    text = zlib.inflateRawSync(text);
  return {text, ints: head + (4 - head % 4) % 4};
}

/** A missing, truncated or corrupt state file: `install --delta` falls back to a normal install */
export class StateFileError extends Error {
  constructor(message: string, readonly subcase: string | null = null) {
    super(message);
  }
}

/** Reader used on the CI path: pread only what is asked for */
export class StateReader {
  fd: number;
  header: StateHeader;
  slots: number;
  indexStart: number;
  recordsStart: number;
  bytesRead = 0;
  recordsRead = 0;
  private cache = new Map<string, any>();

  /** the whole file when the caller read it already (one sequential read, started early), else pread as needed */
  private whole: Buffer | null;

  constructor(path: string, whole?: Buffer) {
    this.whole = whole ?? null;
    this.fd = -1;
    if (this.whole === null) {
      try {
        this.fd = fs.openSync(path, `r`);
      } catch (error) {
        throw new StateFileError(`cannot open the state file ${path} (${error.code ?? error.message})`, `state-open-failed`);
      }
    }
    const head = this.read(0, 12);
    if (head.toString(`latin1`, 0, 8) !== MAGIC)
      throw new StateFileError(`Not an install --delta state file: ${path}`, `state-bad-magic`);
    const headerLen = head.readUInt32LE(8);
    try {
      this.header = JSON.parse(this.read(12, headerLen).toString(`utf8`));
    } catch (error) {
      throw error instanceof StateFileError ? error : new StateFileError(`state file header unreadable: ${error.message}`, `state-header-unreadable`);
    }
    this.slots = this.read(12 + headerLen, 4).readUInt32LE(0);
    this.indexStart = 12 + headerLen + 4;
    this.recordsStart = this.indexStart + this.slots * 16;
  }

  private read(position: number, length: number) {
    if (this.whole) {
      if (position + length > this.whole.length)
        throw new StateFileError(`Unexpected end of state file`, `state-eof-buffer`);
      this.bytesRead += length;
      return this.whole.subarray(position, position + length);
    }
    const buf = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = fs.readSync(this.fd, buf, done, length - done, position + done);
      if (n === 0)
        throw new StateFileError(`Unexpected end of state file`, `state-eof-file`);
      done += n;
    }
    this.bytesRead += length;
    return buf;
  }

  get<T = any>(key: string): T | null {
    if (this.cache.has(key))
      return this.cache.get(key);
    const h = fnv1a(key);
    let slot = h & (this.slots - 1);
    // read slots in small batches to keep probes to one pread most of the time
    for (;;) {
      const batch = Math.min(8, this.slots - slot);
      const buf = this.read(this.indexStart + slot * 16, batch * 16);
      for (let k = 0; k < batch; k++) {
        const sh = buf.readUInt32LE(k * 16);
        const off = buf.readUInt32LE(k * 16 + 4);
        const len = buf.readUInt32LE(k * 16 + 8);
        const flags = buf.readUInt32LE(k * 16 + 12);
        if (len === 0) {
          this.cache.set(key, null);
          return null;
        }
        if (sh === h) {
          let value: any;
          let body: Buffer;
          let named: number = -1;
          try {
            body = this.read(this.recordsStart + off, len);
            if (flags & 1)
              body = zlib.inflateRawSync(body);
            const json = nameRecordJson(body);
            if (json !== null) {
              value = JSON.parse(json.text.toString(`utf8`));
              named = json.ints;
            } else {
              try {
                value = JSON.parse(body.toString(`utf8`));
              } catch (error) {
                // the raw lockfile record, the string table and the manifests, when their keys hash alike, are not
                // JSON
                if (h === LOCKFILE_HASH || h === STRINGS_HASH || h === MANIFESTS_HASH)
                  continue;
                throw error;
              }
            }
          } catch (error) {
            throw error instanceof StateFileError ? error : new StateFileError(`state file record unreadable: ${error.message}`, `state-record-unreadable`);
          }
          const valueKey = typeof value?.name === `string` && !key.startsWith(`\u0000`) ? value.name : key.startsWith(`\u0000ws:`) ? `\u0000ws:${value.path}` : key;
          if (valueKey === key) {
            this.recordsRead++;
            if (named >= 0) {
              try {
                this.decodeInterned(value, body!, named);
              } catch (error) {
                throw error instanceof StateFileError ? error : new StateFileError(`state file record unreadable: ${error.message}`, `state-record-decode-failed`);
              }
            }
            this.cache.set(key, value);
            return value;
          }
        }
      }
      slot = (slot + batch) & (this.slots - 1);
    }
  }

  private tables: {
    strings: Buffer;
    count: number;
    cache: Array<string | undefined>;
    shapes: Array<InternedShape>;
    values: Array<unknown>;
    containers: Array<ContainerRow>;
    infos: Array<StateContainer | undefined>;
    /** per shape: builds one use from its ids at `at` in a record body */
    makers: Array<(body: Buffer, at: number) => any>;
  } | null = null;

  private value(x: number) {
    const values = this.tables!.values;
    if (!(x >= 0 && x < values.length))
      throw new StateFileError(`state file use names value ${x} of ${values.length}`, `state-value-out-of-range`);
    return values[x];
  }

  /**
   * One object literal per shape (the uses of a big record come out with one hidden class, several times
   * faster than keyed stores); keys that are not plain identifiers take the generic path
   */
  private useMaker(shape: InternedShape): (body: Buffer, at: number) => any {
    const str = (x: number) => this.str(x);
    const value = (x: number) => this.value(x);
    if (!Array.isArray(shape) || !shape.every(e => Array.isArray(e) && typeof e[0] === `string` && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(e[0]) && e[0] !== `__proto__`)) {
      return (body, at) => {
        const use: any = {};
        for (let k = 0; k < shape.length; k++) {
          const x = body.readInt32LE(at + 4 * k);
          use[shape[k][0]] = shape[k][1] ? str(x) : value(x);
        }
        return use;
      };
    }
    const fields = shape.map(([key, isString], k) => `${key}: ${isString ? `s` : `v`}(b.readInt32LE(at + ${4 * k}))`);
    // eslint-disable-next-line no-new-func
    return new Function(`s`, `v`, `return (b, at) => ({${fields.join(`, `)}});`)(str, value);
  }

  private internedTables() {
    if (this.tables !== null)
      return this.tables;
    let strings: Buffer | null = null;
    const h = STRINGS_HASH;
    let slot = h & (this.slots - 1);
    for (let done = false; !done;) {
      const buf = this.read(this.indexStart + slot * 16, 16);
      const len = buf.readUInt32LE(8);
      if (len === 0)
        break;
      if (buf.readUInt32LE(0) === h && !(buf.readUInt32LE(12) & 1)) {
        const body = this.read(this.recordsStart + buf.readUInt32LE(4), len);
        if (len >= 12 && body.toString(`latin1`, 0, 8) === STRINGS_MAGIC) {
          strings = body;
          done = true;
        }
      }
      slot = (slot + 1) & (this.slots - 1);
    }
    const shapes = this.get<Array<InternedShape>>(SHAPES_KEY);
    const values = this.get<Array<unknown>>(VALUES_KEY);
    const containers = this.get<Array<ContainerRow>>(CONTAINERS_KEY);
    if (strings === null || shapes === null || values === null || containers === null)
      throw new StateFileError(`state file has interned records but no string, shape, value or container table`, `state-tables-missing`);
    const count = strings.readUInt32LE(8);
    if (strings.length < 12 + 4 * count)
      throw new StateFileError(`state file string table is truncated`, `state-string-table-count-truncated`);
    this.tables = {strings, count, cache: new Array(count), shapes, values, containers, infos: new Array(containers.length), makers: []};
    this.tables.makers = shapes.map(shape => this.useMaker(shape));
    return this.tables;
  }

  private str(k: number): string {
    const t = this.tables!;
    let s = t.cache[k];
    if (s === undefined) {
      if (!(k >= 0 && k < t.count))
        throw new StateFileError(`state file record names string ${k} of ${t.count}`, `state-string-out-of-range`);
      const base = 12 + 4 * t.count;
      const start = k === 0 ? 0 : t.strings.readUInt32LE(12 + 4 * (k - 1));
      const end = t.strings.readUInt32LE(12 + 4 * k);
      if (base + end > t.strings.length || start > end)
        throw new StateFileError(`state file string table is truncated`, `state-string-table-offset-truncated`);
      s = t.strings.toString(`utf8`, base + start, base + end);
      t.cache[k] = s;
    }
    return s;
  }

  /** a container's [parent, locs, workspace], as the plain records held it (one array per container, shared) */
  private containerInfo(id: number): StateContainer {
    const t = this.tables!;
    let info = t.infos[id];
    if (info === undefined) {
      const row = t.containers[id];
      if (!row)
        throw new StateFileError(`state file record names container ${id} of ${t.containers.length}`, `state-container-out-of-range`);
      const parent = row[1] === -1 ? null : this.str(t.containers[row[1]]?.[0] ?? -1);
      info = [parent, row[2].map(l => this.str(l)), row[3]];
      t.infos[id] = info;
    }
    return info;
  }

  /** puts a name record's uses and containers (the i32s from `at` in body) back as the plain record held them */
  private decodeInterned(value: any, body: Buffer, at: number) {
    const t = this.internedTables();
    const end = body.length;
    const int = () => {
      if (at + 4 > end)
        throw new StateFileError(`state file name record ${value?.name} is truncated`, `state-name-record-ints-truncated`);
      const n = body.readInt32LE(at);
      at += 4;
      return n;
    };
    const ids: Array<number> = new Array(Math.max(0, int()));
    for (let k = 0; k < ids.length; k++) {
      ids[k] = int();
      if (!t.containers[ids[k]])
        throw new StateFileError(`state file record names container ${ids[k]} of ${t.containers.length}`, `state-record-container-out-of-range`);
    }
    const uses = new Array(Math.max(0, int()));
    for (let n = 0; n < uses.length; n++) {
      const sh = int();
      const shape = t.shapes[sh];
      if (!shape)
        throw new StateFileError(`state file use of ${value?.name} names a shape out of ${t.shapes.length}`, `state-shape-out-of-range`);
      if (at + 4 * shape.length > end)
        throw new StateFileError(`state file name record ${value?.name} is truncated`, `state-name-record-use-truncated`);
      uses[n] = t.makers[sh](body, at);
      at += 4 * shape.length;
    }
    if (at !== end)
      throw new StateFileError(`state file name record ${value?.name} has ${end - at} bytes over`, `state-name-record-overrun`);
    value.uses = uses;
    this.containerIds.set(value, ids);
    // the object (thousands of keys for a name like react) is built only when read: the CI path merges the
    // ids instead (mergeContainers)
    Object.defineProperty(value, `containers`, {
      configurable: true,
      enumerable: true,
      get: () => {
        const containers: Record<string, StateContainer> = {};
        for (const id of ids)
          containers[this.str(t.containers[id][0])] = this.containerInfo(id);
        Object.defineProperty(value, `containers`, {value: containers, writable: true, enumerable: true, configurable: true});
        return containers;
      },
    });
  }

  private containerIds = new WeakMap<object, Array<number>>();

  private mergedInto = new WeakMap<Map<string, StateContainer>, Uint8Array>();

  /**
   * every container of a record (its `containers`) that `into` does not have yet goes into it; `into` must
   * only ever grow (a container merged once is skipped from then on)
   */
  mergeContainers(record: {containers: Record<string, StateContainer>}, into: Map<string, StateContainer>) {
    const ids = this.containerIds.get(record);
    if (ids === undefined) {
      for (const [c, info] of Object.entries(record.containers))
        if (!into.has(c))
          into.set(c, info);
      return;
    }
    const rows = this.tables!.containers;
    let merged = this.mergedInto.get(into);
    if (merged === undefined) {
      merged = new Uint8Array(rows.length);
      this.mergedInto.set(into, merged);
    }
    for (const id of ids) {
      if (merged[id])
        continue;
      merged[id] = 1;
      const c = this.str(rows[id][0]);
      if (!into.has(c))
        into.set(c, this.containerInfo(id));
    }
  }

  private containerIndex: Map<string, number> | null = null;

  /** tree A's [parent, locs, workspace] of a folder any record names as a container, null for none (indexed on first use) */
  containerAt(c: string): StateContainer | null {
    if (this.containerIndex === null) {
      const rows = this.internedTables().containers;
      this.containerIndex = new Map();
      for (let id = 0; id < rows.length; id++)
        this.containerIndex.set(this.str(rows[id][0]), id);
    }
    const id = this.containerIndex.get(c);
    return id === undefined ? null : this.containerInfo(id);
  }

  /** whether a record's key hashes like `key` (unchecked, and nothing is read or decoded but the index) */
  mayHave(key: string): boolean {
    const h = fnv1a(key);
    let slot = h & (this.slots - 1);
    for (;;) {
      const batch = Math.min(8, this.slots - slot);
      const buf = this.read(this.indexStart + slot * 16, batch * 16);
      for (let k = 0; k < batch; k++) {
        if (buf.readUInt32LE(k * 16 + 8) === 0)
          return false;
        if (buf.readUInt32LE(k * 16) === h) {
          return true;
        }
      }
      slot = (slot + batch) & (this.slots - 1);
    }
  }

  /** the bytes of the first record whose key hashes like `key` (unchecked: the caller verifies them), or null */
  getRaw(key: string): Buffer | null {
    const h = fnv1a(key);
    let slot = h & (this.slots - 1);
    for (;;) {
      const batch = Math.min(8, this.slots - slot);
      const buf = this.read(this.indexStart + slot * 16, batch * 16);
      for (let k = 0; k < batch; k++) {
        const len = buf.readUInt32LE(k * 16 + 8);
        if (len === 0)
          return null;
        if (buf.readUInt32LE(k * 16) === h) {
          const body = this.read(this.recordsStart + buf.readUInt32LE(k * 16 + 4), len);
          return buf.readUInt32LE(k * 16 + 12) & 1 ? zlib.inflateRawSync(body) : body;
        }
      }
      slot = (slot + batch) & (this.slots - 1);
    }
  }

  close() {
    if (this.fd >= 0)
      fs.closeSync(this.fd);
  }
}

export {nameOfIdent};
