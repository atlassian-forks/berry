// `yarn install --delta [rev]`: the CI path.
//
// No project load, no resolution, no whole-graph hoist. Reads the files git
// says changed between A (the tree's install: the commit in the state file's
// header; <rev>, when given, must be that commit) and HEAD (B), the state
// file records of the names that change reaches, and places only those names.
// Prints the source delta and the node_modules folder delta; writes nothing to
// node_modules.

import {spawn, spawnSync}                          from 'child_process';
import crypto                                      from 'crypto';
import fs                                          from 'fs';
import os                                          from 'os';
import path                                        from 'path';
import querystring                                 from 'querystring';
import {PassThrough}                               from 'stream';
import {npath}                                     from '@yarnpkg/fslib';
import {parseResolution, parseSyml}                from '@yarnpkg/parsers';
import {focusRecursiveUtils}                       from '@yarnpkg/plugin-workspace-tools';

import {applyDelta, ApplyGuard, BinChoice, FetchContext, makeFetchContext, unsupportedSourceOf, sourceKindOf} from './apply';
import {runExactPath, ExactGuard}                  from './exact';
import {BinOrderModel, BinClash}                   from './binOrder';
import {binClashRule}                              from './binRule';
import {updateWorkspaceEntries}                    from './yarnState';
import {placeName, PlacerUse, PlacerInput, PlacerResult, folderOf, hoisterIdentOf, aliasOfContainer, inSubtree, hostOfFolder, ghostPlacerUses} from './placer';

const sameHosts = (a: PlacerResult, b: PlacerResult) => {
  if (a.hosts.size !== b.hosts.size || a.selfHosts.size !== b.selfHosts.size)
    return false;
  for (const [c, i] of a.hosts)
    if (b.hosts.get(c) !== i)
      return false;
  for (const c of a.selfHosts)
    if (!b.selfHosts.has(c))
      return false;
  return true;
};
import {WalkRecord, WalkGraph, WalkKey, NestedWalk, Entry, keyOf, aliasOfKey, identOfKey, wsrootKey, walkFirst, walkNested, rootPeerCandidates, descriptorOrder, nameOrder, sortedWorkspaceOrder, projectOrder, workspaceCwds, discoveryOrder, innerWorkspaces, workspaceLikeKey} from './walk';
import {STATE_FORMAT, STATE_FORMAT_FOCUSED, StateFocus, focusProductsWanted, StateReader, StateFileError, LOCKFILE_KEY, StateNameRecord, StateWorkspaceRecord, StateContainer, nameOfIdent, ScriptedWorkspace, BakedBuild, BakedVirtual, layoutSettingsOf} from './state';
import {userPackageExtensions, CORE_CHANGE, DELTA_VERSION, deltaVersionOf, stable} from './tooling';
import {workspacePatterns, workspaceChildren, FocusUnsupported} from './focus';
import {ruleHit, rulesInit, rulesEnabled, newSink, setSink, mergeSink, rulesReport, stopRuleOf} from './rules';
import {resolutionCheck, treeABroken, describeViolation, RcConsumer, RcHint, RcInput} from './resolution';

const DEP_FIELDS = [`dependencies`, `devDependencies`, `optionalDependencies`] as const;

/** A workspace's dependencies as Yarn reads them: Manifest.load puts optionalDependencies over dependencies, and
 * WorkspaceResolver builds `new Map([...dependencies, ...devDependencies])`, so devDependencies win */
function workspaceDeps(m: any) {
  const out = new Map<string, string>();
  for (const field of [`dependencies`, `optionalDependencies`, `devDependencies`] as const)
    for (const [n, r] of Object.entries<string>(m?.[field] ?? {}))
      out.set(n, r);
  return out;
}
const MAX_ROUNDS = 50;

class Guard extends Error {}

type LockEntry = {
  keys: Array<string>;
  /** the hoister's ident (hoisterIdent of the lockfile resolution) */
  resolution: string;
  /** the lockfile resolution as written */
  rawResolution?: string;
  version?: string;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  peerMeta: Array<string>;
  checksum?: string;
  other: Array<string>;
};

type Use = {c: string, u: string, i: string, p: number, pu?: 1, soft?: 1, peer?: 1, pn?: Array<string>, self?: 1 | 2, pr?: Record<string, string>, r?: string, root?: 1, dm?: Array<[string, string]>, mmb?: Array<string>, ph?: string, alts?: Array<string>, rm?: {i: string, mmb: Array<string>}};

/** A use with every field present in one order (absent ones undefined): all uses share one hidden class, and
 * clearing a field (`= undefined`, never `delete`) keeps it, where mixed shapes and deletes made each
 * property read slow */
const mkUse = (x: Use): Use => ({c: x.c, u: x.u, i: x.i, p: x.p, pu: x.pu, soft: x.soft, peer: x.peer, pn: x.pn, self: x.self, pr: x.pr, r: x.r, root: x.root, dm: x.dm, mmb: x.mmb, ph: x.ph, alts: x.alts, rm: x.rm});

export type DeltaResult = {
  /** the revision given on the command line (null when none: A is the state file's bake commit) */
  rev: string | null;
  commits: {a: string, b: string};
  guard: string | null;
  /** set when the exact path (exact.ts) ran instead of a normal install: the guard that sent it there */
  exact?: string | null;
  /** the deltaVersion the bake recorded and the one B's .yarnrc.yml holds (tooling.ts) */
  deltaVersion: {a: string | null, b: string | null} | null;
  source: {
    changedFiles: Array<string>;
    manifests: Array<{workspace: string, name: string, field: string, from: string | null, to: string | null}>;
    lockfile: Array<{key: string, from: string | null, to: string | null}>;
  };
  folders: Array<{folder: string, from: string | null, to: string | null}>;
  /** built packages Yarn's build step runs (their folders at B, Yarn's location and the bins on PATH) */
  builds: Array<{ident: string, folders: Array<string>, packageLocation: string, binaries: Array<string>}>;
  applied: Record<string, number> | null;
  /** workspaces whose install scripts Yarn would run again (their dependency tree changed) */
  scripts: Array<{workspace: string, scripts: Array<string>, ran: boolean}>;
  timings: Record<string, number>;
  counts: Record<string, number>;
  /** the resolution check on the planned tree B (resolution.ts), when it ran */
  resolutionCheck?: {checked: number, skipped: number, broken: number, fresh: number, self: number, first: Array<string>, alsoAtA: Array<string>, ms: number, treeA?: {names: number, uses: number, broken: number, examples: Array<string>, ms: number}};
};

/** The environment for every git call: no optional locks, and none of the variables that change what a diff
 * prints or what a pathspec matches (an external diff tool or literal pathspecs would hide changes) */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {...process.env, GIT_OPTIONAL_LOCKS: `0`};
  for (const name of [`GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`])
    delete env[name];
  return env;
}

/** Diff options that make git print its own text diff whatever the repository's attributes or settings say */
const RAW_DIFF = [`--no-ext-diff`, `--no-textconv`, `--text`, `--no-color`];

function git(cwd: string, args: Array<string>, input?: string) {
  const res = spawnSync(`git`, args, {cwd, input, maxBuffer: 1 << 30, env: gitEnv()});
  if (res.status !== 0)
    throw new Error(`git ${args.join(` `)} failed: ${res.stderr.toString()}`);
  return res.stdout as Buffer;
}

/** `git` without blocking: the reads of A and B run side by side. A rejection nobody awaits (a guard
 * stopped the run first) is not reported */
function gitAsync(cwd: string, args: Array<string>, input?: string, okCodes: Array<number> = [0]): Promise<Buffer> {
  const p = new Promise<Buffer>((resolve, reject) => {
    const child = spawn(`git`, args, {cwd, env: gitEnv(), stdio: [input === undefined ? `ignore` : `pipe`, `pipe`, `pipe`]});
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    child.stdout!.on(`data`, (d: Buffer) => out.push(d));
    child.stderr!.on(`data`, (d: Buffer) => err.push(d));
    child.on(`error`, reject);
    child.on(`close`, code => {
      if (code !== null && okCodes.includes(code))
        resolve(Buffer.concat(out));
      else
        reject(new Error(`git ${args.join(` `)} failed: ${Buffer.concat(err).toString()}`));
    });
    if (input !== undefined)
      child.stdin!.end(input);
  });
  p.catch(() => {});
  return p;
}

/** `git cat-file --batch` over specs, split across a few processes; one Buffer (or null when missing) per spec */
async function catFiles(cwd: string, specs: Array<string>): Promise<Array<Buffer | null>> {
  if (specs.length === 0)
    return [];
  const parts = Math.min(4, Math.ceil(specs.length / 64));
  const size = Math.ceil(specs.length / parts);
  const chunks: Array<Array<string>> = [];
  for (let k = 0; k < specs.length; k += size)
    chunks.push(specs.slice(k, k + size));
  const outs = await Promise.all(chunks.map(c => gitAsync(cwd, [`cat-file`, `--batch`], `${c.join(`\n`)}\n`)));
  const res: Array<Buffer | null> = [];
  for (let k = 0; k < chunks.length; k++) {
    const out = outs[k];
    let pos = 0;
    for (let j = 0; j < chunks[k].length; j++) {
      const nl = out.indexOf(10, pos);
      const header = out.toString(`utf8`, pos, nl);
      pos = nl + 1;
      if (header.endsWith(` missing`)) {
        res.push(null);
        continue;
      }
      const size = Number(header.split(` `)[2]);
      res.push(out.subarray(pos, pos + size));
      pos += size + 1;
    }
  }
  return res;
}

/** The folders (relative, `` for the root) whose manifest the delta reads: every workspace the lockfile lists, and
 * every portal and folder `file:` package inside the project (their folders get workspace-like records). The
 * top-level folders are added by changedManifests */
function manifestFoldersOf(lock: Buffer, cwd: string, into: Set<string>) {
  const needle = Buffer.from(`\n  resolution: `);
  for (let at = lock.indexOf(needle); at >= 0; at = lock.indexOf(needle, at + 1)) {
    const from = at + needle.length;
    let end = lock.indexOf(10, from);
    if (end < 0)
      end = lock.length;
    const text = lock.toString(`utf8`, from, end);
    if (!text.includes(`@workspace:`) && !text.includes(`@portal:`) && !text.includes(`@file:`))
      continue;
    let raw: string;
    try {
      raw = unquote(text);
    } catch {
      continue;
    }
    const ws = raw.indexOf(`@workspace:`);
    if (ws > 0) {
      const p = raw.slice(ws + `@workspace:`.length);
      into.add(p === `.` ? `` : p);
      continue;
    }
    try {
      const rel = localPathOf(raw, cwd);
      if (rel !== null)
        into.add(rel.split(path.sep).join(`/`));
    } catch {}
  }
}

type TreeEntry = {mode: string, tree: boolean, oid: string};

/** The `package.json` of each of `folders` that differs between trees A and B, with its blob at A and at B (null:
 * absent), in git's path order: what `git diff --raw A B -- <folder>/package.json...` reports. Only the trees on the
 * way to one of the folders are read (a `**` pathspec makes git read every tree that changed), and only where A's
 * and B's differ, through a few `git cat-file --batch` */
async function changedManifests(cwd: string, a: string, b: string, wanted: Set<string>, counts: Record<string, number>): Promise<Array<{path: string, from: string | null, to: string | null}>> {
  const folders = new Set([``, ...wanted]);
  const descend = new Set<string>();
  for (const f of folders) {
    const parts = f === `` ? [] : f.split(`/`);
    for (let k = 0; k <= parts.length; k++)
      descend.add(parts.slice(0, k).join(`/`));
  }
  // several readers side by side: on a runner whose page cache cannot hold the pack, each read waits on the disk,
  // and one reader leaves the disk one read deep (NM_DELTA_TREE_READERS, for measurements)
  const readerCount = Math.max(1, Number(process.env.NM_DELTA_TREE_READERS ?? 4) || 4);
  let failed: Error | null = null;
  const readers: Array<{child: ReturnType<typeof spawn>, waiting: Array<{resolve: (body: Buffer | null) => void, reject: (error: Error) => void}>}> = [];
  const fail = (error: Error) => {
    if (failed !== null)
      return;
    failed = error;
    for (const r of readers)
      for (const w of r.waiting.splice(0))
        w.reject(error);
  };
  for (let k = 0; k < readerCount; k++) {
    const child = spawn(`git`, [`cat-file`, `--batch`], {cwd, env: gitEnv(), stdio: [`pipe`, `pipe`, `pipe`]});
    const reader = {child, waiting: [] as Array<{resolve: (body: Buffer | null) => void, reject: (error: Error) => void}>};
    readers.push(reader);
    const err: Array<Buffer> = [];
    child.stderr!.on(`data`, (d: Buffer) => err.push(d));
    child.on(`error`, fail);
    child.on(`close`, code => fail(new Error(`git cat-file --batch exited with ${code}: ${Buffer.concat(err).toString()}`)));
    child.stdin!.on(`error`, fail);
    let pending = Buffer.alloc(0);
    child.stdout!.on(`data`, (d: Buffer) => {
      pending = pending.length === 0 ? d : Buffer.concat([pending, d]);
      for (;;) {
        const nl = pending.indexOf(10);
        if (nl < 0)
          return;
        const header = pending.toString(`utf8`, 0, nl).split(` `);
        if (header[1] === `missing`) {
          pending = pending.subarray(nl + 1);
          reader.waiting.shift()?.resolve(null);
          continue;
        }
        const size = Number(header[2]);
        if (pending.length < nl + 1 + size + 1)
          return;
        const body = Buffer.from(pending.subarray(nl + 1, nl + 1 + size));
        pending = pending.subarray(nl + 2 + size);
        reader.waiting.shift()?.resolve(body);
      }
    });
  }
  const idLength = a.length === 64 ? 32 : 20;
  let reads = 0;
  const readTree = (spec: string) => new Promise<Map<string, TreeEntry>>((resolve, reject) => {
    if (failed !== null) {
      reject(failed);
      return;
    }
    // the reader with the fewest reads waiting
    let reader = readers[0];
    for (const r of readers)
      if (r.waiting.length < reader.waiting.length)
        reader = r;
    reads++;
    reader.waiting.push({
      resolve: body => {
        if (body === null) {
          reject(new Guard(`cannot read tree ${spec} (partial clone?)`));
          return;
        }
        // `<mode> <name>\0<id>` per entry (20 bytes, 32 in a SHA-256 repository)
        const entries = new Map<string, TreeEntry>();
        for (let p = 0; p < body.length;) {
          const sp = body.indexOf(32, p);
          const nul = body.indexOf(0, sp);
          const mode = body.toString(`latin1`, p, sp);
          entries.set(body.toString(`utf8`, sp + 1, nul), {mode, tree: mode === `40000`, oid: body.toString(`hex`, nul + 1, nul + 1 + idLength)});
          p = nul + 1 + idLength;
        }
        resolve(entries);
      },
      reject,
    });
    reader.child.stdin!.write(`${spec}\n`);
  });
  const out: Array<{path: string, from: string | null, to: string | null}> = [];
  const visit = async (dir: string, treeA: string | null, treeB: string | null): Promise<void> => {
    const empty = new Map<string, TreeEntry>();
    const [ea, eb] = await Promise.all([treeA !== null ? readTree(treeA) : empty, treeB !== null ? readTree(treeB) : empty]);
    // every top-level folder's manifest too, workspace or not (the `root:` rules read them as products)
    if (dir === ``) {
      for (const [name, e] of [...ea, ...eb]) {
        if (e.tree) {
          folders.add(name);
          descend.add(name);
        }
      }
    }
    if (folders.has(dir)) {
      // a manifest that is a folder on one side counts as absent there (git reports the files under it instead)
      const fa = ea.get(`package.json`);
      const fb = eb.get(`package.json`);
      const from = fa !== undefined && !fa.tree ? fa : null;
      const to = fb !== undefined && !fb.tree ? fb : null;
      // a mode change alone is a change to git too
      if (from?.oid !== to?.oid || from?.mode !== to?.mode)
        out.push({path: dir === `` ? `package.json` : `${dir}/package.json`, from: from?.oid ?? null, to: to?.oid ?? null});
    }
    const next: Array<Promise<void>> = [];
    for (const name of new Set([...ea.keys(), ...eb.keys()])) {
      const sub = dir === `` ? name : `${dir}/${name}`;
      if (!descend.has(sub))
        continue;
      const xa = ea.get(name);
      const xb = eb.get(name);
      const ta = xa?.tree ? xa.oid : null;
      const tb = xb?.tree ? xb.oid : null;
      if (ta !== tb)
        next.push(visit(sub, ta, tb));
    }
    await Promise.all(next);
  };
  try {
    await visit(``, `${a}^{tree}`, `${b}^{tree}`);
  } finally {
    for (const r of readers) {
      r.child.removeAllListeners(`close`);
      r.child.stdin!.end();
    }
  }
  counts.manifestTreeReads = reads;
  counts.manifestTreeReaders = readerCount;
  // git's order: paths compared byte by byte (a folder sorts as its name and `/`, as in the full path)
  out.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
  return out;
}

/** Lockfile lookups by key and by resolution line, from one scan of the file (instead of a scan per lookup) */
class LockIndex {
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

const unquote = (s: string) => {
  s = s.trim();
  if (s.startsWith(`"`))
    return JSON.parse(s);
  return s;
};

// folder locators to idents, the hoister's way (virtual and patch references alike)
const devirt = hoisterIdentOf;

/** Byte offsets of line starts, only as far as needed */
class Lines {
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
function parseEntry(buf: Buffer, start: number): {entry: LockEntry, end: number} {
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
function entryStartAt(buf: Buffer, off: number) {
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

// A bare path range is a `file:` one (FileResolver, TarballFileResolver)
const FILE_PATH = /^\.{0,2}\//;
// ranges Yarn's resolvers bind to the package that lists them (`::locator=<parent>`): LinkResolver,
// PortalResolver, FileResolver, TarballFileResolver, ExecResolver
const BOUND_PROTOCOL = /^(link|portal|file|exec):/;
const isRangeWritten = (range: string) => /^[a-z]+:/.test(range) || FILE_PATH.test(range);

/** The range as Yarn keys it in the lockfile when `parent` (a locator) lists it */
function bindRange(name: string, range: string, parent: string) {
  let r = range;
  if (FILE_PATH.test(r))
    r = `file:${r}`;
  if (!BOUND_PROTOCOL.test(r) || r.includes(`::locator=`))
    return r;
  const {structUtils} = require(`@yarnpkg/core`);
  return structUtils.bindDescriptor(structUtils.makeDescriptor(structUtils.parseIdent(name), r), {locator: parent}).range as string;
}

/** The folder (relative to the project) a `link:`, `portal:` or `file:` resolution points at, or null when
 * its parent is not a workspace or the folder is outside the project */
function localPathOf(resolution: string, cwd: string): string | null {
  const {structUtils} = require(`@yarnpkg/core`);
  const locator = structUtils.parseLocator(resolution);
  const protocol = /^[a-z]+:/.exec(locator.reference)?.[0];
  if (!protocol)
    return null;
  const {parentLocator, path: p} = structUtils.parseFileStyleRange(locator.reference, {protocol});
  let base: string;
  if (path.isAbsolute(p)) {
    base = `/`;
  } else {
    if (!parentLocator.reference.startsWith(`workspace:`))
      return null;
    base = path.join(cwd, parentLocator.reference.slice(`workspace:`.length));
  }
  const rel = path.relative(cwd, path.resolve(base, p));
  return rel.startsWith(`..`) || path.isAbsolute(rel) ? null : rel;
}

/** The folder (absolute) a `link:`, `portal:` or `file:` resolution points at, or null when its parent is not a
 * workspace (inside the project or not) */
function absPathOf(resolution: string, cwd: string): string | null {
  const {structUtils} = require(`@yarnpkg/core`);
  const locator = structUtils.parseLocator(resolution);
  const protocol = /^[a-z]+:/.exec(locator.reference)?.[0];
  if (!protocol)
    return null;
  const {parentLocator, path: p} = structUtils.parseFileStyleRange(locator.reference, {protocol});
  if (path.isAbsolute(p))
    return path.resolve(p);
  if (!parentLocator.reference.startsWith(`workspace:`))
    return null;
  return path.resolve(cwd, parentLocator.reference.slice(`workspace:`.length), p);
}

/** Peer names Yarn gives a package: declared peers plus peerDependenciesMeta-only ones */
// Yarn's normalizePackage (Configuration.ts): peer meta keys are peers, and every peer x that is not itself @types gets
// an optional @types/x peer unless the package already names it as a dependency, peer or peer meta. The lockfile
// stores packages before this, so the hoister's peer names are these
const typesNameOf = (n: string) => n.startsWith(`@`) ? n.slice(1).replace(`/`, `__`) : n;
const peersOf = (e: LockEntry) => {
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

/**
 * Yarn's `buildConcurrency` (default 4), the limit of its build step for packages and workspaces alike:
 * YARN_BUILD_CONCURRENCY, else the project's .yarnrc.yml, else the home one. Read without a configuration
 * load (a change to the project's .yarnrc.yml falls back to a normal install anyway)
 */
export function buildConcurrencyOf(cwd: string): number {
  const fromEnv = Number(process.env.YARN_BUILD_CONCURRENCY);
  if (Number.isInteger(fromEnv) && fromEnv > 0)
    return fromEnv;
  for (const dir of [cwd, require(`os`).homedir()]) {
    let rc: string;
    try {
      rc = fs.readFileSync(path.join(dir, `.yarnrc.yml`), `utf8`);
    } catch {
      continue;
    }
    const m = rc.match(/^buildConcurrency:\s*["']?(\d+)["']?\s*(?:#.*)?$/m);
    if (m && Number(m[1]) > 0)
      return Number(m[1]);
  }
  return 4;
}

/** A concurrency limiter like the p-limit of Yarn's build step */
function makeLimit(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit)
      await new Promise<void>(r => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

let scriptConfiguration: Promise<any> | null = null;

/**
 * The configuration the scripts run with: loaded once, from the starting folder as a normal install loads it, with
 * `env` as its configuration.env (the environment the install started with)
 */
async function scriptConfigurationFor(plugins: any, env: Record<string, string | undefined>) {
  if (!plugins)
    throw new Error(`install --delta needs Yarn's plugins to run install scripts`);
  const {Configuration} = require(`@yarnpkg/core`);
  scriptConfiguration ??= Configuration.find(npath.toPortablePath(process.cwd()), plugins, {strict: false});
  const base = await scriptConfiguration;
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {env});
}

/**
 * Runs one script of a package folder (a workspace or a package in node_modules) with the `yarn run` fast path
 * (afmScripts.loadPackage and executeFastPlan): Yarn's makeScriptEnv for the folder's package (INIT_CWD,
 * PROJECT_CWD, npm_*, the `node`, `yarn`, `run` and `node-gyp` wrappers and the package's binaries, afmScripts
 * yarnBinaries, on PATH), the plugins' setupScriptEnvironment and wrapScriptExecution hooks, and Yarn's shell from
 * the folder.
 *
 * A dependency's binaries (`dependency`): yarnBinaries reads a workspace's dependencies and devDependencies, while
 * Yarn gives a package in node_modules those of its dependencies, optional dependencies and peers
 * (getPackageAccessibleBinaries over the stored package), never its devDependencies. The package it gets is read
 * so (each still found where Node finds it from the folder, as the peer's provider is)
 */
async function runFolderScript({cwd, configuration, folder, scriptName, script, log, dependency = false}: {cwd: string, configuration: any, folder: string, scriptName: string, script: string, log: NodeJS.WritableStream, dependency?: boolean}): Promise<number> {
  const {afmScripts} = require(`@yarnpkg/core`);
  let pkg = afmScripts.loadPackage(folder, cwd);
  if (pkg === null)
    throw new Error(`couldn't read ${path.join(folder, `package.json`)}`);
  if (dependency) {
    const {raw} = pkg;
    pkg = {...pkg, raw: {...raw, dependencies: {...raw.peerDependencies, ...raw.optionalDependencies, ...raw.dependencies}, devDependencies: {}}};
  }
  // Configuration.getSubprocessStreams: the shell gets pass-through streams piped into the log, never the log's
  // own file stream (a stream without an fd yet is no valid stdio for spawn)
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.pipe(log, {end: false});
  stderr.pipe(log, {end: false});
  try {
    return await afmScripts.executeFastPlan({kind: `script`, pkg, scriptName, script}, {configuration, projectCwd: cwd, cwd: folder, args: [], stdin: null, stdout, stderr});
  } finally {
    await Promise.all([stdout, stderr].map(s => new Promise<void>(resolve => {
      s.once(`end`, () => resolve());
      s.end();
      s.resume();
    })));
  }
}

/** Yarn's build step for `built: true` packages (step 9b), with the `yarn run` fast path's runner (runFolderScript) */
export async function runPackageBuilds({cwd, jobs, buildLimit, yarnEnv, plugins, timings}: {cwd: string, jobs: Array<{ident: string, locs: Iterable<string>}>, buildLimit: <T>(fn: () => Promise<T>) => Promise<T>, yarnEnv: Record<string, string | undefined>, plugins: any, timings: Record<string, number>}) {
  const tb = Date.now();
  const configuration = await scriptConfigurationFor(plugins, {...yarnEnv});
  const running: Array<Promise<void>> = [];
  for (const {ident, locs} of jobs) {
    for (const loc of locs) {
      running.push(buildLimit(async () => {
        const dir = path.join(cwd, loc);
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, `package.json`), `utf8`));
        // Yarn's build directives (jsInstallUtils extractBuildRequest): the lifecycle scripts in order, then
        // `node-gyp rebuild` when the package has a binding.gyp and no `install` script
        const directives: Array<{script: string, name: string}> = [`preinstall`, `install`, `postinstall`]
          .filter(k => typeof manifest.scripts?.[k] === `string`)
          .map(k => ({script: manifest.scripts[k], name: k}));
        if (typeof manifest.scripts?.install !== `string` && fs.existsSync(path.join(dir, `binding.gyp`)))
          directives.push({script: `node-gyp rebuild`, name: ``});
        if (directives.length === 0)
          return;
        const logFile = path.join(fs.mkdtempSync(path.join(require(`os`).tmpdir(), `nm-delta-build-`)), `build.log`);
        const out = fs.createWriteStream(logFile);
        try {
          for (const directive of directives) {
            // shell code (executePackageShellcode) runs without a lifecycle event; makeScriptEnv's `node-gyp`
            // wrapper (`yarn run --top-level node-gyp`) is in the bin folder unless a dependency's replaces it
            const exitCode = await runFolderScript({cwd, configuration, folder: dir, scriptName: directive.name, script: directive.script, log: out, dependency: true});
            if (exitCode !== 0)
              throw new Error(`${ident} couldn't be built in ${loc} (${directive.name || directive.script}, exit code ${exitCode}, logs in ${logFile})`);
          }
        } finally {
          await new Promise<void>(r => out.end(r));
        }
      }));
    }
  }
  const results = await Promise.allSettled(running);
  const failed = results.find(r => r.status === `rejected`) as PromiseRejectedResult | undefined;
  if (failed)
    throw failed.reason;
  timings.packageBuildsMs = Date.now() - tb;
}

/** The workspace install scripts Yarn's build step would run (step 10), in dependency order under buildLimit */
export async function runWorkspaceScripts({cwd, scripts, scripted, buildLimit, yarnEnv, plugins, timings}: {cwd: string, scripts: DeltaResult[`scripts`], scripted: Array<ScriptedWorkspace>, buildLimit: <T>(fn: () => Promise<T>) => Promise<T>, yarnEnv: Record<string, string | undefined>, plugins: any, timings: Record<string, number>}) {
  const ts = Date.now();
  // the `yarn run` fast path's runner (runFolderScript): a configuration load, no project or install state.
  // AFM_YARN_SCRIPTS=1 stays in the scripts' environment, as the delta branch has always set it there
  const configuration = await scriptConfigurationFor(plugins, {...yarnEnv, AFM_YARN_SCRIPTS: `1`});
  timings.scriptsProjectMs = Date.now() - ts;
  // Yarn's build step: every workspace whose scripted dependencies are done starts at once, under
  // buildConcurrency (shared with the package builds above); a workspace's own scripts run in order
  const byIdent = new Map(scripted.map(w => [w.ident, w]));
  const pending = new Map(scripts.map(s => [scripted.find(w => (w.cwd || `.`) === s.workspace)!.ident, s]));
  const runOne = async (s: typeof scripts[number]) => {
    const wsCwd = path.join(cwd, s.workspace === `.` ? `` : s.workspace);
    const manifest = JSON.parse(fs.readFileSync(path.join(wsCwd, `package.json`), `utf8`));
    // kept after the run
    const logFile = path.join(fs.mkdtempSync(path.join(require(`os`).tmpdir(), `nm-delta-`)), `${s.workspace.replace(/\//g, `_`)}.log`);
    const out = fs.createWriteStream(logFile);
    const t0 = Date.now();
    try {
      for (const script of s.scripts) {
        const exitCode = await runFolderScript({cwd, configuration, folder: wsCwd, scriptName: script, script: manifest.scripts[script], log: out});
        if (exitCode !== 0) {
          throw new Error(`${s.workspace} ${script} failed (exit code ${exitCode}, logs in ${logFile})`);
        }
      }
    } finally {
      await new Promise<void>(r => out.end(r));
    }
    (s as any).ms = Date.now() - t0;
    s.ran = true;
  };
  while (pending.size > 0) {
    const ready = [...pending].filter(([ident]) => !byIdent.get(ident)!.reach.some(i => i !== ident && pending.has(i)));
    if (ready.length === 0)
      throw new Error(`workspace install scripts depend on each other in a cycle: ${[...pending.values()].map(s => s.workspace).join(`, `)}`);
    const results = await Promise.allSettled(ready.map(([, s]) => buildLimit(() => runOne(s))));
    for (const [ident] of ready)
      pending.delete(ident);
    const failed = results.find(r => r.status === `rejected`) as PromiseRejectedResult | undefined;
    if (failed)
      throw failed.reason;
  }
  timings.scriptsMs = Date.now() - ts;
}

/**
 * Guards the exact path stands in for: every one but a state file that is not tree A's (none, another bake, another
 * format) and the checks Yarn's own install cannot answer either (.env.yarn, a clone without the revisions). A dry
 * run only plans (and only when it runs on B's checkout: NM_DELTA_EXACT_DRY=1, no NM_DELTA_HEAD)
 */
const DIR_CLONE = `nmDirClone: `;

function exactPathFor(reason: string, apply: boolean) {
  if (process.env.NM_DELTA_EXACT === `0`)
    return false;
  if (!apply && (process.env.NM_DELTA_EXACT_DRY !== `1` || (process.env.NM_DELTA_HEAD ?? `HEAD`) !== `HEAD`))
    return false;
  // another deltaVersion than the bake's, or a .yarnrc.yml change the delta cannot follow (tooling.ts), runs a normal
  // install too, and so does macOS's nmDirClone (the exact path writes with the same writer)
  if (reason.startsWith(DELTA_VERSION) || reason.startsWith(CORE_CHANGE) || reason.startsWith(DIR_CLONE))
    return false;
  return !/^(the working tree's |state file has bake format|state file has no bake commit|state file was baked at|state file was baked for|state file lockfile does not match|state file root manifest does not match|cannot read |\.env\.yarn exists)/.test(reason);
}

export async function runInstallDelta({cwd, rev, stdout, jsonOut, statePath, apply = false, plugins, cli}: {cwd: string, rev?: string, stdout: NodeJS.WritableStream, jsonOut?: string, statePath?: string, apply?: boolean, plugins?: any, cli?: any}): Promise<DeltaResult> {
  const t = {start: Date.now()} as Record<string, number>;
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const lap = (name: string) => {
    const now = Date.now();
    timings[name] = now - (t.last ?? t.start);
    t.last = now;
  };

  const result: DeltaResult = {rev: rev ?? null, commits: {a: ``, b: ``}, guard: null, deltaVersion: null, source: {changedFiles: [], manifests: [], lockfile: []}, folders: [], builds: [], applied: null, scripts: [], timings, counts};
  // NM_DELTA_RULES_OUT=<file>: the hand-written rules taken (rules.ts); each name's last placement counts
  rulesInit();
  const placementHits = new Map<string, ReturnType<typeof newSink>>();
  let rulesStop: {id: string, reason: string, exactEligible: boolean} | null = null;

  // Yarn's configuration.env: the environment a normal install starts with, so without the delta's own inputs
  const yarnEnv: Record<string, string | undefined> = {...process.env};
  delete yarnEnv.NM_DELTA_JSON;
  delete yarnEnv.NM_DELTA_STATE;
  delete yarnEnv.NM_DELTA_FOCUS;

  try {
    // 1. Changed files (commit trees only)
    // NM_DELTA_HEAD: a dry run against another commit than the checkout (replays; everything is read from git)
    // macOS with nmDirClone (the default; not with hardlinks-global): Yarn copies package folders with clonefile, so
    // the copies share no inodes and each gets its own modes; the writer (fast and exact path) makes hardlinks. A dry
    // run writes nothing, so its plan stands
    if (apply && process.platform === `darwin`) {
      const {Configuration} = require(`@yarnpkg/core`);
      const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
      if (configuration.get(`nmDirClone`) && configuration.get(`nmMode`) !== `hardlinks-global`)
        throw new Guard(`${DIR_CLONE}Yarn clones package folders on macOS, and --delta writes hardlinks`);
    }
    const head = apply ? `HEAD` : (process.env.NM_DELTA_HEAD ?? `HEAD`);
    // A is the commit the state file was baked at (its header, format 12 on); only the header is read here
    const stateFile = statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`);
    const stateHeader = (() => {
      const r = new StateReader(stateFile);
      r.close();
      return r.header;
    })();
    // a bake of another format may lack what this build places with, or hold it differently: never guess
    const stateFormat = stateHeader.format ?? 1;
    // a focused bake (`nm-delta bake <product>`) has its own format and a `focus` header
    const focusA: StateFocus | null = stateHeader.focus ?? null;
    const formatWanted = focusA ? STATE_FORMAT_FOCUSED : STATE_FORMAT;
    if (stateFormat !== formatWanted)
      throw new Guard(`state file has bake format ${stateFormat} (baked by Yarn ${stateHeader.yarnVersion ?? `of an older build`}), this build reads format ${formatWanted}${focusA ? ` for a focused bake` : ``}: bake tree A again with this build`);
    // NM_DELTA_FOCUS: the install this run stands in for must be the one that made tree A
    {
      const wanted = focusProductsWanted();
      const baked = focusA?.products ?? [];
      if (wanted.join(`,`) !== baked.join(`,`))
        throw new Guard(`state file was baked for ${baked.length > 0 ? `an install focused on ${baked.join(`, `)}` : `a global install`}, and this install is ${wanted.length > 0 ? `focused on ${wanted.join(`, `)}` : `global`}`);
      counts.focused = focusA ? 1 : 0;
    }
    const bakeCommit = stateHeader.bakeCommit;
    if (typeof bakeCommit !== `string` || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(bakeCommit))
      throw new Guard(`state file has no bake commit in its header (${JSON.stringify(bakeCommit ?? null)}): bake tree A again with this build`);
    const env = gitEnv();
    const specs = [bakeCommit, head, ...(rev !== undefined ? [rev] : [])].map(x => `${x}^{commit}`);
    let parsed = spawnSync(`git`, [`rev-parse`, ...specs], {cwd, env});
    if (parsed.status !== 0 && spawnSync(`git`, [`cat-file`, `-e`, `${bakeCommit}^{commit}`], {cwd, env}).status !== 0) {
      // a shallow clone (CI) may not reach A: fetch that one commit (at depth 1 in a shallow clone); a dry run
      // fetches too (it adds A to the clone's objects and, when shallow, to .git/shallow)
      const tf = Date.now();
      const shallow = spawnSync(`git`, [`rev-parse`, `--is-shallow-repository`], {cwd, env}).stdout?.toString().trim() === `true`;
      const fetched = spawnSync(`git`, [`fetch`, `--quiet`, `--no-tags`, ...(shallow ? [`--depth=1`] : []), `origin`, bakeCommit], {cwd, env: {...env, GIT_TERMINAL_PROMPT: `0`}});
      timings.fetchAMs = Date.now() - tf;
      if (fetched.status !== 0) {
        const why = fetched.stderr?.toString().trim().split(`\n`).pop() || `git fetch exited with ${fetched.status ?? fetched.signal}`;
        throw new Guard(`cannot read ${bakeCommit} (A, the state file's bake commit) in this clone, and fetching it from origin failed (${why})`);
      }
      counts.fetchedA = 1;
      stdout.write(`fetched A ${bakeCommit.slice(0, 12)} from origin${shallow ? ` at depth 1` : ``} in ${timings.fetchAMs} ms\n`);
      parsed = spawnSync(`git`, [`rev-parse`, ...specs], {cwd, env});
    }
    if (parsed.status !== 0)
      throw new Guard(`cannot read ${[bakeCommit, head, rev].filter(x => x !== undefined).join(` or `)} in this clone (${/fatal: [^\n]*/.exec(parsed.stderr?.toString() ?? ``)?.[0] ?? `git rev-parse failed`})`);
    const [a, b, given] = parsed.stdout.toString().trim().split(`\n`);
    result.commits = {a, b};
    if (given !== undefined && given !== a)
      throw new Guard(`state file was baked at ${a}, not ${rev} (${given}): leave out the revision or give A`);
    // every read of A and B starts now and runs side by side; the lockfile ones whether or not it changed
    // (an unchanged lockfile diffs to nothing, and A's copy is then not used)
    // the state file, read whole while git works (one sequential read; a failure shows where it is opened)
    const stateBufP = fs.promises.readFile(stateFile).catch(() => null);
    // A's root manifest, against the hash the bake took of the disk's (a bake from an extracted project cannot check
    // its tree against A itself)
    const rootManifestAP = catFiles(cwd, [`${a}:package.json`]).then(([body]) => body);
    rootManifestAP.catch(() => {});
    // A's and B's .yarnrc.yml, read side by side with the rest: B's deltaVersion and both packageExtensions (a
    // .yarnrc.yml that does not parse falls back)
    const rcValuesP = catFiles(cwd, [`${a}:.yarnrc.yml`, `${b}:.yarnrc.yml`]).then(rcs => rcs.map((rc, k) => {
      try {
        return rc ? parseSyml(rc.toString(`utf8`)) : null;
      } catch (error) {
        throw new Guard(`${CORE_CHANGE}.yarnrc.yml (does not parse at ${(k === 0 ? a : b).slice(0, 12)}: ${error.message})`);
      }
    }));
    rcValuesP.catch(() => {});
    // Yarn's own inputs (W11, tooling.ts): the deltaVersion the bake recorded against B's .yarnrc.yml. A change to
    // Yarn, its plugins or its settings that changes what an install writes bumps it, so any other value runs a
    // normal install. Checked first (below, before the dirty check), and the manifest walk waits for it: after a
    // bump every run falls back here until the next bake. packageExtensions are followed entry by entry below
    const deltaVersionP = rcValuesP.then(([, rcB]) => {
      const deltaVersionA = deltaVersionOf(stateHeader.deltaVersion);
      const deltaVersionB = deltaVersionOf(rcB?.deltaVersion);
      result.deltaVersion = {a: deltaVersionA, b: deltaVersionB};
      if (deltaVersionA !== deltaVersionB)
        throw new Guard(`${DELTA_VERSION}the state file was baked with ${JSON.stringify(deltaVersionA)}, .yarnrc.yml at ${b.slice(0, 12)} has ${JSON.stringify(deltaVersionB)}`);
    });
    deltaVersionP.catch(() => {});
    // the lockfile; the manifests are walked for below (changedManifests)
    const namesP = gitAsync(cwd, [`diff`, `--no-renames`, `--raw`, `--no-abbrev`, `-z`, a, b, `--`, `yarn.lock`]);
    // the lockfiles: B's from the checkout and A's from the state file when they are those blobs (git's object id of
    // the bytes), else from git; then git's own diff of the two, which needs no object reads
    const blobId = (buf: Buffer) => crypto.createHash(`sha1`).update(`blob ${buf.length}\0`).update(buf).digest(`hex`);
    const blobIdsP = gitAsync(cwd, [`rev-parse`, `${a}:yarn.lock`, `${b}:yarn.lock`]).then(o => o.toString().trim().split(`\n`), () => null);
    // whether the checkout's yarn.lock is B's (null: git could not tell)
    let diskLockIsB: boolean | null = null;
    const diskBP = (async () => {
      try {
        const [disk, ids] = await Promise.all([fs.promises.readFile(path.join(cwd, `yarn.lock`)), blobIdsP]);
        if (ids) {
          diskLockIsB = blobId(disk) === ids[1];
          if (diskLockIsB)
            return disk;
        }
      } catch {
        diskLockIsB = false;
      }
      return null;
    })();
    // B is HEAD's commit: the files Yarn reads first must be the same in the checkout, or the plan would be HEAD's
    // tree while a normal install reads the disk (workspace manifests are not compared: listing them reads the
    // index, seconds on a CI runner)
    const dirtyP = head !== `HEAD` ? Promise.resolve(null) : (async () => {
      const tops = [`package.json`, `.yarnrc.yml`];
      const atB = new Map<string, string>();
      for (const rec of (await gitAsync(cwd, [`ls-tree`, `-z`, b, `--`, ...tops])).toString().split(`\0`)) {
        const tab = rec.indexOf(`\t`);
        if (tab > 0)
          atB.set(rec.slice(tab + 1), rec.slice(0, tab).split(` `)[2]);
      }
      for (const f of tops) {
        const disk = await fs.promises.readFile(path.join(cwd, f)).catch(() => null);
        if ((disk === null ? null : blobId(disk)) !== (atB.get(f) ?? null))
          return f;
      }
      await diskBP;
      return diskLockIsB === false ? `yarn.lock` : null;
    })();
    dirtyP.catch(() => {});
    const stateLockP = (async () => {
      const [buf, ids] = await Promise.all([stateBufP, blobIdsP]);
      if (!buf || !ids)
        return null;
      try {
        const raw = new StateReader(stateFile, buf).getRaw(LOCKFILE_KEY);
        if (raw && blobId(raw) === ids[0])
          return raw;
      } catch {}
      return null;
    })();
    const lockBP = diskBP.then(disk => disk ?? gitAsync(cwd, [`cat-file`, `blob`, `${b}:yarn.lock`]));
    lockBP.catch(() => {});
    const lockAP = stateLockP.then(raw => raw ?? gitAsync(cwd, [`cat-file`, `blob`, `${a}:yarn.lock`]));
    lockAP.catch(() => {});
    // the manifests that changed, of the folders whose manifest anything below reads: the workspaces (and local
    // packages) of A's and B's lockfiles, and the focused bake's. Another manifest is not read by Yarn
    const manifestChangesP = (async () => {
      await deltaVersionP;
      const ids = await blobIdsP;
      const [lockA, lockB] = await Promise.all([ids !== null && ids[0] === ids[1] ? null : lockAP, lockBP]);
      const tw = Date.now();
      const folders = new Set<string>();
      manifestFoldersOf(lockB, cwd, folders);
      if (lockA !== null)
        manifestFoldersOf(lockA, cwd, folders);
      for (const p of [...Object.keys(focusA?.classes ?? {}), ...Object.keys(focusA?.globs ?? {})])
        folders.add(p);
      counts.manifestFolders = folders.size;
      const changes = await changedManifests(cwd, a, b, folders, counts);
      timings.manifestWalkMs = Date.now() - tw;
      return changes;
    })();
    manifestChangesP.catch(() => {});
    const lockDiffP = (async () => {
      const [rawA, diskB] = await Promise.all([stateLockP, diskBP]);
      if (rawA !== null && diskB !== null) {
        counts.lockDiffNoIndex = 1;
        // same hunks as the tree diff: the same diff machinery and settings, on the same bytes
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `nm-delta-lock-`));
        try {
          const fileA = path.join(dir, `yarn.lock`);
          await fs.promises.writeFile(fileA, rawA);
          return await gitAsync(cwd, [`diff`, `--no-index`, ...RAW_DIFF, `-U0`, fileA, path.join(cwd, `yarn.lock`)], undefined, [0, 1]);
        } finally {
          await fs.promises.rm(dir, {recursive: true, force: true});
        }
      }
      return gitAsync(cwd, [`diff`, ...RAW_DIFF, `-U0`, a, b, `--`, `yarn.lock`]);
    })();
    lockDiffP.catch(() => {});
    // B's manifests above the workspaces (root, products), read by `root:` ranges and walk windows
    const topManifestsP = (async () => {
      const dirs = (await gitAsync(cwd, [`ls-tree`, `--name-only`, `-d`, `-z`, b])).toString().split(`\0`).filter(x => x);
      const specs = [`${b}:package.json`, ...dirs.map(d => `${b}:${d}/package.json`)];
      const bodies = await catFiles(cwd, specs);
      const m = new Map<string, Buffer | null>();
      m.set(``, bodies[0]);
      dirs.forEach((d, k) => m.set(d, bodies[k + 1]));
      return m;
    })();
    topManifestsP.catch(() => {});
    await deltaVersionP;
    // testing: send every run down the exact path (exact.ts); after the deltaVersion guard, which never takes it
    if (process.env.NM_DELTA_EXACT_FORCE === `1`)
      throw new Guard(`exact path forced (NM_DELTA_EXACT_FORCE)`);
    const dirty = await dirtyP;
    if (dirty !== null)
      throw new Guard(`the working tree's ${dirty} differs from HEAD's (B is HEAD's commit)`);
    // `:<mode> <mode> <blob at A> <blob at B> <status>\0<path>\0` per file: the blobs are read by id below (a
    // `<commit>:<path>` lookup walks the trees again for every file)
    const raw = (await namesP).toString().split(`\0`);
    const diffRecords: Array<{path: string, from: string | null, to: string | null}> = [];
    for (let k = 0; k + 1 < raw.length; k += 2) {
      const fields = raw[k].split(` `);
      const p = raw[k + 1];
      if (fields.length < 5 || !p)
        throw new Error(`git diff --raw: unexpected record ${JSON.stringify(raw[k])}`);
      const id = (x: string) => /^0+$/.test(x) ? null : x;
      diffRecords.push({path: p, from: id(fields[2]), to: id(fields[3])});
    }
    diffRecords.push(...await manifestChangesP);
    // one list in git's path order, as one diff of both would print it
    diffRecords.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
    const all: Array<string> = [];
    const blobsOf = new Map<string, [string | null, string | null]>();
    for (const r of diffRecords) {
      all.push(r.path);
      blobsOf.set(r.path, [r.from, r.to]);
    }
    // packageExtensions, which the lockfile does not record, are followed entry by entry below (deltaVersion was
    // checked above)
    const [rcA, rcB] = await rcValuesP;
    const packageExtensionsChanged = stable(rcA?.packageExtensions) !== stable(rcB?.packageExtensions);
    lap(`toolingMs`);
    // Yarn's injectEnvironmentFiles (default `.env.yarn?`) would go into every script's environment
    if (fs.existsSync(path.join(cwd, `.env.yarn`)) || fs.existsSync(path.join(process.cwd(), `.env.yarn`)))
      throw new Guard(`.env.yarn exists (Yarn reads it into script environments)`);
    const changed = all.filter(f => f === `yarn.lock` || f.endsWith(`package.json`));
    result.source.changedFiles = changed;
    counts.changedFiles = changed.length;
    lap(`changedFilesMs`);

    // 2. Source delta
    const manifestPaths = changed.filter(f => f.endsWith(`package.json`));
    const manifestBodiesP = (async () => {
      const ids = manifestPaths.flatMap(f => blobsOf.get(f)!);
      const wanted = ids.filter((x): x is string => x !== null);
      const bodies = await catFiles(cwd, wanted);
      // a blob git diff reported is in the trees: missing here (a partial clone) is not "the file is absent"
      const missing = bodies.indexOf(null);
      if (missing >= 0)
        throw new Guard(`cannot read blob ${wanted[missing]} that git diff reported (partial clone?)`);
      let k = 0;
      return ids.map(x => x === null ? null : bodies[k++]);
    })();
    manifestBodiesP.catch(() => {});
    const lockChanged = changed.includes(`yarn.lock`);
    const lockB = await lockBP;
    const lockA = lockChanged ? await lockAP : lockB;
    const indexB = new LockIndex(lockB);
    // A's keys, indexed on first use (a dependency of a package a changed extension picks that B no longer lists)
    const indexA = lockA === lockB ? indexB : new LockIndex(lockA);
    const changedEntriesA = new Map<string, LockEntry>();
    const changedEntriesB = new Map<string, LockEntry>();
    if (lockChanged) {
      const diff = (await lockDiffP).toString(`utf8`);
      // the lockfile's blob changed, so git must print at least one hunk: none means the diff text is not
      // git's own (an attribute, a driver or a setting git still applied) and nothing below can be trusted
      if (!/^@@ /m.test(diff))
        throw new Guard(`yarn.lock changed between A and B but git diff printed no hunks`);
      const linesA = new Lines(lockA);
      const linesB = new Lines(lockB);
      const startsA = new Set<number>();
      const startsB = new Set<number>();
      for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
        const [oa, ca, ob, cb] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        for (let l = oa; l < oa + ca; l++) {
          const s = entryStartAt(lockA, linesA.offsetOf(l));
          if (s >= 0)
            startsA.add(s);
        }
        for (let l = ob; l < ob + cb; l++) {
          const s = entryStartAt(lockB, linesB.offsetOf(l));
          if (s >= 0)
            startsB.add(s);
        }
        // a pure insertion or deletion also touches the entry it lands in
        if (ca === 0) {
          const s = entryStartAt(lockA, linesA.offsetOf(Math.max(1, oa)));
          if (s >= 0)
            startsA.add(s);
        }
        if (cb === 0) {
          const s = entryStartAt(lockB, linesB.offsetOf(Math.max(1, ob)));
          if (s >= 0)
            startsB.add(s);
        }
      }
      for (const s of startsA) {
        const {entry} = parseEntry(lockA, s);
        if (entry.resolution)
          changedEntriesA.set(entry.keys.join(`, `), entry);
      }
      for (const s of startsB) {
        const {entry} = parseEntry(lockB, s);
        if (entry.resolution)
          changedEntriesB.set(entry.keys.join(`, `), entry);
      }
    }
    // the manifests, read meanwhile
    const manifests = new Map<string, {a: any, b: any}>();
    {
      const bodies = await manifestBodiesP;
      const parse = (body: Buffer | null) => body === null ? null : JSON.parse(body.toString(`utf8`));
      manifestPaths.forEach((f, k) => {
        const ma = parse(bodies[2 * k]);
        manifests.set(f, {a: ma, b: parse(bodies[2 * k + 1])});
      });
    }

    // A focused tree A (NM_DELTA_FOCUS): Yarn reads each workspace's manifest as focus-recursive edits it in memory
    // (focusRecursiveUtils.FocusClass), so every rule below reads that same view: A's side with A's classes here, B's side
    // with B's classes once the workspace set at B is known (below). The manifests as written are kept for that
    const focusRaw = new Map<string, {a: any, b: any}>();
    // focused: the class of each workspace added at B
    const focusAddedClass = new Map<string, focusRecursiveUtils.FocusClass>();
    if (focusA) {
      for (const [f, entry] of manifests) {
        focusRaw.set(f, entry);
        const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
        const cls = focusA.classes[p];
        // not a workspace at A: an added one gets its class below. A workspace whose class changes at B (worked
        // out below, from B's manifests) gets its B view again there
        if (cls === undefined)
          continue;
        manifests.set(f, {a: focusRecursiveUtils.focusView(entry.a, cls), b: focusRecursiveUtils.focusView(entry.b, cls)});
      }
    }

    counts.lockEntriesA = changedEntriesA.size;
    counts.lockEntriesB = changedEntriesB.size;

    // `file:` and `portal:` packages are resolved again on every install (their resolvers do not persist): a `file:`
    // package's resolution carries a hash of its packed files (FileResolver, TarballFileResolver), a portal's
    // package its manifest's dependencies and bins (PortalResolver). An entry that did not change at B is resolved
    // again the same way with Yarn's resolvers, only where that can change anything: a `file:` package inside the
    // project when git sees its files change, one outside it always, a portal always (a manifest read). A new
    // `file:` hash writes the package again from its new archive; a portal's new bins link it again. Dependencies
    // that differ from the lockfile's would need a new resolution: those fall back
    const localRewrite = new Map<string, {raw: string, entry: LockEntry}>(); // ident -> its resolution as Yarn makes it at B
    const localRelink = new Map<string, LockEntry>(); // portal ident -> its entry (bins changed)
    let fetchContext: FetchContext | null = null;
    {
      const {structUtils, ThrowReport} = require(`@yarnpkg/core`);
      const changedRaw = new Set([...changedEntriesB.values()].map(e => e.rawResolution));
      const files: Array<{raw: string, entry: LockEntry, rel: string | null}> = [];
      const portals: Array<{raw: string, entry: LockEntry}> = [];
      for (const protocol of [`@file:`, `@portal:`]) {
        for (let at = lockB.indexOf(protocol); at >= 0; at = lockB.indexOf(protocol, at + 1)) {
          const lineStart = lockB.lastIndexOf(10, at) + 1;
          if (lockB.toString(`utf8`, lineStart, lineStart + 15) !== `  resolution: "`)
            continue;
          const raw = lockB.toString(`utf8`, lineStart + 15, lockB.indexOf(34, lineStart + 15));
          if (changedRaw.has(raw))
            continue;
          if (absPathOf(raw, cwd) === null)
            throw new Guard(`${raw}: a local package listed by a package that is not a workspace (not modelled)`);
          const start = entryStartAt(lockB, lineStart);
          if (start < 0)
            continue;
          const entry = parseEntry(lockB, start).entry;
          if (protocol === `@file:`)
            files.push({raw, entry, rel: localPathOf(raw, cwd)});
          else
            portals.push({raw, entry});
        }
      }
      const inside = files.filter(f => f.rel !== null).map(f => f.rel!);
      const touchedPaths = inside.length > 0
        ? git(cwd, [`diff`, `--no-renames`, `--name-only`, a, b, `--`, ...inside.map(x => `:(literal)${x}`)]).toString().split(`\n`).filter(x => x)
        : [];
      const touched = (rel: string) => touchedPaths.some(t => t === rel || t.startsWith(`${rel}/`));
      const candidates = files.filter(f => f.rel === null || touched(f.rel));
      counts.localPackages = files.length + portals.length;
      if (candidates.length > 0 || portals.length > 0) {
        const tl = Date.now();
        fetchContext = await makeFetchContext(cwd, plugins);
        const ctx = fetchContext;
        const report = new ThrowReport();
        const fetchOptions = {project: ctx.project, cache: ctx.cache, fetcher: ctx.fetcher, checksums: new Map(), report, cacheOptions: {}};
        const resolveOptions = {project: ctx.project, resolver: ctx.resolver, fetchOptions, report};
        const rangesOf = (m: Map<any, any>) => Object.fromEntries([...m.values()].map((d: any) => [structUtils.stringifyIdent(d), d.range]));
        const binOfEntry = (e: LockEntry) => Object.fromEntries(e.other.filter(o => o.startsWith(`bin:`)).map(o => {
          const kv = o.slice(4);
          const colon = kv.indexOf(`: `);
          return [unquote(kv.slice(0, colon)), unquote(kv.slice(colon + 2))];
        }));
        const sameDeps = (e: LockEntry, pkg: any) => {
          const same = (x: Record<string, string>, y: Record<string, string>) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());
          if (!same(e.dependencies, rangesOf(pkg.dependencies)) || !same(e.peerDependencies, rangesOf(pkg.peerDependencies)))
            throw new Guard(`${e.rawResolution}: its manifest's dependencies changed without a lockfile update (Yarn would resolve them again)`);
        };
        let resolved = 0;
        try {
          for (const f of candidates) {
            const descriptor = structUtils.parseDescriptor(f.entry.keys[0]);
            const [locator] = await ctx.resolver.getCandidates(descriptor, {}, resolveOptions);
            resolved++;
            const raw = structUtils.stringifyLocator(locator);
            if (raw === f.raw)
              continue;
            sameDeps(f.entry, await ctx.resolver.resolve(locator, resolveOptions));
            localRewrite.set(f.entry.resolution, {raw, entry: f.entry});
            ruleHit(`local-file-rehash`, f.entry.resolution);
          }
          for (const x of portals) {
            const pkg = await ctx.resolver.resolve(structUtils.parseLocator(x.raw), resolveOptions);
            resolved++;
            sameDeps(x.entry, pkg);
            const bin = Object.fromEntries([...pkg.bin.entries()]);
            if (JSON.stringify(Object.entries(bin).sort()) !== JSON.stringify(Object.entries(binOfEntry(x.entry)).sort())) {
              localRelink.set(x.entry.resolution, x.entry);
              ruleHit(`portal-bins-relink`, x.entry.resolution);
            }
          }
        } catch (error) {
          if (error instanceof Guard)
            throw error;
          throw new Guard(`could not resolve a local package again: ${error.message}`);
        }
        counts.localResolved = resolved;
        timings.localResolveMs = Date.now() - tl;
      }
    }
    lap(`sourceDeltaMs`);

    // 3. State file
    const state = new StateReader(stateFile, (await stateBufP) ?? undefined);
    // the format, bake commit and deltaVersion were checked from the header above; the file must not have changed since
    if (state.header.format !== stateFormat || state.header.bakeCommit !== a || deltaVersionOf(state.header.deltaVersion) !== deltaVersionOf(stateHeader.deltaVersion))
      throw new Guard(`state file was baked at ${state.header.bakeCommit}, not ${a} (it changed while install --delta read it)`);
    // Yarn's build hash starts from the Node version: another Node rebuilds every built package and workspace
    // Yarn's build hash starts from the Node version (Project.ts globalHash): under another Node than tree A's
    // install (the bake's), every built package and every workspace with install scripts builds again
    const nodeChanged = state.header.nodeVersion !== process.versions.node;
    if (nodeChanged) {
      counts.nodeChanged = 1;
      ruleHit(`node-version-changed`, `${state.header.nodeVersion} -> ${process.versions.node}`);
    }
    const lockAHash = crypto.createHash(`sha256`).update(lockA).digest(`hex`);
    if (state.header.lockfileSha256 !== lockAHash)
      throw new Guard(`state file lockfile does not match ${a}`);
    const rootManifestA = await rootManifestAP;
    if (rootManifestA === null || state.header.rootManifestSha256 !== crypto.createHash(`sha256`).update(rootManifestA).digest(`hex`))
      throw new Guard(`state file root manifest does not match ${a}`);
    lap(`stateOpenMs`);

    // Package extensions (Configuration.normalizePackage): the lockfile holds packages as published, Yarn links
    // them with the extensions' dependencies, peer dependencies and peer meta added where the package lacks them
    const extensionRecord = state.get<Array<[string, string, Array<Array<any>>]>>(`\u0000extensions`);
    if (extensionRecord === null)
      throw new Guard(`state file has no package extensions record: bake tree A again with this build`);
    const extensionsByName = new Map<string, Array<[string, Array<Array<any>>]>>();
    for (const [ident, range, ops] of extensionRecord) {
      const l = extensionsByName.get(ident) ?? [];
      l.push([range, ops]);
      extensionsByName.set(ident, l);
    }
    // A .yarnrc.yml packageExtensions change (W11): B's list is the bake's with A's .yarnrc.yml extensions taken
    // out and B's put in where Yarn registers them (after the plugins', grouped by package); every lockfile entry a
    // changed selector picks, at A and at B, is a changed entry, A's extended with A's list and B's with B's
    let extensionsByNameA = extensionsByName;
    const pickedByExtensions = new Set<string>();
    if (packageExtensionsChanged) {
      const listA = userPackageExtensions(rcA);
      const listB = userPackageExtensions(rcB);
      const key = (x: any) => JSON.stringify(x);
      const recordB = [...extensionRecord];
      for (const ua of listA) {
        let at = -1;
        for (let k = recordB.length - 1; k >= 0 && at < 0; k--)
          if (key(recordB[k]) === key(ua))
            at = k;
        if (at < 0)
          throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions changed, and the bake's extensions do not hold A's ${ua[0]}@${ua[1]})`);
        recordB.splice(at, 1);
      }
      for (const ub of listB) {
        let at = -1;
        for (let k = recordB.length - 1; k >= 0 && at < 0; k--)
          if (recordB[k][0] === ub[0])
            at = k;
        recordB.splice(at < 0 ? recordB.length : at + 1, 0, ub);
      }
      extensionsByNameA = new Map(extensionsByName);
      extensionsByName.clear();
      for (const [ident, range, ops] of recordB) {
        const l = extensionsByName.get(ident) ?? [];
        l.push([range, ops]);
        extensionsByName.set(ident, l);
      }
      const inA = new Set(listA.map(key));
      const inB = new Set(listB.map(key));
      const selectors = [...listA.filter(x => !inB.has(key(x))), ...listB.filter(x => !inA.has(key(x)))];
      const {semverUtils} = require(`@yarnpkg/core`);
      let picked = 0;
      for (const [buf, entries] of [[lockA, changedEntriesA], [lockB, changedEntriesB]] as const) {
        for (const [ident, range] of selectors) {
          const needle = `  resolution: "${ident}@`;
          for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) {
            if (buf[at - 1] !== 10)
              continue;
            const start = entryStartAt(buf, at);
            if (start < 0)
              continue;
            const {entry} = parseEntry(buf, start);
            const k = entry.keys.join(`, `);
            if (entry.version === undefined || entries.has(k) || !semverUtils.satisfiesWithPrereleases(entry.version, range))
              continue;
            entries.set(k, entry);
            pickedByExtensions.add(k);
            picked++;
          }
        }
      }
      counts.extensionSelectors = selectors.length;
      counts.extensionEntries = picked;
      ruleHit(`pkgext-change-followed`, selectors.map(x => x[0]).join(`,`) || `(no selector)`);
      counts.lockEntriesA = changedEntriesA.size;
      counts.lockEntriesB = changedEntriesB.size;
    }
    const makeExtend = (byName: typeof extensionsByName) => {
      const extended = new WeakSet<LockEntry>();
      return <T extends LockEntry | null | undefined>(e: T): T => {
      if (!e || extended.has(e))
        return e;
      extended.add(e);
      const name = nameOfIdent(e.rawResolution ?? e.resolution);
      const list = byName.get(name);
      if (!list || e.version === undefined)
        return e;
      const {semverUtils} = require(`@yarnpkg/core`);
      for (const [range, ops] of list) {
        if (!semverUtils.satisfiesWithPrereleases(e.version, range))
          continue;
        if (ops.length > 0)
          ruleHit(`pkgext-applied`, name);
        for (const op of ops) {
          if (op[0] === `m`) {
            if (!e.peerMeta.includes(op[1]))
              e.peerMeta.push(op[1]);
            continue;
          }
          const at = op[1].indexOf(`@`, 1);
          const dn = op[1].slice(0, at);
          const dr = op[1].slice(at + 1);
          if (op[0] === `d`) {
            // normalizeDependency: a semver range or a tag takes the default protocol
            if (!(dn in e.dependencies))
              e.dependencies[dn] = /^[a-z]+:/.test(dr) ? dr : `npm:${dr}`;
          } else if (!(dn in e.peerDependencies)) {
            e.peerDependencies[dn] = dr;
          }
        }
      }
      return e;
      };
    };
    // B's packages with B's extensions (every later read of B's lockfile), A's with A's
    const extend = makeExtend(extensionsByName);
    const extendA = makeExtend(extensionsByNameA);
    for (const e of changedEntriesA.values())
      extendA(e);
    for (const e of changedEntriesB.values())
      extend(e);
    // An entry a changed extension picks keeps its ident: where the change touches peers (its own, or a dependency
    // it gains or loses that another of its dependencies peers on), Yarn makes other virtual copies of what is
    // already in the tree, which the placer does not follow for an unchanged ident (not handled yet)
    for (const k of pickedByExtensions) {
      const ea = changedEntriesA.get(k);
      const eb = changedEntriesB.get(k);
      if (!ea || !eb)
        continue;
      const what = eb.rawResolution ?? eb.resolution;
      if (JSON.stringify(Object.entries(ea.peerDependencies).sort()) !== JSON.stringify(Object.entries(eb.peerDependencies).sort()) || JSON.stringify([...ea.peerMeta].sort()) !== JSON.stringify([...eb.peerMeta].sort()))
        throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions change the peer dependencies of ${what})`);
      const moved = [...new Set([...Object.keys(ea.dependencies), ...Object.keys(eb.dependencies)])].filter(n => ea.dependencies[n] !== eb.dependencies[n]);
      if (moved.length === 0)
        continue;
      for (const [dn, dr] of [...Object.entries(ea.dependencies), ...Object.entries(eb.dependencies)]) {
        if (moved.includes(dn))
          continue;
        const de = indexB.entryByKey(`${dn}@${dr}`) ?? indexA.entryByKey(`${dn}@${dr}`);
        if (de === null)
          throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions change ${what}, and its dependency ${dn}@${dr} is not in the lockfile)`);
        const peers = new Set([...Object.keys(de.peerDependencies), ...de.peerMeta]);
        const hit = moved.find(n => peers.has(n));
        if (typeof hit !== `undefined`)
          throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions give ${what} ${hit}, which its dependency ${dn} peers on)`);
      }
    }

    // A changed package that gains a dependency another of its dependencies peers on (a new version, or one an
    // unchanged packageExtensions selector picks only at B): Yarn's peer pass gives that sibling the new package
    // where its peer was missing (Project.ts resolvePeerDependencies, "parent's dependencies"), so its virtual copy
    // and everything it passes the peer on to change, while its ident and folder stay. The placer does not follow a
    // peer provision of an unchanged ident that was missing in tree A (1125-12+12h-rev: @post-office/shared-contracts
    // 100.0.1795074146928 gains graphql through .yarnrc.yml, @apollo/client peers on it, and Yarn nests graphql-tag
    // and @graphql-typed-document-node/core under shared-contracts). Losing such a dependency is followed (tree A's
    // peer uses show who read it). Not handled yet: the exact path stands in
    {
      const byNameA = new Map<string, Array<LockEntry>>();
      for (const e of changedEntriesA.values()) {
        const n = nameOfIdent(e.rawResolution ?? e.resolution);
        const l = byNameA.get(n) ?? [];
        l.push(e);
        byNameA.set(n, l);
      }
      for (const [k, eb] of changedEntriesB) {
        if (pickedByExtensions.has(k))
          continue;
        const what = eb.rawResolution ?? eb.resolution;
        // (workspaces: their manifest changes are followed above)
        if (what.includes(`@workspace:`))
          continue;
        const olds = byNameA.get(nameOfIdent(what));
        if (!olds)
          continue;
        const gained = Object.keys(eb.dependencies).filter(dn => olds.some(ea => !(dn in ea.dependencies)));
        if (gained.length === 0)
          continue;
        for (const [dn, dr] of Object.entries(eb.dependencies)) {
          if (gained.includes(dn))
            continue;
          // the dependency's entry; when its key is not in the lockfile as written (a root resolutions entry
          // rewrites it, say), every entry of the name at B: any of them peering on a gained name stops
          const de = extend(indexB.entryByKey(`${dn}@${dr}`));
          const candidates: Array<LockEntry> = de ? [de] : [];
          if (!de) {
            const needle = `  resolution: "${dn}@`;
            for (let at = lockB.indexOf(needle); at >= 0; at = lockB.indexOf(needle, at + 1)) {
              if (lockB[at - 1] !== 10)
                continue;
              const start = entryStartAt(lockB, at);
              if (start >= 0)
                candidates.push(extend(parseEntry(lockB, start).entry));
            }
            if (candidates.length === 0)
              throw new Guard(`${what} gains ${gained.join(`, `)}, and its dependency ${dn}@${dr} is not in the lockfile at HEAD`);
          }
          const peers = new Set(candidates.flatMap(e => [...Object.keys(e.peerDependencies), ...e.peerMeta]));
          const hit = gained.find(n => peers.has(n));
          if (typeof hit !== `undefined`) {
            throw new Guard(`${what} gains ${hit}, which its dependency ${dn} peers on (Yarn gives ${dn} another virtual copy; not modelled)`);
          }
        }
      }
    }

    // A package that stays (same resolution at A and B) while its peer dependencies change: Yarn makes other
    // virtual copies of it and moves what its peers decide (a portal's edited manifest, an extension), which the
    // placer does not follow for an unchanged ident. A registry, git or tarball package cannot change its manifest
    // without a new resolution, and a `file:` package's resolution carries a hash of its files; a `link:` package
    // has no peers. Workspaces' peers are not in the lockfile (their manifests, below)
    {
      const peerSig = (e: LockEntry) => JSON.stringify([Object.entries(e.peerDependencies).sort(), [...e.peerMeta].sort()]);
      const byRawA = new Map<string, LockEntry>();
      for (const e of changedEntriesA.values())
        byRawA.set(e.rawResolution ?? e.resolution, e);
      for (const eb of changedEntriesB.values()) {
        const raw = eb.rawResolution ?? eb.resolution;
        const ea = byRawA.get(raw);
        if (ea && peerSig(ea) !== peerSig(eb))
          throw new Guard(`peer dependencies of ${raw} changed without a new resolution (Yarn makes other virtual copies of it; not modelled)`);
      }
    }

    // Descriptor -> resolution changes from the changed lockfile entries
    const descA = new Map<string, LockEntry>();
    const descB = new Map<string, LockEntry>();
    for (const e of changedEntriesA.values())
      for (const k of e.keys)
        descA.set(k, e);
    for (const e of changedEntriesB.values())
      for (const k of e.keys)
        descB.set(k, e);

    // Local packages Yarn resolves again to other files or bins (above): every folder holding one is written again
    // (none of them is a copy to hardlink from). A lockfile entry that keeps its locator with another checksum is
    // not: Yarn's linker compares locators only, so it leaves those folders as they are
    const contentChanged = new Set<string>();
    for (const ident of [...localRewrite.keys(), ...localRelink.keys()])
      contentChanged.add(ident);

    // Project.tryWorkspaceByDescriptor: `workspace:` with a path (not ^, ~, * or a semver range) names the
    // workspace at that path from the project root, whatever the dependency is called (an alias of a workspace:
    // `foo-legacy: workspace:path/to/foo` links node_modules/foo-legacy to foo's folder); anything else names the
    // workspace by the dependency's own name
    const wsNameAtB = (p: string): string | null => {
      const changed = wsAtB.get(p);
      if (changed)
        return changed.name;
      const added = wsAdded.find(w => w.path === p);
      if (added)
        return added.name;
      if (wsRemoved.some(w => w.path === p))
        return null;
      return wsRecordAt(p)?.name ?? null;
    };
    const lookupB = (descriptor: string): LockEntry | null => {
      const at = descriptor.indexOf(`@`, 1);
      if (descriptor.startsWith(`workspace:`, at + 1)) {
        const n = descriptor.slice(0, at);
        const spec = descriptor.slice(at + 1 + `workspace:`.length);
        const byPath = spec !== `^` && spec !== `~` && spec !== `*` && !require(`@yarnpkg/core`).semverUtils.validRange(spec);
        let wsName = n;
        let p: string | null;
        if (byPath) {
          if (path.posix.isAbsolute(spec))
            throw new Guard(`${descriptor}: an absolute workspace path`);
          const norm = path.posix.normalize(spec).replace(/\/+$/, ``);
          if (norm === `..` || norm.startsWith(`../`))
            throw new Guard(`${descriptor}: a workspace path outside the project`);
          p = norm === `.` ? `` : norm;
          const named = wsNameAtB(p);
          if (named === null)
            return null;
          wsName = named;
          if (wsName !== n)
            ruleHit(`workspace-path-alias`, n);
        } else {
          p = wsPathB(n);
          if (p === null)
            return null;
        }
        const resolution = `${wsName}@workspace:${p || `.`}`;
        // the lockfile lists the descriptor under the workspace's own entry: it must agree
        const listed = indexB.entryByKey(descriptor);
        if (listed && listed.resolution !== resolution)
          throw new Guard(`${descriptor} resolves to ${listed.resolution} in the lockfile at HEAD, not ${resolution}`);
        return {keys: [descriptor], resolution, dependencies: {}, peerDependencies: {}, peerMeta: [], other: []} as LockEntry;
      }
      return extend(descB.get(descriptor) ?? indexB.entryByKey(descriptor));
    };

    const isWorkspaceEntry = (e: LockEntry) => e.resolution.includes(`@workspace:`);
    // B's supported architectures as Yarn computes them (every rc file, `current` for this machine); this
    // machine alone when no configuration can be loaded here
    let architectures = require(`@yarnpkg/core`).nodeUtils.getArchitectureSet();
    if (plugins) {
      const tc = Date.now();
      const {Configuration} = require(`@yarnpkg/core`);
      const configuration = await Configuration.find(npath.toPortablePath(cwd), plugins, {strict: false});
      architectures = configuration.getSupportedArchitectures();
      // tree A holds what the bake's settings and machine installed: other ones (a `YARN_*` variable, a home
      // rc file, another os, cpu or libc) can move or drop folders no file in git shows
      const here = JSON.stringify(layoutSettingsOf(configuration));
      const baked = stateHeader.layoutSettings === undefined ? null : JSON.stringify(stateHeader.layoutSettings);
      if (baked !== here)
        throw new Guard(`layout settings differ from the bake's (${baked ?? `not recorded`} at A, ${here} here)`);
      timings.architecturesMs = Date.now() - tc;
    } else {
      throw new Guard(`no plugins to load the configuration with: cannot compare the layout settings with the bake's`);
    }
    const conditionsOf = (e: LockEntry) => e.other.find(o => o.startsWith(`conditions:`))?.slice(`conditions:`.length).trim() ?? null;
    const isCompatible = (e: LockEntry) => {
      const conditions = conditionsOf(e);
      return conditions === null || require(`@yarnpkg/core`).structUtils.isPackageCompatible({conditions} as any, architectures);
    };
    const checkSupportedEntry = (e: LockEntry) => {
      // `dependenciesMeta` (optional dependencies) does not change where anything goes; a package with
      // os/cpu/libc conditions this machine meets is an ordinary one, one it does not meet is never installed
      // (its users' edges to it are dropped where their dependencies are read)
      if (!isCompatible(e))
        throw new Guard(`new or changed package ${e.resolution} is for another platform (${conditionsOf(e)}) but is used where it cannot be dropped`);
      // every source Yarn's fetchers know: the writer fetches it the way Yarn does (archive or symlink)
      const raw = e.rawResolution ?? e.resolution;
      const kind = sourceKindOf(raw);
      if (kind === null)
        throw new Guard(`new or changed package ${raw} comes from an unsupported source (${unsupportedSourceOf(raw)})`);
      if (kind === `link` || kind === `portal`) {
        if (absPathOf(raw, cwd) === null)
          throw new Guard(`new or changed package ${raw} is linked from a package that is not a workspace (not modelled)`);
        const hasDeps = Object.keys(e.dependencies).length > 0 || peersOf(e).length > 0;
        // buildNodeModulesTree: a soft link out of the project is an external one, placed at the highest hoisting
        // priority (see externalSoft); its own dependencies would be installed inside its folder
        if (isExternalSoft(raw) && hasDeps)
          throw new Guard(`new or changed package ${raw} links outside the project and has dependencies, which Yarn installs inside it (not modelled)`);
        // a portal inside the project is workspace-like (placePortal); Yarn reads no peers for its $wsroot$ node
        if (kind === `portal` && peersOf(e).length > 0)
          throw new Guard(`new or changed package ${raw} is a portal with peer dependencies (not modelled)`);
      }
    };
    // a soft link (link:, portal:) whose folder is outside the project: buildNodeModulesTree's external soft link
    const externalMemo = new Map<string, boolean>();
    const isExternalSoft = (resolution: string) => {
      let v = externalMemo.get(resolution);
      if (v === undefined) {
        const kind = sourceKindOf(resolution);
        const target = kind === `link` || kind === `portal` ? absPathOf(resolution, cwd) : null;
        v = target !== null && target !== cwd && !target.startsWith(`${cwd}/`);
        externalMemo.set(resolution, v);
      }
      return v;
    };
    const isSoftEntry = (e: LockEntry) => {
      const kind = sourceKindOf(e.rawResolution ?? e.resolution);
      return kind === `link` || kind === `portal`;
    };

    for (const [k, e] of descA) {
      const n = descB.get(k);
      const from = isWorkspaceEntry(e) ? null : e.resolution;
      const to = n ? (isWorkspaceEntry(n) ? null : n.resolution) : null;
      if (from !== to || (n && JSON.stringify(n.dependencies) !== JSON.stringify(e.dependencies)))
        result.source.lockfile.push({key: k, from: n === undefined ? e.resolution : from, to: n === undefined ? null : to});
    }
    for (const [k, n] of descB)
      if (!descA.has(k) && !isWorkspaceEntry(n))
        result.source.lockfile.push({key: k, from: null, to: n.resolution});

    // 4. Seeds
    // package ident -> new entry (version bumps and new packages), and old idents that go
    const userChanges = new Map<string, {from: LockEntry | null, to: LockEntry | null}>();
    for (const e of changedEntriesA.values())
      if (!isWorkspaceEntry(e))
        userChanges.set(e.resolution, {from: e, to: null});
    for (const e of changedEntriesB.values()) {
      if (isWorkspaceEntry(e))
        continue;
      const prev = userChanges.get(e.resolution);
      if (prev) {
        if (JSON.stringify(prev.from!.dependencies) === JSON.stringify(e.dependencies))
          userChanges.delete(e.resolution);
        else
          prev.to = e;
      } else {
        userChanges.set(e.resolution, {from: null, to: e});
      }
    }

    // descriptor retargets (a descriptor now resolving to another package)
    const retarget = new Map<string, string | null>();
    for (const [k, e] of descA) {
      if (isWorkspaceEntry(e))
        continue;
      const n = descB.get(k) ?? null;
      if (!n || n.resolution !== e.resolution)
        retarget.set(k, n ? n.resolution : null);
    }
    for (const [k, n] of descB)
      if (!descA.has(k) && !isWorkspaceEntry(n))
        retarget.set(k, n.resolution);

    // Workspace set (C1): each workspace has a `name@workspace:path` lockfile entry, so the changed
    // entries say which were added, removed, moved or renamed; others keep their state record
    const wsPathOf = (resolution: string) => {
      const p = resolution.slice(resolution.indexOf(`@workspace:`) + `@workspace:`.length);
      return p === `.` ? `` : p;
    };
    const wsEntriesA = new Map<string, {name: string, entry: LockEntry}>();
    const wsEntriesB = new Map<string, {name: string, entry: LockEntry}>();
    for (const e of changedEntriesA.values())
      if (e.resolution.includes(`@workspace:`))
        wsEntriesA.set(wsPathOf(e.resolution), {name: nameOfIdent(e.resolution), entry: e});
    for (const e of changedEntriesB.values())
      if (e.resolution.includes(`@workspace:`))
        wsEntriesB.set(wsPathOf(e.resolution), {name: nameOfIdent(e.resolution), entry: e});
    const wsRecordAt = (p: string) => state.get<StateWorkspaceRecord>(`\u0000ws:${p}`);
    const wsAtA = new Map<string, {name: string}>();
    const wsAtB = new Map<string, {name: string}>();
    for (const [f] of manifests) {
      const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
      const recA = wsRecordAt(p);
      if (recA)
        wsAtA.set(p, {name: recA.name});
      const eB = wsEntriesB.get(p);
      if (eB)
        wsAtB.set(p, {name: eB.name});
      else if (recA && !wsEntriesA.has(p))
        wsAtB.set(p, {name: recA.name});
      else if (recA && wsEntriesA.has(p) && indexB.entryByKey(`${recA.name}@workspace:${p || `.`}`))
        wsAtB.set(p, {name: recA.name});
    }
    for (const [p, {name}] of wsEntriesB)
      if (!wsAtB.has(p))
        wsAtB.set(p, {name});
    for (const [p, {name}] of wsEntriesA)
      if (!wsAtA.has(p) && wsRecordAt(p))
        wsAtA.set(p, {name});
    // focused: a workspace of A without a record (no folder of it in tree A, a cleared one) stays without one at B
    if (focusA) {
      for (const p of [...wsAtB.keys()])
        if (!wsAtA.has(p) && focusA.classes[p] !== undefined)
          wsAtB.delete(p);
    }
    const wsRemoved: Array<{path: string, name: string}> = [];
    const addedScripted: Array<ScriptedWorkspace> = [];
    const wsAdded: Array<{path: string, name: string}> = [];
    for (const [p, {name}] of wsAtA)
      if (wsAtB.get(p)?.name !== name)
        wsRemoved.push({path: p, name});
    for (const [p, {name}] of wsAtB)
      if (wsAtA.get(p)?.name !== name)
        wsAdded.push({path: p, name});
    // focused: an added workspace gets its class at B (below), from the products' workspace patterns and the root's
    // closure, as focus-recursive places it
    // name -> path at B for `workspace:` ranges and singleton resolutions
    const wsPathB = (name: string): string | null => {
      for (const w of wsAdded)
        if (w.name === name)
          return w.path;
      if (wsRemoved.some(w => w.name === name))
        return null;
      const r = state.get<StateNameRecord>(name);
      if (r?.workspace !== undefined && r?.workspace !== null)
        return r.workspace;
      // focused: a workspace tree A holds nothing of (cleared, nothing links to it) has no name record; its entry at
      // B gives its path, when it is a workspace of A that B keeps
      if (focusA) {
        const p = indexB.workspacePath(name);
        if (p !== null && focusA.classes[p] !== undefined && !wsRemoved.some(w => w.path === p))
          return p;
      }
      return r?.workspace ?? null;
    };
    const singletonsB = new Set<string>(state.get<Array<string>>(`\u0000singletons`) ?? []);
    for (const w of wsRemoved)
      singletonsB.delete(w.name);
    for (const w of wsAdded) {
      const m = manifests.get(w.path === `` ? `package.json` : `${w.path}/package.json`)?.b;
      if (m && focusRecursiveUtils.isSingletonManifest(m))
        singletonsB.add(w.name);
    }
    if (!state.get<Array<string>>(`\u0000singletons`) && (wsAdded.length > 0 || wsRemoved.length > 0))
      throw new Guard(`state file has no singleton record`);
    // focused: the singletons' resolutions at B, A's plus one per added singleton (below, with the product's manifest)
    const focusSingletonsB: Record<string, string | null> = {...focusA?.singletons};
    for (const w of wsRemoved)
      delete focusSingletonsB[w.name];

    // Manifest changes per workspace: name -> {from, to} descriptors (before root:)
    const topManifests = await topManifestsP;
    const rootBody = topManifests.get(``);
    if (!rootBody)
      throw new Error(`git cat-file blob ${b}:package.json failed: no root manifest`);
    const rootManifestB = JSON.parse(rootBody.toString(`utf8`));
    const productManifests = new Map<string, any>();
    const productManifest = (product: string) => {
      if (!productManifests.has(product)) {
        let m = null;
        try {
          // prefetched (top-level folders), else one of the changed manifests, else read now
          const changedB = manifests.get(`${product}/package.json`);
          const body = topManifests.has(product) ? topManifests.get(product) : undefined;
          if (body !== undefined)
            m = body === null ? null : JSON.parse(body.toString(`utf8`));
          else if (changedB !== undefined)
            m = changedB.b;
          else
            m = JSON.parse(git(cwd, [`cat-file`, `blob`, `${b}:${product}/package.json`]).toString(`utf8`));
        } catch {}
        productManifests.set(product, m);
      }
      return productManifests.get(product);
    };
    const toDescriptor = (wsPath: string, name: string, range: string) => {
      let r = range;
      if (r.startsWith(`root:`)) {
        ruleHit(`root-protocol-range`, name);
        const product = wsPath.split(`/`)[0];
        const pm = productManifest(product) ?? {};
        const pick = (m: any) => m?.resolutions?.[name] ?? m?.dependencies?.[name] ?? m?.devDependencies?.[name];
        r = pick(pm) ?? rootManifestB.resolutions?.[name] ?? rootManifestB.dependencies?.[name] ?? rootManifestB.devDependencies?.[name];
        if (!r)
          throw new Guard(`root: dependency ${name} of ${wsPath} does not resolve`);
      }
      if (r.startsWith(`workspace:`))
        return `${name}@${r}`;
      // a patch over an npm range, keyed as written (descriptorFor adds the `::locator=` binding of a path
      // relative to its parent)
      if (r.startsWith(`patch:`) && /^patch:[^#]*@npm(:|%3A)[^#]*#/.test(r))
        return `${name}@${r}`;
      if (r.startsWith(`patch:`))
        throw new Guard(`${wsPath}: ${name}@${r} is a patch over a package that is not from npm (not modelled)`);
      // `link:`, `portal:`, `file:` and `exec:` ranges (and bare paths) are bound to their user in descriptorFor
      if (!isRangeWritten(r))
        r = `npm:${r}`;
      return `${name}@${r}`;
    };
    const rootLocatorB = `${rootManifestB.name}@workspace:.`;

    // Root `resolutions` (D1): Yarn's CorePlugin reduceDependency rewrites a dependency's range when a
    // pattern matches its name, optional range and optional parent; the lockfile only keys the result
    const npmRange = (r: string) => /^[a-z]+:/.test(r) ? r : `npm:${r}`;
    const resolutionsB = new Map<string, Array<{range: string | null, from: string | null, fromRange: string | null, reference: string}>>();
    for (const [key, reference] of Object.entries<string>(rootManifestB.resolutions ?? {})) {
      const pattern = parseResolution(key);
      const list = resolutionsB.get(pattern.descriptor.fullName) ?? [];
      list.push({range: pattern.descriptor.description ?? null, from: pattern.from?.fullName ?? null, fromRange: pattern.from?.description ?? null, reference});
      resolutionsB.set(pattern.descriptor.fullName, list);
    }
    const resolveB = (descriptor: string, parent: string): string => {
      const at = descriptor.indexOf(`@`, 1);
      const name = descriptor.slice(0, at);
      const range = descriptor.slice(at + 1);
      for (const c of resolutionsB.get(name) ?? []) {
        if (c.from !== null && c.from !== nameOfIdent(parent))
          continue;
        // CorePlugin: the parent's locator must equal `from@<description>` (normalised like a locator)
        if (c.fromRange !== null && parent.slice(parent.indexOf(`@`, 1) + 1).replace(/^virtual:[^#]*#/, ``) !== npmRange(c.fromRange))
          continue;
        if (c.range !== null && npmRange(c.range) !== range)
          continue;
        ruleHit(`root-resolution-rewrite`, name);
        // CorePlugin binds a resolution to the top-level workspace
        if (BOUND_PROTOCOL.test(c.reference) || FILE_PATH.test(c.reference))
          return `${name}@${bindRange(name, c.reference, rootLocatorB)}`;
        if (c.reference.startsWith(`.`))
          throw new Guard(`resolution for ${name} is not a range Yarn takes (${c.reference})`);
        if (/^(patch|workspace):/.test(c.reference))
          return `${name}@${c.reference}`;
        return `${name}@${npmRange(c.reference)}`;
      }
      // focus-recursive's in-memory singleton resolutions come after the manifest's own: `workspace:^` for every
      // singleton in a global install; in a focused one what the bake recorded (the product's own workspaces
      // `workspace:^`, others the product's range or nothing)
      // (CorePlugin matches a name-only pattern on any range, `workspace:` ones included: a dependency already on a
      // `workspace:` range keeps it where the singleton's resolution is `workspace:^` too, as in a global install)
      if (singletonsB.has(name) && (!range.startsWith(`workspace:`) || focusA)) {
        const reference = focusA ? (focusSingletonsB[name] ?? null) : `workspace:^`;
        if (reference === null)
          return descriptor;
        if (reference.startsWith(`workspace:`)) {
          if (range.startsWith(`workspace:`))
            return descriptor;
          ruleHit(`singleton-workspace-range`, name);
          return `${name}@workspace:^`;
        }
        if (range.startsWith(`workspace:`))
          ruleHit(`singleton-product-range-over-workspace`, name);
        ruleHit(`singleton-product-range`, name);
        if (/^(patch|workspace):/.test(reference) || BOUND_PROTOCOL.test(reference) || FILE_PATH.test(reference) || reference.startsWith(`.`))
          throw new Guard(`focus: singleton ${name} resolves to ${reference} from the product (not modelled)`);
        return `${name}@${npmRange(reference)}`;
      }
      return descriptor;
    };

    // Yarn's reduceDependency order for one dependency: the core resolutions (manifest's, then
    // focus-recursive's singletons) on the range as written; plugin-compat's built-in patch for
    // typescript, resolve and fsevents; then AFM's `root:` plugin on what is still `root:` (for
    // `resolve` it re-resolves from the range as written, dropping the patch)
    const COMPAT = new Set([`typescript`, `resolve`, `fsevents`]);
    const encodeUnsafe = (x: string) => x.replaceAll(`%`, `%25`).replaceAll(`:`, `%3A`).replaceAll(`#`, `%23`);
    // PatchResolver.bindDescriptor: a patch whose path is relative (not `~/`, absolute or builtin) is bound to the
    // package that depends on it (structUtils.bindDescriptor: `::locator=<parent>`, unless the range has params)
    const bindPatch = (descriptor: string, parent: string) => {
      const r = descriptor.slice(descriptor.indexOf(`@`, 1) + 1);
      if (!r.startsWith(`patch:`) || r.includes(`::`))
        return descriptor;
      const selector = /^patch:[^#]*#(.*)$/.exec(r)?.[1] ?? ``;
      const relative = selector.split(`&`).some(p => {
        const q = p.slice(p.lastIndexOf(`!`) + 1);
        return !/^builtin<[^>]+>$/.test(q) && !q.startsWith(`~/`) && !q.startsWith(`/`);
      });
      if (!relative)
        return descriptor;
      const locator = parent.replace(`$wsroot$@`, `@`);
      // a package's own dependencies come bound from its lockfile entry; only a workspace's are bound here
      if (!locator.includes(`@workspace:`))
        throw new Guard(`${descriptor}: a patch relative to ${locator}, which is not a workspace`);
      ruleHit(`patch-bound-to-workspace`, descriptor.slice(0, descriptor.indexOf(`@`, 1)));
      return `${descriptor}::${querystring.stringify({locator})}`;
    };
    const descriptorFor = (wsPath: string | null, name: string, range: string, parent: string): string => bindPatch(descriptorForUnbound(wsPath, name, range, parent), parent);
    const descriptorForUnbound = (wsPath: string | null, name: string, range: string, parent: string): string => {
      const raw = isRangeWritten(range) ? range : `npm:${range}`;
      const d1 = resolveB(`${name}@${raw}`, parent);
      // Project.resolveEverything binds what is left to the package that lists it (a resolution is bound already)
      const bind = (x: string) => bindRange(name, x, parent.replace(`$wsroot$@`, `@`));
      let r = d1.slice(name.length + 1);
      const rootOf = (x: string) => {
        if (wsPath === null)
          throw new Guard(`${parent}: root: dependency ${name} outside a workspace`);
        return resolveB(toDescriptor(wsPath, name, x), parent).slice(name.length + 1);
      };
      if (COMPAT.has(name) && !r.startsWith(`patch:`) && !r.startsWith(`workspace:`)) {
        ruleHit(`compat-patch-builtin`, name);
        if (r.startsWith(`root:`)) {
          if (name === `resolve`)
            return `${name}@${rootOf(r)}`;
          throw new Guard(`${wsPath}: root: ${name} without a root resolution (compat patch over root:)`);
        }
        return `${name}@patch:${encodeUnsafe(`${name}@${r}`)}#${encodeUnsafe(`optional!builtin<compat/${name}>`)}`;
      }
      if (r.startsWith(`root:`))
        return `${name}@${bind(rootOf(r))}`;
      return `${name}@${bind(r)}`;
    };

    const binChangedWorkspaces = new Map<string, string>(); // name -> path
    // the root's dependenciesMeta at A, when it changed
    let dependenciesMetaA: Record<string, any> | null = null;
    const scriptsB = new Map<string, {name: string, before: Array<string>, after: Array<string>}>(); // path -> install scripts at A and B
    // workspace folder -> bin names its own node_modules/.bin may gain or lose (Yarn links a workspace's own bins there)
    const wsSelfBins = new Map<string, Set<string>>();
    // focused: a workspace's class at B (set below). Yarn links a workspace's own bins into its node_modules/.bin
    // through its self-reference (createBinSymlinkMap: the bins of a node's children), which a cleared workspace
    // does not have (selfReferences: false)
    let focusClassAtB: ((p: string) => focusRecursiveUtils.FocusClass) | null = null;
    const ownBinsAtB = (p: string) => focusClassAtB === null || focusClassAtB(p) !== `cleared`;
    // focused: workspaces (path -> name) that stop being cleared at B and so get their self-reference back
    // (focus-recursive's selfReferences: false goes with the class); planned with the manifest edits below
    const selfRefGained = new Map<string, string>();
    // focused: a workspace that starts linking to itself takes its name's root slot only if nothing else holds the
    // name; where tree A holds other packages of that name (an npm copy of a published workspace), Yarn's choice
    // between them is not modelled here
    const otherCopiesOfName = (name: string, self: string) => {
      const r = state.get<StateNameRecord>(name);
      return !!r && ((r.folders ?? []).some((fo: any) => devirt(fo.loc) !== self) || (r.uses ?? []).some((x: any) => !x.peer && x.i !== self));
    };
    const binNamesOf = (raw: any) => {
      const out = new Set<string>();
      if (typeof raw?.bin === `string` && typeof raw?.name === `string`)
        out.add(raw.name.replace(/^@[^/]+\//, ``));
      else if (raw?.bin && typeof raw.bin === `object`)
        for (const k of Object.keys(raw.bin))
          out.add(k);
      return out;
    };
    const wsChanges = new Map<string, Map<string, {from: string | null, to: string | null}>>();
    const reResolveNames = new Set<string>();
    const productResolutionChanges = new Map<string, Set<string>>();
    const productResolutionNames = (product: string) => {
      let s = productResolutionChanges.get(product);
      if (!s) {
        s = new Set();
        productResolutionChanges.set(product, s);
      }
      return s;
    };
    // focused: B's classes and singleton resolutions, as focus-recursive works them out on B's manifests (focus.ts).
    // A workspace that stays installed and changes class is planned as a change of its dependencies; a cleared one
    // that gets installed gains its dependencies, its self-reference and its own bins (below, and with the manifest
    // edits); an installed one that becomes cleared stops (installConfig changed). A singleton whose resolution
    // changes is resolved again, as a flip is: the rules are the global install's, on the focused view
    if (focusA) {
      const productPath = focusA.productPaths[focusA.products[0]];
      const productPathsAll = Object.values(focusA.productPaths);
      const fileOf = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
      // the manifests of the root's closure at A, read in one batch: the closure at B is walked through them
      const closureBodies = new Map<string, any>();
      {
        const paths = [...focusA.closure].filter(p => !focusRaw.has(fileOf(p)));
        const bodies = await catFiles(cwd, paths.map(p => `${b}:${fileOf(p)}`)).catch(() => paths.map(() => null));
        paths.forEach((p, k) => {
          const body = bodies[k];
          if (body)
            closureBodies.set(p, JSON.parse(body.toString(`utf8`)));
        });
      }
      const rawAt = (p: string, side: `a` | `b`): any => {
        const r = focusRaw.get(fileOf(p));
        if (r !== undefined)
          return r[side];
        if (p === `` && side === `b`)
          return rootManifestB;
        if (side === `b` && closureBodies.has(p))
          return closureBodies.get(p);
        try {
          return JSON.parse(git(cwd, [`cat-file`, `blob`, `${side === `a` ? a : b}:${fileOf(p)}`]).toString(`utf8`));
        } catch {
          return null;
        }
      };
      // a side's children come from its `workspaces` patterns: A's as the bake recorded them, B's where a manifest
      // changed
      const patternsAt = (side: `a` | `b`) => (p: string): Array<string> => {
        const r = focusRaw.get(fileOf(p));
        return r !== undefined ? workspacePatterns(r[side]) : focusA.globs[p] ?? [];
      };
      const asGuard = <T>(fn: () => T): T => {
        try {
          return fn();
        } catch (e) {
          if (e instanceof FocusUnsupported)
            throw new Guard(e.message);
          throw e;
        }
      };
      // tree A's classes must follow the selection worked out from A's own patterns and closure, or B's cannot be
      // worked out with it
      const closureA = new Set(focusA.closure);
      const childrenA = workspaceChildren(Object.keys(focusA.classes), patternsAt(`a`));
      const classAtA = asGuard(() => focusRecursiveUtils.selectFocus(productPathsAll, closureA, focusRecursiveUtils.recursiveChildren(childrenA)));
      for (const [p, c] of Object.entries(focusA.classes))
        if (classAtA(p) !== c)
          throw new Guard(`focus: tree A's class of ${p || `.`} (${c}) does not follow focus-recursive's selection (${classAtA(p)})`);
      // the root's closure at B (getRecursiveWorkspaceDependencies: `dependencies`, optional ones among them, on
      // `workspace:` ranges; the bake checks enableTransparentWorkspaces is off)
      const closureB = new Set<string>();
      const queue = [``];
      while (queue.length > 0) {
        const m = rawAt(queue.pop()!, `b`);
        for (const [n, r] of Object.entries<any>({...m?.dependencies, ...m?.optionalDependencies})) {
          if (typeof r !== `string` || !r.startsWith(`workspace:`))
            continue;
          let wp = wsPathB(n);
          if (wp === null) {
            const e = indexB.entryByKey(`${n}@${r}`);
            wp = e?.resolution.includes(`@workspace:`) ? wsPathOf(e.resolution) : null;
          }
          if (wp === null)
            throw new Guard(`focus: the root's closure reaches ${n}@${r}, a workspace not found at B`);
          if (wp === `` || closureB.has(wp))
            continue;
          closureB.add(wp);
          queue.push(wp);
        }
      }
      const removedPaths = new Set(wsRemoved.map(w => w.path));
      // B's workspaces, by path, with their names: every workspace has a lockfile entry (`<name>@workspace:<path>`)
      const wsNamesB = indexB.workspaceNames();
      const wsPathsB = [...wsNamesB.keys()];
      const childrenB = workspaceChildren(wsPathsB, patternsAt(`b`));
      const classAtB = asGuard(() => focusRecursiveUtils.selectFocus(productPathsAll, closureB, focusRecursiveUtils.recursiveChildren(childrenB)));
      focusClassAtB = classAtB;
      for (const w of wsAdded) {
        const cls = classAtB(w.path);
        focusAddedClass.set(w.path, cls);
        const r = focusRaw.get(fileOf(w.path));
        if (r)
          manifests.set(fileOf(w.path), {a: r.a, b: focusRecursiveUtils.focusView(r.b, cls)});
      }
      // a workspace that stays and changes class (a closure change, or a product's patterns or children changed)
      for (const [p, ca] of Object.entries(focusA.classes)) {
        if (removedPaths.has(p) || !wsNamesB.has(p))
          continue;
        const cb = classAtB(p);
        if (cb === ca)
          continue;
        // the rules plan a dependency change only for a workspace tree A holds a folder of. A cleared one that tree A
        // holds nothing of (no folder, no link to it: no dependencies, no self-reference) and that gets installed at B
        // is, to tree A, a workspace added at B: planned as one (a container, its dependencies' uses, its own name)
        if (!wsAtA.has(p)) {
          const rb = rawAt(p, `b`);
          if (ca === `cleared` && cb !== `cleared` && typeof rb?.name === `string` && !wsAtB.has(p) && !wsAdded.some(w => w.path === p) && !wsRemoved.some(w => w.name === rb.name)) {
            if (otherCopiesOfName(rb.name, `${rb.name}@workspace:${p || `.`}`))
              throw new Guard(`focus: ${p} becomes ${cb} at B, and tree A holds other packages named ${rb.name}`);
            wsAdded.push({path: p, name: rb.name});
            wsAtB.set(p, {name: rb.name});
            focusAddedClass.set(p, cb);
            manifests.set(fileOf(p), {a: null, b: focusRecursiveUtils.focusView(rb, cb)});
            ruleHit(`focus-ws-installed-unrecorded`, `${p} ${ca} -> ${cb}`);
            continue;
          }
          throw new Guard(`focus: ${p} becomes ${cb} at B, and tree A has no record of it`);
        }
        ruleHit(`focus-class-changed`, `${p} ${ca} -> ${cb}`);
        manifests.set(fileOf(p), {a: focusRecursiveUtils.focusView(rawAt(p, `a`), ca), b: focusRecursiveUtils.focusView(rawAt(p, `b`), cb)});
      }
      // singletons at B: A's, less those whose workspace B no longer has (a removed or renamed one, cleared ones
      // included), and as each changed workspace manifest at B says (an added or renamed one, a flip). Only
      // workspaces count: a fixture's manifest is not read by Yarn
      const pathOfNameB = new Map<string, string>();
      for (const [p, n] of wsNamesB)
        pathOfNameB.set(n, p);
      const singletonAtB = new Set([...state.get<Array<string>>(`\u0000singletons`) ?? [], ...Object.keys(focusA.singletons)].filter(n => pathOfNameB.has(n)));
      for (const [f, {b: mb}] of focusRaw) {
        const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
        const n = wsNamesB.get(p);
        if (n === undefined || !mb)
          continue;
        if (focusRecursiveUtils.isSingletonManifest(mb))
          singletonAtB.add(n);
        else
          singletonAtB.delete(n);
      }
      singletonsB.clear();
      for (const n of singletonAtB)
        singletonsB.add(n);
      // every singleton's resolution at B, worked out again on each run and compared with A's
      const productChildrenB = new Set(childrenB(productPath));
      const productB = rawAt(productPath, `b`);
      for (const n of Object.keys(focusSingletonsB))
        delete focusSingletonsB[n];
      for (const n of singletonAtB)
        focusSingletonsB[n] = focusRecursiveUtils.singletonReference(n, pathOfNameB.get(n) ?? null, productChildrenB, productB);
      for (const n of new Set([...Object.keys(focusA.singletons), ...singletonAtB])) {
        const before = focusA.singletons[n];
        const after = singletonAtB.has(n) ? focusSingletonsB[n] : undefined;
        // an added workspace is planned with its resolution as it is at B
        if (before === after || wsAdded.some(w => w.name === n))
          continue;
        reResolveNames.add(n);
        ruleHit(`focus-singleton-reresolve`, n);
      }
    }
    for (const [f, {a: ma, b: mb}] of manifests) {
      const wsPath = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
      // only workspaces matter to an install: a manifest without a workspace entry (fixtures,
      // examples) is not read by Yarn; added, removed, moved and renamed workspaces are below
      const atA = wsAtA.get(wsPath);
      const atB = wsAtB.get(wsPath);
      if (atA === undefined || atB === undefined || atA.name !== atB.name || ma === null || mb === null)
        continue;
      // a portal's folder has a workspace-like record, but Yarn reads its manifest as a package's (resolved again
      // every install, above), and leaves its old own bins
      if (wsRecordAt(wsPath)?.ident.includes(`$wsroot$@portal:`))
        continue;
      if (focusRecursiveUtils.isSingletonManifest(ma) !== focusRecursiveUtils.isSingletonManifest(mb)) {
        if (focusRecursiveUtils.isSingletonManifest(mb))
          singletonsB.add(atB.name);
        else
          singletonsB.delete(atB.name);
        reResolveNames.add(atB.name);
        ruleHit(`singleton-flip-reresolve`, atB.name);
      }
      if (wsPath === `` || !wsPath.includes(`/`)) {
        // root resolutions (every user) and product resolutions (read by `root:` in the product)
        const keys = new Set([...Object.keys(ma.resolutions ?? {}), ...Object.keys(mb.resolutions ?? {})]);
        for (const k of keys)
          if (ma.resolutions?.[k] !== mb.resolutions?.[k]) {
            (wsPath === `` ? reResolveNames : productResolutionNames(wsPath)).add(parseResolution(k).descriptor.fullName);
            ruleHit(wsPath === `` ? `root-resolutions-reresolve` : `product-resolutions-reresolve`, parseResolution(k).descriptor.fullName);
          }
      }
      for (const field of [`installConfig`, `os`, `cpu`, `libc`] as const) {
        if (JSON.stringify(ma[field]) === JSON.stringify(mb[field]))
          continue;
        // focused: a cleared workspace that becomes runtime or full at B loses focus-recursive's selfReferences:
        // false, its only installConfig change; Yarn then links it to itself (into the root, as for an added one)
        // and gives its own bins to its node_modules/.bin. The other way (a workspace becoming cleared) still stops
        if (field === `installConfig` && focusA && focusA.classes[wsPath] === `cleared` && focusClassAtB !== null && focusClassAtB(wsPath) !== `cleared` && typeof mb.name === `string`) {
          const rest = (m: any) => JSON.stringify(Object.entries(m.installConfig ?? {}).filter(([k]) => k !== `selfReferences`).sort());
          const selfOf = (m: any) => m.installConfig?.selfReferences ?? (stateHeader.layoutSettings?.nmSelfReferences !== false);
          if (rest(ma) === rest(mb) && !selfOf(ma)) {
            if (selfOf(mb)) {
              selfRefGained.set(wsPath, mb.name);
              const names = binNamesOf(mb);
              if (names.size > 0)
                wsSelfBins.set(wsPath, new Set([...(wsSelfBins.get(wsPath) ?? []), ...names]));
              ruleHit(`focus-ws-self-reference-gained`, wsPath);
            }
            continue;
          }
        }
        throw new Guard(`${f}: ${field} changed`);
      }
      // dependenciesMeta: the node-modules linker reads only `built` (and only the root's, Project.getDependencyMeta)
      // for builds; `unplugged` is a PnP setting; `optional` decides which platform packages Yarn disables
      if (JSON.stringify(ma.dependenciesMeta) !== JSON.stringify(mb.dependenciesMeta)) {
        const da = ma.dependenciesMeta ?? {};
        const db = mb.dependenciesMeta ?? {};
        for (const key of new Set([...Object.keys(da), ...Object.keys(db)])) {
          if (JSON.stringify(da[key]) === JSON.stringify(db[key]))
            continue;
          const strip = (m: any) => JSON.stringify(Object.entries(m ?? {}).filter(([k]) => k !== `built` && k !== `unplugged`).sort());
          if (strip(da[key]) !== strip(db[key]))
            throw new Guard(`${f}: dependenciesMeta ${key} changed beyond built and unplugged`);
        }
        if (wsPath === ``) {
          dependenciesMetaA = da;
          ruleHit(`dependencies-meta-built-changed`, `<root>`);
        }
      }
      // a workspace's bins: the links to it are written again, which plans their .bin folders again
      if (JSON.stringify(ma.bin) !== JSON.stringify(mb.bin) && typeof mb.name === `string`) {
        binChangedWorkspaces.set(mb.name, wsPath);
        if (ownBinsAtB(wsPath))
          wsSelfBins.set(wsPath, new Set([...binNamesOf(ma), ...binNamesOf(mb)]));
        ruleHit(`ws-bin-changed`, mb.name);
      }
      // install scripts: Yarn's build hash covers the dependency tree, not the scripts, so an edited script runs
      // only when the tree changes (below, B's scripts); a workspace that had none was never built, so Yarn
      // builds it now
      {
        const lifecycle = (m: any) => [`preinstall`, `install`, `postinstall`].filter(k => typeof m.scripts?.[k] === `string`);
        const sa = lifecycle(ma);
        const sb = lifecycle(mb);
        if (sa.join() !== sb.join() || sa.some(k => ma.scripts[k] !== mb.scripts[k])) {
          scriptsB.set(wsPath, {name: atB.name, before: sa, after: sb});
          ruleHit(`ws-scripts-edited`, atB.name);
        }
      }
      const da = workspaceDeps(ma);
      const db = workspaceDeps(mb);
      const changes = new Map<string, {from: string | null, to: string | null}>();
      for (const n of new Set([...da.keys(), ...db.keys()])) {
        if (da.get(n) !== db.get(n)) {
          changes.set(n, {from: da.get(n) ?? null, to: db.get(n) ?? null});
          for (const field of DEP_FIELDS) {
            const fa = ma[field]?.[n] ?? null;
            const fb = mb[field]?.[n] ?? null;
            if (fa !== fb)
              result.source.manifests.push({workspace: wsPath, name: n, field, from: fa, to: fb});
          }
        }
      }
      if (changes.size > 0)
        wsChanges.set(wsPath, changes);
    }

    const records = new Map<string, StateNameRecord | null>();
    const rec = (name: string) => {
      if (!records.has(name))
        records.set(name, state.get<StateNameRecord>(name));
      return records.get(name)!;
    };

    // Packages whose resolved dependencies change: Yarn's build hash of every workspace reaching one changes
    const changedUsers = new Set<string>();
    const noteUser = (ident: string) => changedUsers.add(ident.replace(`$wsroot$@`, `@`));

    // Working uses per name, keyed by user ident (templates) or by folder (fixed users)
    const S = new Set<string>();
    const usesB = new Map<string, Array<Use>>();
    const containersB = new Map<string, StateContainer>();
    // folders new at B (or holding another package than in tree A): their `locs` is only the package's ident
    const newFolders = new Set<string>();
    const getUses = (name: string) => {
      let u = usesB.get(name);
      if (!u) {
        const r = rec(name);
        u = r ? (r.uses as Array<Use>).map(mkUse) : [];
        if (r)
          state.mergeContainers(r, containersB);
        usesB.set(name, u);
      }
      return u;
    };
    const addSeed = (name: string) => {
      if (S.has(name))
        return;
      S.add(name);
      const r = rec(name);
      if (r?.unsupported && !r.hist)
        throw new Guard(`${name}: the bake self-check could not reproduce it (${r.unsupported})`);
      getUses(name);
    };

    const placed = new Map<string, Map<string, string>>(); // name -> container -> ident
    // tree A's uses of a name, as `user\0folder`
    const usedAtAMemo = new Map<string, Set<string>>();
    const usedAtA = (name: string): Set<string> => {
      let m = usedAtAMemo.get(name);
      if (!m) {
        m = new Set((rec(name)?.uses ?? []).map(x => `${x.u}\u0000${x.c}`));
        usedAtAMemo.set(name, m);
      }
      return m;
    };
    // tree A's folders of a name, per ident: [folder, host]
    const foldersByIdentA = new Map<string, Map<string, Array<[string, string]>>>();
    const foldersOfIdentA = (name: string, ident: string): Array<[string, string]> => {
      let m = foldersByIdentA.get(name);
      if (!m) {
        m = new Map();
        for (const f of rec(name)?.folders ?? []) {
          let l = m.get(f.i);
          if (!l) {
            l = [];
            m.set(f.i, l);
          }
          l.push([f.f, f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``)]);
        }
        foldersByIdentA.set(name, m);
      }
      return m.get(ident) ?? [];
    };
    const oldHosts = new Map<string, Map<string, string>>();
    // tree A's folders of a name, by container
    const hostsAOf = (name: string) => {
      if (!oldHosts.has(name)) {
        const r = rec(name);
        const m = new Map<string, string>();
        for (const f of r?.folders ?? []) {
          const host = f.f.slice(0, f.f.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
          m.set(host, f.i);
        }
        oldHosts.set(name, m);
      }
      return oldHosts.get(name)!;
    };
    const hostOf = (name: string) => placed.get(name) ?? hostsAOf(name);
    // set once placement starts: from then on a container's record is only ever added, so its chain is fixed
    let chainCache: Map<string, {chain: Array<string>, ws: boolean, locs?: Array<string>}> | null = null;
    const chainOf = (c: string): Array<string> => chainInfoOf(c).chain;
    /** the chain of folders from c up, and whether c is a workspace folder */
    const chainInfoOf = (c: string): {chain: Array<string>, ws: boolean, locs?: Array<string>} => {
      const cached = chainCache?.get(c);
      if (cached !== undefined)
        return cached;
      if (chainCache) {
        // built on the parent's cached chain: every chain then holds one string object per folder, which the
        // placer's maps compare by identity
        const info = containersB.get(c);
        if (!info)
          throw new Guard(`no container record for ${c}`);
        const chain = info[0] === null ? [c] : [c, ...chainInfoOf(info[0]).chain];
        const res = {chain, ws: !!info[2], locs: info[1]};
        chainCache.set(c, res);
        return res;
      }
      const out: Array<string> = [];
      let cur: string | null = c;
      while (cur !== null) {
        out.push(cur);
        const info = containersB.get(cur);
        if (!info)
          throw new Guard(`no container record for ${cur}`);
        cur = info[0];
      }
      const res = {chain: out, ws: !!containersB.get(c)![2]};
      chainCache?.set(c, res);
      return res;
    };

    // Peer decisions for a use whose target has peers (see graph.ts `pr`): `n|j|ident`
    // where chain[j] is the first folder from the user up that holds the peer
    const depTemplates = new Map<string, Array<{name: string, descriptor: string, ident: string, pn?: Array<string>}>>();
    // folder and user of every regular use of a name, for listsDep on workspace folders (a scan of every use
    // per peer was the seeds stage's hot loop: react has ~11k uses). A uses array is only ever appended to or
    // replaced whole (usesB.set), and a use's c, u and peer never change, so the index follows the array it
    // was built from and takes in what was appended since
    const regularUseIndex = new Map<string, {arr: Array<Use>, n: number, users: Map<string, Set<string>>}>();
    const indexUse = (users: Map<string, Set<string>>, y: Use) => {
      let s = users.get(y.c);
      if (s === undefined) {
        s = new Set();
        users.set(y.c, s);
      }
      s.add(y.u);
    };
    const hasRegularUse = (p: string, c: string, u: string) => {
      const arr = getUses(p);
      let ix = regularUseIndex.get(p);
      if (ix === undefined || ix.arr !== arr || ix.n > arr.length) {
        ix = {arr, n: 0, users: new Map()};
        regularUseIndex.set(p, ix);
      }
      for (; ix.n < arr.length; ix.n++)
        if (!arr[ix.n].peer)
          indexUse(ix.users, arr[ix.n]);
      return ix.users.get(c)?.has(u) ?? false;
    };
    // usesB.set(name, to) where to's first `base` uses are some of `from`'s, in order (a filter), and the rest
    // are appended: the index of `from` moves over to `to` without the folder and user pairs no kept use has
    const replaceUses = (name: string, from: Array<Use>, to: Array<Use>, base: number) => {
      const ix = regularUseIndex.get(name);
      if (ix !== undefined && ix.arr === from && ix.n <= from.length) {
        for (; ix.n < from.length; ix.n++)
          if (!from[ix.n].peer)
            indexUse(ix.users, from[ix.n]);
        const gone: Array<Use> = [];
        let j = 0;
        for (const y of from) {
          if (j < base && to[j] === y)
            j++;
          else if (!y.peer)
            gone.push(y);
        }
        if (j === base && gone.length <= 16) {
          for (const g of gone) {
            let held = false;
            for (let k = 0; k < base && !held; k++)
              held = !to[k].peer && to[k].c === g.c && to[k].u === g.u;
            if (!held)
              ix.users.get(g.c)?.delete(g.u);
          }
          ix.arr = to;
          ix.n = base;
        } else {
          regularUseIndex.delete(name);
        }
      }
      usesB.set(name, to);
    };
    const listsDep = (c: string, u: string, p: string) => {
      // a package lists itself (its node's self dependency): a peer on its own name resolves to it, as the bake has it
      if (!containersB.get(c)?.[2] && p === nameOfIdent(u))
        return true;
      if (containersB.get(c)?.[2])
        return hasRegularUse(p, c, u);
      const tpl = depTemplates.get(u);
      if (tpl)
        return tpl.some(d => d.name === p);
      return (rec(nameOfIdent(u))?.deps[u] ?? []).includes(p);
    };
    // the peers an ident passes on, from tree A's record of its name (records are never changed)
    const passedPeers = new Map<string, Array<string> | undefined>();
    const passesThrough = (u: string, p: string) => {
      let pn = passedPeers.get(u);
      if (pn === undefined && !passedPeers.has(u)) {
        pn = rec(nameOfIdent(u))?.uses.find(y => y.i === u && y.pn)?.pn;
        passedPeers.set(u, pn);
      }
      if (pn)
        return pn.includes(p);
      // a package new at B: the peer names of its lockfile entry with the package extensions applied (not its working
      // uses, which may not be built yet when this decides)
      const e = userChanges.get(u)?.to ?? entryByResolutionB(u);
      return !!e && peersOf(e).includes(p);
    };
    // Where Yarn's first-round walk from container c meets n@ident: recorded at the bake for what A has;
    // a package new at B is met while its first user's dependencies are walked, so inside that user's window
    // (recursively for users that are new too). [first, end] or a derived (lo, hi] window; null when unknown
    // [first, end] of n@ident in Yarn's first-round walk from c, as the bake recorded it (the root's from `pref`)
    // a package's node at B or at A: each dependency name and the package it resolves to, and its peer names
    // (a changed or new package from B's lockfile, else tree A's records)
    const nodeDeps = (alias: string, ident: string, atB: boolean): {deps: Map<string, string>, peers: Array<string>} | null => {
      const tpl = atB ? depTemplates.get(ident) : undefined;
      if (tpl)
        return {deps: new Map(tpl.map(d => [d.name, d.ident])), peers: [...(peerTemplates.get(ident) ?? [])]};
      const names = rec(alias)?.deps[ident];
      if (!names)
        return null;
      const deps = new Map<string, string>();
      const peers: Array<string> = [];
      for (const dn of names) {
        const uses = rec(dn)?.uses.filter(y => y.u === ident) ?? [];
        const regular = uses.find(y => !y.peer);
        if (regular)
          deps.set(dn, regular.i);
        else if (uses.length > 0)
          peers.push(dn);
      }
      return {deps, peers};
    };
    // The bake recorded Yarn's walk from each nested container of tree A. It is that container's walk at B while
    // the folder holds the same package (a workspace folder always does). When it holds another package, the
    // walk differs only where the node's dependencies differ (Yarn orders a node's dependencies by name@range and
    // names are unique, so the order is the names'): a dependency D that resolves differently is walked as D at
    // B instead of D at A. A key keeps its recorded order unless A first met it inside D's walk at A, or D at B
    // can reach it (its packages, and any name it touches as a peer). Other changes (peers, a missing record) make
    // the whole recorded walk unusable.
    const walkInfo = new Map<string, {why: string, keeps: ((n: string, i: string) => boolean) | null} | null>();
    const walkAt = (c: string): {why: string, keeps: ((n: string, i: string) => boolean) | null} | null => {
      if (c === `` || containersB.get(c)?.[2])
        return null;
      const alias = aliasOfContainer(c);
      if (alias === null)
        return null;
      const host = c.slice(0, c.lastIndexOf(`node_modules/`)).replace(/\/$/, ``);
      const atA = rec(alias)?.folders.find(f => f.f === c)?.i ?? null;
      const atB = hostOf(alias).get(host) ?? null;
      if (atA === atB)
        return null;
      const memoKey = `${c}\0${atA}\0${atB}`;
      if (walkInfo.has(memoKey))
        return walkInfo.get(memoKey)!;
      const why = `${c} holds ${atB ?? `nothing`} at B and ${atA ?? `nothing`} at A`;
      let out: {why: string, keeps: ((n: string, i: string) => boolean) | null} = {why, keeps: null};
      const na = atA !== null ? nodeDeps(alias, atA, false) : null;
      const nb = atB !== null ? nodeDeps(alias, atB, true) : null;
      if (na && nb && JSON.stringify([...na.peers].sort()) === JSON.stringify([...nb.peers].sort())) {
        const changedDeps = [...new Set([...na.deps.keys(), ...nb.deps.keys()])].filter(dn => na.deps.get(dn) !== nb.deps.get(dn));
        // A's windows of the changed dependencies' own walks from c, [first, end)
        const windowsA: Array<[number, number]> = [];
        let ok = true;
        for (const dn of changedDeps) {
          const ia = na.deps.get(dn);
          if (ia === undefined)
            continue;
          const t = (rec(dn)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === ia);
          // A's walk from c never met it: the root's pass had taken it out of c, nothing of it was walked there
          if (!Array.isArray(t))
            continue;
          // a key only touched there (walked before) has no walk of its own at c
          if (t[2] >= 0)
            windowsA.push([t[1], t[2]]);
        }
        // what the changed dependencies reach at B
        const reachIdents = new Set<string>();
        const reachPeerNames = new Set<string>();
        const queue: Array<[string, string]> = [];
        for (const dn of changedDeps) {
          const ib = nb.deps.get(dn);
          // the root holding it at B takes it out of c in the root's pass, before the walk from c
          if (ib !== undefined && hostOf(dn).get(``) !== ib)
            queue.push([dn, ib]);
        }
        while (ok && queue.length > 0) {
          const [dn, i] = queue.pop()!;
          if (reachIdents.has(i))
            continue;
          reachIdents.add(i);
          if (reachIdents.size > 20000) {
            ok = false;
            break;
          }
          const d = nodeDeps(dn, i, true);
          if (!d) {
            ok = false;
            break;
          }
          for (const p of d.peers)
            reachPeerNames.add(p);
          for (const [n2, i2] of d.deps)
            if (!reachIdents.has(i2))
              queue.push([n2, i2]);
        }
        if (ok) {
          const recordedAt = (n: string, i: string) => (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === i) as [string, number, number] | undefined;
          out = {
            why: `${why}, whose dependency ${changedDeps.join(`, `)} differs`,
            keeps: (n: string, i: string) => {
              if (reachIdents.has(i) || reachPeerNames.has(n))
                return false;
              const t = recordedAt(n, i);
              if (!t)
                return false;
              return !windowsA.some(([f, e]) => t[1] >= f && t[1] < e);
            },
          };
        }
      }
      walkInfo.set(memoKey, out);
      return out;
    };
    const walkChanged = (c: string): string | null => walkAt(c)?.why ?? null;
    // A workspace folder always holds the same package (walkAt), but Yarn's walk from it runs after the root's pass,
    // which takes out of it whatever the root holds by then. When the root's folder of a name changes, a package of
    // that name the root took out at A can stay inside the workspace at B (its ident was the root's at A), or one
    // that stayed can be taken out: the walk from the workspace then meets that package's subtree at another point
    // (post-office at 0928-00+1h: the root's @formatjs/intl goes 2.10.15 -> 3.1.8, post-office keeps its own 2.10.15
    // and the walk meets @formatjs/icu-skeleton-parser 1.8.8 through it, which decides the tie with 1.3.6). What
    // such a package reaches (and the names it touches as peers) is stale there unless A's walk met it before the
    // package's own position (recorded where A's walk touched it, else its first user's; a direct dependency of the
    // workspace comes first of all). An ident bump of a package the root takes on both sides is not one.
    const wsWalkInfo = new Map<string, {why: string, stale: (n: string, i: string) => boolean} | null>();
    const wsWalkAt = (c: string): {why: string, stale: (n: string, i: string) => boolean} | null => {
      const diff: Array<[string, string, number]> = [];
      for (const n of S) {
        const hA = hostsAOf(n);
        const hB = hostOf(n);
        const rootA = hA.get(``);
        const rootB = hB.get(``);
        if (rootA === rootB)
          continue;
        const inside = (k: string) => k === c || k.startsWith(`${c}/`);
        const here = new Set<string>();
        for (const [k, i] of hB)
          if (inside(k) && i === rootA && hA.get(k) !== i)
            here.add(JSON.stringify([n, i, 1]));
        for (const [k, i] of hA)
          if (inside(k) && i === rootB && hB.get(k) !== i)
            here.add(JSON.stringify([n, i, 0]));
        for (const h of here)
          diff.push(JSON.parse(h));
      }
      if (diff.length === 0)
        return null;
      diff.sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
      const memoKey = `${c}\u0000${JSON.stringify(diff)}`;
      if (wsWalkInfo.has(memoKey))
        return wsWalkInfo.get(memoKey)!;
      const why = `the root's folder of ${[...new Set(diff.map(d => d[0]))].join(`, `)} changes, and with it what the root's pass leaves inside the workspace ${c}`;
      const recordedAt = (n: string, i: string) => (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === i) as [string, number, number] | undefined;
      const from = new Map<string, number>();
      const fromPeer = new Map<string, number>();
      const own = new Set<string>();
      const lower = (m: Map<string, number>, k: string, v: number) => {
        if (!(m.get(k)! <= v))
          m.set(k, v);
      };
      let ok = true;
      for (const [n, i, side] of diff) {
        own.add(`${n}\u0000${i}`);
        const mine = recordedAt(n, i);
        let point = mine ? mine[1] : Number.MAX_SAFE_INTEGER;
        if (!mine && side === 1) {
          for (const x of getUses(n)) {
            if (x.peer || x.i !== i || !(x.c === c || x.c.startsWith(`${c}/`)))
              continue;
            const ua = aliasOfContainer(x.c);
            const t = x.c === c || ua === null ? undefined : recordedAt(ua, x.u);
            point = Math.min(point, t ? t[1] : -1);
          }
        }
        if (point === Number.MAX_SAFE_INTEGER)
          point = -1;
        const queue: Array<[string, string]> = [[n, i]];
        const seen = new Set<string>();
        while (ok && queue.length > 0) {
          const [dn, di] = queue.pop()!;
          if (seen.has(di))
            continue;
          seen.add(di);
          lower(from, di, point);
          if (seen.size > 20000) {
            ok = false;
            break;
          }
          let d = nodeDeps(dn, di, side === 1);
          // a package with no dependencies has no record of them: a leaf, with the peer names its uses show
          if (!d) {
            const y = getUses(dn).find(z => !z.peer && z.i === di);
            if (y)
              d = {deps: new Map(), peers: y.pn ?? []};
          }
          if (!d) {
            ok = false;
            break;
          }
          for (const pn of d.peers)
            lower(fromPeer, pn, point);
          for (const [n2, i2] of d.deps)
            if (!seen.has(i2))
              queue.push([n2, i2]);
        }
      }
      const out = {
        why,
        stale: (n: string, i: string) => {
          if (!ok)
            return true;
          const f = Math.min(from.get(i) ?? Number.MAX_SAFE_INTEGER, fromPeer.get(n) ?? Number.MAX_SAFE_INTEGER);
          if (f === Number.MAX_SAFE_INTEGER)
            return false;
          const t = recordedAt(n, i);
          if (t === undefined)
            return true;
          // the package itself is met at its recorded position on both sides
          return !(t[1] < f || (t[1] === f && own.has(`${n}\u0000${i}`)));
        },
      };
      wsWalkInfo.set(memoKey, out);
      return out;
    };
    const walkStale = (c: string, n: string, i: string): string | null => {
      if (c === `` || !containersB.get(c)?.[2])
        return null;
      const w = wsWalkAt(c);
      return w !== null && w.stale(n, i) ? w.why : null;
    };
    const walkKeeps = (c: string, n: string, i: string): boolean => {
      const w = walkAt(c);
      return w === null || (w.keeps !== null && w.keeps(n, i));
    };
    const recordedPos = (c: string, n: string, ident: string): [number, number] | null => {
      if (c !== `` && !walkKeeps(c, n, ident))
        return null;
      if (c === ``) {
        const p = rec(n)?.pref?.[ident] as Array<number> | undefined;
        return p && p.length >= 5 && p[4] >= 0 ? [p[0], p[4]] : null;
      }
      const t = (rec(n)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === ident);
      return Array.isArray(t) ? [t[1], t[2]] : null;
    };
    const directDepWindow = (c: string, n: string): [number, number] | null => {
      if (!containersB.get(c)?.[2])
        return null;
      const m = c === `` ? rootManifestB : productManifest(c);
      if (!m)
        return null;
      // Yarn's walk order (WorkspaceResolver, Configuration.normalizePackage): dependencies (optional ones
      // among them) and devDependencies merged, devDependencies winning, sorted by `name@range` in code
      // units, the range normalised to `npm:` when it is a semver range or a tag
      const {semverUtils} = require(`@yarnpkg/core`);
      const orderOf = (manifest: any) => {
        const ranges = new Map<string, string>();
        for (const field of [`dependencies`, `optionalDependencies`, `devDependencies`])
          for (const [name, range] of Object.entries<any>(manifest?.[field] ?? {}))
            if (typeof range === `string`)
              ranges.set(name, range);
        const keyOf = (name: string) => {
          const range = ranges.get(name)!;
          return `${name}@${semverUtils.validRange(range) || /^(?!v)[a-z0-9._-]+$/i.test(range) ? `npm:${range}` : range}`;
        };
        return [...ranges.keys()].map(name => [name, keyOf(name)] as [string, string]);
      };
      const byKey = (x: [string, string], y: [string, string]) => x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0;
      const order = orderOf(m).sort(byKey).map(([name]) => name);
      const k = order.indexOf(n);
      if (k < 0)
        return null;
      // tree A's walk from c, in A's order: [first, end) of the key c's own dependency used there (`end` is the
      // key count when its walk finished); null when the bake has no position for it
      const manifestFile = c === `` ? `package.json` : `${c}/package.json`;
      const mA = manifests.has(manifestFile) ? manifests.get(manifestFile)!.a : m;
      const posAtA = (name: string): [number, number] | null => {
        const use = rec(name)?.uses.find(y => y.c === c && !y.peer);
        if (!use)
          return null;
        if (c === ``) {
          const p = rec(name)?.pref?.[use.i] as Array<number> | undefined;
          return p && p.length >= 5 ? [p[0], p[4]] : null;
        }
        const t = (rec(name)?.nested?.[c] as Array<string | [string, number, number]> | undefined)?.find(x => Array.isArray(x) && x[0] === use.i);
        return Array.isArray(t) ? [t[1], t[2]] : null;
      };
      // X (n, new at B) is visited after every earlier dependency's walk is over: after the last key of each
      // (its end - 1). A key with no end was never walked from c (graph.ts sets the end of every key walked there):
      // that dependency was hoisted above c before c's walk, so c no longer lists it, and its first is a touch
      // elsewhere (as a peer, say) that says nothing of where X comes (1116-00+6h-rev: adminhub's babel-jest,
      // touched at 360 only, put B's new execa 5.0.0 after lint-staged's walk, so its human-signals lost the tie)
      let lo = -1;
      for (let j = 0; j < k; j++) {
        const t = posAtA(order[j]);
        if (t && t[1] >= 0)
          lo = Math.max(lo, t[1] - 1);
      }
      // and before a later dependency N's key, when A met that key at N's own visit: no earlier dependency of
      // A's order (every one with a position) touched it first, so its first is not below their ends
      const orderA = orderOf(mA).filter(([name]) => name !== n).sort(byKey).map(([name]) => name);
      let hi = Number.MAX_SAFE_INTEGER;
      let endBefore = -1;
      // what B's walk from c can meet inside the walks of dependencies A's walk did not walk from c (below)
      const reachB = new Set<string>();
      const reachPeerNamesB = new Set<string>();
      for (const name of orderA) {
        const t = posAtA(name);
        // a dependency A's walk has no position for, or never walked from c (no end, above): the root's pass had
        // taken it out of c before c's walk, so it is neither a direct visit nor a walk before the next one. That
        // holds at B while c's use of it resolves to the same package and c holds none of it (a workspace's link at
        // the root, say: 1116-00+6h-rev). Otherwise B's walk from c may walk it: a later key stays a direct visit
        // only where that walk cannot reach it (its packages, and any name it touches as a peer; 1116-00+12h-rev's
        // @types/fetch-mock)
        if (t === null || t[1] < 0) {
          if (t === null && !rec(name))
            continue;
          const ua = rec(name)?.uses.find(y => y.c === c && !y.peer)?.i;
          const ub = getUses(name).find(y => y.c === c && !y.peer)?.i;
          if (ua !== undefined && ua === ub && !hostOf(name).has(c))
            continue;
          if (ub === undefined && !hostOf(name).has(c))
            continue;
          if (ub === undefined)
            break;
          const queue: Array<[string, string]> = [[name, ub]];
          let ok = true;
          while (ok && queue.length > 0) {
            const [dn, i] = queue.pop()!;
            if (reachB.has(i))
              continue;
            reachB.add(i);
            if (reachB.size > 20000) {
              ok = false;
              break;
            }
            const d = nodeDeps(dn, i, true);
            if (!d) {
              ok = false;
              break;
            }
            for (const p of d.peers)
              reachPeerNamesB.add(p);
            for (const [n2, i2] of d.deps)
              if (!reachB.has(i2))
                queue.push([n2, i2]);
          }
          if (!ok)
            break;
          continue;
        }
        if (reachB.size > 0) {
          const ui = rec(name)?.uses.find(y => y.c === c && !y.peer)?.i;
          if (ui === undefined || reachB.has(ui) || reachPeerNamesB.has(name))
            break;
        }
        if (order.indexOf(name) > k && t[0] >= endBefore) {
          hi = t[0] - 0.5;
          break;
        }
        endBefore = Math.max(endBefore, t[1]);
      }
      // a workspace node lists its own dependencies first and its inner workspaces after them
      // (buildNodeModulesTree), so the walk of every direct dependency ends before the first
      // inner workspace's walk starts
      if (hi === Number.MAX_SAFE_INTEGER) {
        const w = firstInnerWorkspaceAt(c);
        if (w !== null)
          hi = w - 0.5;
      }
      // an empty or inverted window means the neighbours are not where this order says: unknown
      if (lo >= hi)
        return null;
      return [lo, hi];
    };
    // the earliest recorded position, in Yarn's walk from workspace container c, of a workspace
    // directly inside it (nearest enclosing workspace is c) that exists at B; null when none is recorded
    const innerWsFirst = new Map<string, number | null>();
    const firstInnerWorkspaceAt = (c: string): number | null => {
      if (innerWsFirst.has(c))
        return innerWsFirst.get(c)!;
      let best: number | null = null;
      for (const [p, {name}] of wsAtB) {
        if (p === c || p === `` || (c !== `` && !p.startsWith(`${c}/`)))
          continue;
        let q = p;
        let parent: string | null = null;
        while (parent === null) {
          const k = q.lastIndexOf(`/`);
          q = k < 0 ? `` : q.slice(0, k);
          if (q === `` || wsAtB.has(q))
            parent = q;
        }
        if (parent !== c)
          continue;
        const n = `${name}$wsroot$`;
        const pos = recordedPos(c, n, `${n}@workspace:${p}`);
        if (pos !== null && (best === null || pos[0] < best))
          best = pos[0];
      }
      innerWsFirst.set(c, best);
      return best;
    };
    // A dependency new at B of a package whose walk from c tree A recorded: Yarn walks a package's dependencies in
    // its lockfile order (Configuration.normalizePackage: sorted by `name@range`), each one's subtree before the
    // next, so the new one is met after the earlier dependencies' walks and before the first later one A's walk met
    // at this package's own visit. A dependency A's walk did not meet there was not below c then (hoisted above);
    // if it is below c at B its walk is unknown (null). Null too when sorting by name alone would order them
    // otherwise, or when the package's dependencies are not in B's lockfile.
    const packageDepWindow = (c: string, y: Use, alias: string, n: string): [number, number] | null => {
      const own = recordedPos(c, alias, y.u);
      if (own === null || own[1] < 0)
        return null;
      const entry = entryByResolutionB(y.u);
      if (!entry || !(n in entry.dependencies))
        return null;
      const keyed = Object.entries(entry.dependencies).map(([dn, r]) => [dn, `${dn}@${r}`] as [string, string]);
      const order = [...keyed].sort((x, z) => x[1] < z[1] ? -1 : x[1] > z[1] ? 1 : 0).map(x => x[0]);
      const byName = [...keyed].sort((x, z) => x[0] < z[0] ? -1 : x[0] > z[0] ? 1 : 0).map(x => x[0]);
      const k = order.indexOf(n);
      if (byName.indexOf(n) !== k || order.slice(0, k).some(x => byName.indexOf(x) > k))
        return null;
      const posAtA = (dn: string): [number, number] | null => {
        const u = rec(dn)?.uses.find(z => z.c === y.c && z.u === y.u && !z.peer);
        return u ? recordedPos(c, dn, u.i) : null;
      };
      const yChain = chainOf(y.c);
      const ci = yChain.indexOf(c);
      const staysAbove = (dn: string) => {
        const h = hostOf(dn);
        for (let j = 0; j < yChain.length; j++)
          if (h.has(yChain[j]))
            return j > ci;
        return false;
      };
      let lo = own[0];
      for (let j = 0; j < k; j++) {
        const t = posAtA(order[j]);
        if (t)
          lo = Math.max(lo, t[1] >= 0 ? t[1] - 1 : t[0]);
        else if (!staysAbove(order[j]))
          return null;
      }
      let hi = own[1];
      let endBefore = -1;
      for (let j = 0; j < order.length; j++) {
        if (j === k)
          continue;
        const t = posAtA(order[j]);
        if (t === null)
          continue;
        if (j > k && t[0] > own[0] && t[0] >= endBefore) {
          hi = Math.min(hi, t[0] - 0.5);
          break;
        }
        endBefore = Math.max(endBefore, t[1] >= 0 ? t[1] : t[0] + 1);
      }
      return lo < hi ? [lo, hi] : null;
    };
    const walkMemo = new Map<string, [number, number] | null>();
    const walkPos = (c: string, n: string, ident: string, depth: number): [number, number] | null => {
      const key = `${c}\0${n}\0${ident}`;
      if (walkMemo.has(key))
        return walkMemo.get(key)!;
      walkMemo.set(key, null);
      let out = recordedPos(c, n, ident);
      if (out === null && depth < 8) {
        let unknown = false;
        for (const y of getUses(n)) {
          if (y.peer || y.i !== ident)
            continue;
          if (y.c === c) {
            // a direct dependency of a workspace root is walked in the workspace's dependency order
            // (dependencies, then devDependencies): after the previous one's walk, before the next one
            const w = directDepWindow(c, n);
            if (w === null) {
              unknown = true;
              break;
            }
            if (out === null || w[0] < out[0])
              out = w;
            continue;
          }
          if (!(c === `` ? y.c !== `` : y.c.startsWith(`${c}/`)))
            continue;
          // a workspace user is its `$wsroot$` node in the walk
          const alias = y.u.includes(`$wsroot$@`) ? nameOfIdent(y.u) : aliasOfContainer(y.c);
          let p = alias === null ? null : walkPos(c, alias, y.u, depth + 1);
          // within a package A's walk recorded: between its dependencies
          if (p !== null && alias !== null && !y.u.includes(`$wsroot$@`) && !containersB.get(y.c)?.[2]) {
            const w = packageDepWindow(c, y, alias, n);
            if (w !== null)
              p = w;
          }
          if (p === null || p[1] < 0) {
            unknown = true;
            break;
          }
          if (out === null || p[0] < out[0])
            out = p;
        }
        if (unknown)
          out = null;
      }
      walkMemo.set(key, out);
      return out;
    };
    // name -> names whose uses read its folders for a peer decision: placed again when it moves
    const peerUsers = new Map<string, Set<string>>();
    // graph.ts writes `t` (the user passes the peer on) only where the peer is provided to the user (its node has
    // it as a dependency, so a peer use of it in that folder); a declared peer nobody provides is `-`, `n|-1|-`:
    // hoist.ts has nothing to compare. For a user tree A has in that folder, unchanged, its peer uses say which
    const peerUseIndex = new Map<string, {arr: Array<Use>, n: number, users: Map<string, Set<string>>}>();
    const hasPeerUse = (p: string, c: string, u: string) => {
      const arr = getUses(p);
      let ix = peerUseIndex.get(p);
      if (ix === undefined || ix.arr !== arr || ix.n > arr.length) {
        ix = {arr, n: 0, users: new Map()};
        peerUseIndex.set(p, ix);
      }
      for (; ix.n < arr.length; ix.n++)
        if (arr[ix.n].peer)
          indexUse(ix.users, arr[ix.n]);
      return ix.users.get(c)?.has(u) ?? false;
    };
    // focused: the names whose peer decisions read a peer use of p (user u in folder c) through unprovidedPeer, and
    // the answer they got. A use of an unchanged user that left its folder in an earlier round and is back loses its
    // peer uses until the peer's name is placed again (they are rebuilt from templates then), so a decision made in
    // between reads `n|-1|-` where tree A, and B, have the peer passed on; when the peer use comes back the
    // decision is made again (@swc-node/register in @post-office/message-template-contracts, re-versioned at B:
    // @atlassian/vindicated below it is placed one round after the package, the register a round later, and
    // @swc-node/core was placed before @swc/core rebuilt the register's peer use, so it went to the root)
    const peerUseWatch = new Map<string, Map<string, {c: string, u: string, had: boolean, names: Set<string>}>>();
    const unprovidedPeer = (c: string, u: string, p: string, forName?: string) => {
      if (userChanges.has(u))
        return false;
      const alias = aliasOfContainer(c);
      if (alias === null || !foldersOfIdentA(alias, u).some(([f]) => f === c))
        return false;
      const had = hasPeerUse(p, c, u);
      if (focusA && forName !== undefined) {
        let m = peerUseWatch.get(p);
        if (!m)
          peerUseWatch.set(p, m = new Map());
        const key = `${c}\u0000${u}`;
        let w = m.get(key);
        if (!w)
          m.set(key, w = {c, u, had, names: new Set()});
        w.had = had;
        w.names.add(forName);
      }
      if (had)
        return false;
      ruleHit(`peer-unprovided-not-passed`, p);
      return true;
    };
    // A folder holds a name through its package's own node too: a package that depends on itself under its own name
    // (a self reference, `self` use) while its folder carries another name (webpack under `webpack-5`). graph.ts
    // holdsAt counts that slot as the name's holder, though it makes no folder: a peer on that name resolves to the
    // package itself there (terser-webpack-plugin 5 under studio's webpack-5, 0814-00+c428)
    const holdsAtB = (hosts: Map<string, string>, c: string, p: string) => {
      const h = hosts.get(c);
      if (h !== undefined)
        return h;
      if (containersB.get(c)?.[2])
        return undefined;
      const self = ((usesB.get(p) ?? rec(p)?.uses ?? []) as Array<Use>).find(y => y.self && !y.peer && y.c === c)?.i;
      if (self !== undefined)
        ruleHit(`peer-self-held`, p);
      return self;
    };
    const peerSpecFor = (c: string, u: string, pn: Array<string>, forName?: string) => {
      const pr: Record<string, string> = {};
      for (const p of pn) {
        // a peer that is still to be placed: decide from its folders now, decide again once it moves
        if (forName !== undefined) {
          let w = peerUsers.get(p);
          if (!w) {
            w = new Set();
            peerUsers.set(p, w);
          }
          w.add(forName);
        }
        if (!containersB.get(c)?.[2] && passesThrough(u, p) && unprovidedPeer(c, u, p, forName)) {
          pr[p] = `n|-1|-`;
          continue;
        }
        if (!containersB.get(c)?.[2] && passesThrough(u, p)) {
          // defer to the first folder up whose package does not pass the peer on either
          const chain = chainOf(c);
          const hosts = hostOf(p);
          pr[p] = `t|-1|-`;
          for (let j = 1; j < chain.length; j++) {
            const info = containersB.get(chain[j])!;
            const ident = info[2] ? null : devirt(info[1][0] ?? ``);
            if (ident !== null && passesThrough(ident, p) && !unprovidedPeer(chain[j], ident, p, forName))
              continue;
            const h = holdsAtB(hosts, chain[j], p);
            // as the bake writes it (graph.ts): the folder that does not pass the peer on, holding it or not
            pr[p] = `t|${j}|${h ?? `-`}`;
            break;
          }
          continue;
        }
        if (!listsDep(c, u, p)) {
          pr[p] = `n|-1|-`;
          continue;
        }
        const chain = chainOf(c);
        const hosts = hostOf(p);
        pr[p] = `n|-1|-`;
        for (let j = 0; j < chain.length; j++) {
          const h = holdsAtB(hosts, chain[j], p);
          if (h) {
            pr[p] = `n|${j}|${h}`;
            break;
          }
        }
      }
      return pr;
    };
    // A use's record of how far tree A's peer check passed (`ph`) is about to go: `peer`, one of its target's peers,
    // moved where the check sees it. Where the record lies above the folder that decides the peer (a `t` decision,
    // tree A's or the one made again here: the first folder up that does not pass the peer on), and at A that folder
    // held another ident of the peer than the folder the target landed in, the folder chain cannot explain tree A's
    // pass: hoist.ts checks a shared node's peers along the first path it walks to it, and the bake's record of the
    // decision comes from the first node merged into the folder (adminhub g1116-12+6h-admi: post-office's
    // @apollo/client instance, also reached through workspaces that list it as `root:*` and not graphql; Yarn
    // hoists its graphql-tag to the root past post-office's graphql 16.12.0, tree A records `n|-1|-` and the
    // decision made again from the folder chain is post-office's). Without the record the placer checks along the
    // folder chain and refuses what Yarn lets through: stop
    const stopIfPassedPastOther = (x: Use, name: string, peer: string, specs: Array<string | undefined>) => {
      if (x.ph === undefined)
        return;
      const chain = chainOf(x.c);
      const top = chain.indexOf(x.ph);
      if (top < 0)
        return;
      const hostsA = hostsAOf(peer);
      for (const spec of specs) {
        if (spec === undefined)
          continue;
        const [kind, js] = spec.split(`|`);
        const j = Number(js);
        if (kind !== `t` || j < 0 || top <= j)
          continue;
        const held = hostsA.get(chain[j]);
        const atTop = hostsA.get(chain[top]);
        if (held !== undefined && atTop !== held) {
          throw new Guard(`${name}: tree A's peer check of ${x.u} at ${x.c || `<root>`} (${peer}) passed up to ${x.ph || `<root>`}, past ${chain[j] || `<root>`}'s ${held} (${atTop ?? `none`} there), and ${peer} moves`);
        }
      }
    };
    const peersOfIdent = (name: string, ident: string, entry: LockEntry | null) => {
      const known = getUses(name).find(y => y.i === ident && !y.peer);
      if (known)
        return known.pn ?? [];
      return entry ? peersOf(entry) : [];
    };
    // The peer names of the package in a folder, provided or not (hoist.ts "cannot shadow peer"): those of a
    // use that resolves to its ident, else its lockfile entry at B
    const peerNamesMemo = new Map<string, Array<string> | undefined>();
    const peerNamesOfContainer = (c: string) => {
      const info = containersB.get(c);
      const alias = aliasOfContainer(c);
      if (!info || info[2] || alias === null || info[1].length === 0)
        return undefined;
      const ident = devirt(info[1][0]);
      const key = `${alias}\u0000${ident}`;
      if (peerNamesMemo.has(key))
        return peerNamesMemo.get(key);
      // a use of the ident without `pn` means a package without peers
      const known = getUses(alias).find(y => y.i === ident && !y.peer) ?? rec(alias)?.uses.find(y => y.i === ident && !y.peer);
      let out = known?.pn;
      if (!known) {
        const e = entryByResolutionB(ident);
        if (e) {
          const pn = peersOf(e);
          out = pn.length > 0 ? pn : undefined;
        }
      }
      peerNamesMemo.set(key, out);
      return out;
    };
    // `oldEntry`: the use was given `use.i` just now (a retarget or re-resolution) and still carries the peer names
    // of its old target, so it is never its own source. With no other use of the new ident, those old names stand
    // only while the declared peers are the same (they are the bake's, which Yarn may have cut down); otherwise the
    // new entry's: @monaco-editor/loader 1.4.0 peers on monaco-editor, 1.7.0 has no peers (1004-12+24h, 1005-00)
    const withPeers = (use: Use, name: string, entry: LockEntry | null, oldEntry?: LockEntry | null) => {
      let pn: Array<string>;
      if (oldEntry === undefined) {
        pn = peersOfIdent(name, use.i, entry);
      } else {
        const other = getUses(name).find(y => y !== use && y.i === use.i && !y.peer);
        const fresh = entry ? peersOf(entry) : [];
        if (other)
          pn = other.pn ?? [];
        else if (oldEntry !== null && entry !== null && JSON.stringify(peersOf(oldEntry)) === JSON.stringify(fresh))
          pn = use.pn ?? [];
        else
          pn = fresh;
      }
      if (pn.length > 0) {
        use.pn = pn;
        use.pr = peerSpecFor(use.c, use.u, pn, name);
      } else {
        use.pn = undefined;
        use.pr = undefined;
      }
      return use;
    };
    // Unchanged packages whose peer uses of some names are built again from the peer decisions of the uses
    // resolving to their folders, as a changed package's are (peerIdentsAt): ident -> peer names
    const peerRefresh = new Map<string, Set<string>>();
    // A user's own dependency on `p` changed (a workspace's manifest edit, or its `root:` follow): Yarn resolves the
    // peer `p` of each package the user depends on from the user's own dependency (Project.ts
    // resolvePeerDependencies), and hoist.ts counts that package as a peer dependent of what it gets
    // (buildPreferenceMap). The packages are unchanged, so their peer uses would stay as tree A has them: their
    // peer decisions on `p` are made again, and their peer uses of `p` follow (0723-00+c2: confluence drops
    // @swc/core 1.15.32, the peer use of its terser-webpack-plugin goes, and the root's @swc/core flips to 1.11.22;
    // 0804-12+c309: confluence takes 1.15.47, and the peer use moves to it)
    const providerChanged = (c: string, u: string, p: string) => {
      // what the user gave in tree A and gives at B: its own dependency's ident, `-` for none (the same: nothing
      // changes for the packages it depends on)
      const gave = (rec(p)?.uses ?? []).find(y => !y.peer && y.c === c && y.u === u)?.i ?? `-`;
      const gives = getUses(p).find(y => !y.peer && y.c === c && y.u === u)?.i ?? `-`;
      if (gave === gives)
        return;
      // the user's dependencies (its workspace entry at B lists them) with a peer use of `p` in tree A; when the
      // user did not depend on `p` in tree A, those whose lockfile entries at B declare it. Else every name with a
      // peer use of `p` in tree A
      const peerUsersA = new Set<string>();
      for (const y of getUses(p)) {
        if (!y.peer)
          continue;
        const m = aliasOfContainer(y.c);
        if (m !== null && m !== p)
          peerUsersA.add(m);
      }
      const names = new Set<string>();
      const own = containersB.get(c)?.[2] ? extend(indexB.entryByKey(u.replace(`$wsroot$@`, `@`))) : null;
      if (own) {
        const added = gave === `-`;
        for (const [m, range] of Object.entries(own.dependencies)) {
          if (m === p)
            continue;
          if (peerUsersA.has(m)) {
            names.add(m);
          } else if (added) {
            const e = lookupB(descriptorFor(c, m, range, u));
            if (e && peersOf(e).includes(p))
              names.add(m);
          }
        }
      } else {
        for (const m of peerUsersA)
          names.add(m);
      }
      for (const m of names) {
        if (!hasRegularUse(m, c, u))
          continue;
        for (const z of getUses(m)) {
          if (z.peer || z.c !== c || z.u !== u || !z.pn?.includes(p))
            continue;
          if (!containersB.get(c)?.[2] && passesThrough(u, p))
            throw new Guard(`${z.i} under ${c || `<root>`}: its user passes its peer ${p} on, and the user's own dependency on it changes`);
          // the instance gets what tree A's decision says it got (a workspace that lists the peer it already
          // took from its parent, as the same version): nothing changes
          if ((z.pr?.[p]?.split(`|`)[2] ?? `-`) === gives)
            continue;
          // (not registered as a decider of `p`: once `p` moves, the peer use this rebuilds below a moved folder
          // has `m` decide again, as for any unchanged package)
          const before = z.pr?.[p];
          z.pr = peerSpecFor(z.c, z.u, z.pn);
          let s = peerRefresh.get(z.i);
          if (!s) {
            s = new Set();
            peerRefresh.set(z.i, s);
          }
          s.add(p);
          ruleHit(`peer-follows-provider`, p);
          if (z.pr[p] !== before)
            addSeed(m);
        }
      }
    };

    // focused: a workspace that stops being cleared links to itself again, as an added workspace does (its own name
    // used from its folder, placed like any use: Yarn hoists it to the root unless something holds the name)
    for (const [wsPath, name] of selfRefGained) {
      const ws = state.get<StateWorkspaceRecord>(`\u0000ws:${wsPath}`);
      if (!ws)
        throw new Guard(`workspace ${wsPath} is not in the state file`);
      if (otherCopiesOfName(name, `${name}@workspace:${wsPath || `.`}`))
        throw new Guard(`focus: ${wsPath} links to itself at B, and tree A holds other packages named ${name}`);
      for (const [c, info] of Object.entries(ws.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
      const self = `${name}@workspace:${wsPath || `.`}`;
      addSeed(name);
      const uses = getUses(name);
      if (!uses.some(x => !x.peer && x.c === wsPath && x.u === ws.ident && x.i === self))
        uses.push(mkUse({c: wsPath, u: ws.ident, i: self, p: 1, soft: 1}));
      noteUser(ws.ident);
    }

    // Workspace manifest edits
    for (const [wsPath, changes] of wsChanges) {
      const ws = state.get<StateWorkspaceRecord>(`\u0000ws:${wsPath}`);
      if (!ws)
        throw new Guard(`workspace ${wsPath} is not in the state file`);
      for (const [c, info] of Object.entries(ws.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
      for (const [name, {to}] of changes) {
        addSeed(name);
        const uses = getUses(name);
        const kept = uses.filter(x => !(x.c === wsPath && x.u === ws.ident && !x.peer));
        const keptBase = kept.length;
        let removed = uses.length - kept.length;
        if (to !== null) {
          const descriptor = descriptorFor(wsPath, name, to, ws.ident);
          const entry = lookupB(descriptor);
          if (!entry)
            throw new Guard(`${descriptor} is not in the lockfile at HEAD`);
          const isWs = isWorkspaceEntry(entry);
          const known = isWs || (rec(name)?.folders ?? []).some(f => devirt(f.loc) === entry.resolution) || (rec(name)?.uses ?? []).some(x => x.i === entry.resolution);
          if (!known)
            checkSupportedEntry(entry);
          const use: Use = mkUse({c: wsPath, u: ws.ident, i: entry.resolution, p: 1, r: descriptor});
          if (isWs || isSoftEntry(entry))
            use.soft = 1;
          if (to.startsWith(`root:`))
            use.root = 1;
          kept.push(isWs ? use : withPeers(use, name, entry));
          noteUser(ws.ident);
          if (!known && !userChanges.has(entry.resolution))
            userChanges.set(entry.resolution, {from: null, to: entry});
          removed--;
        }
        replaceUses(name, uses, kept, keptBase);
        noteUser(ws.ident);
        providerChanged(wsPath, ws.ident, name);
      }
    }

    // Workspaces removed (or moved away, or renamed): their uses go; the folders they held are
    // removed by placement like any other
    const manifestAt = (p: string, side: `a` | `b`) => manifests.get(p === `` ? `package.json` : `${p}/package.json`)?.[side] ?? null;
    const mergedDeps = workspaceDeps;
    for (const w of wsRemoved) {
      ruleHit(`ws-removed`, w.path || `<root>`);
      const recW = wsRecordAt(w.path)!;
      const ma = manifestAt(w.path, `a`);
      if (ma === null)
        throw new Guard(`${w.path}: removed workspace without its manifest at A`);
      // its links go with their .bin entries (the .bin plan drops links into removed folders); nothing to run
      for (const name of new Set([...mergedDeps(ma).keys(), w.name])) {
        addSeed(name);
        const from = getUses(name);
        const to = from.filter(x => x.u !== recW.ident);
        replaceUses(name, from, to, to.length);
      }
      for (const [c, info] of Object.entries(recW.containers))
        if (!containersB.has(c))
          containersB.set(c, info);
    }
    // Workspaces added (or moved here, or renamed): a container under the nearest workspace folder
    // above, a use per dependency and one of its own name (Yarn links each workspace into the root)
    const addedPaths = new Set(wsAdded.map(w => w.path));
    // an added workspace's dependencies (name, ident), for Yarn's walk at B
    const addedWsDeps = new Map<string, Array<{name: string, ident: string}>>();
    const removedPaths = new Set(wsRemoved.map(w => w.path));
    const isWsB = (p: string) => p === `` || addedPaths.has(p) || (!removedPaths.has(p) && !!wsRecordAt(p));
    for (const w of wsAdded) {
      ruleHit(`ws-added`, w.path || `<root>`);
      const mb = manifestAt(w.path, `b`);
      if (mb === null)
        throw new Guard(`${w.path}: added workspace without its manifest at B`);
      // its bins come with its links (the .bin plan reads the manifest); Yarn builds a new workspace, so its
      // install scripts run too, alongside the others
      {
        const scripts = [`preinstall`, `install`, `postinstall`].filter(k => typeof mb.scripts?.[k] === `string`);
        if (scripts.length > 0)
          addedScripted.push({name: w.name, cwd: w.path, ident: `${w.name}@workspace:${w.path || `.`}`, scripts, reach: []});
      }
      // a workspace's own dependenciesMeta `built` and `unplugged` do nothing here (see above); `optional` does
      const optionalMeta = Object.values<any>(mb.dependenciesMeta ?? {}).some(m => Object.keys(m ?? {}).some(k => k !== `built` && k !== `unplugged`));
      // focused: a cleared workspace's only installConfig is focus-recursive's selfReferences: false
      const addedCleared = focusAddedClass.get(w.path) === `cleared`;
      const installConfig = addedCleared && mb.installConfig && Object.keys(mb.installConfig).join() === `selfReferences` ? null : mb.installConfig;
      if (installConfig || optionalMeta || mb.os || mb.cpu || mb.libc)
        throw new Guard(`${w.path}: added workspace has installConfig, dependenciesMeta optional or conditions`);
      let parent = w.path;
      do {
        parent = parent.includes(`/`) ? parent.slice(0, parent.lastIndexOf(`/`)) : ``;
      } while (parent !== `` && !isWsB(parent));
      if (!containersB.has(parent)) {
        const recP = wsRecordAt(parent);
        if (!recP)
          throw new Guard(`${w.path}: no record for its parent workspace ${parent || `<root>`}`);
        for (const [c, info] of Object.entries(recP.containers))
          if (!containersB.has(c))
            containersB.set(c, info);
      }
      const ident = `${w.name}$wsroot$@workspace:${w.path || `.`}`;
      containersB.set(w.path, [parent, [ident], 1]);
      // populateNodeModulesTree links no workspace without a name (anonymous): no use of its own name; nor one
      // focus-recursive cleared (selfReferences: false)
      if (addedCleared) {
        ruleHit(`focus-ws-added-cleared`, w.path);
      } else if (typeof mb.name === `string`) {
        const self = `${w.name}@workspace:${w.path || `.`}`;
        addSeed(w.name);
        getUses(w.name).push(mkUse({c: w.path, u: ident, i: self, p: 1, soft: 1}));
      } else {
        ruleHit(`ws-anonymous`, w.path);
      }
      // Yarn resolves a dependency's peer from the workspace's own dependency of that name (Project.ts
      // resolvePeerDependencies), wherever it comes in the manifest: peer decisions (listsDep reads the workspace's
      // regular uses) wait until every dependency's use is in. Decided per dependency, a peer listed later came out
      // as not listed (`n|-1|-`), with nothing holding the target below it (1119-12+c474: the new
      // confluence-frontend-server's connected-react-router rose to the root past its peer history 4.7.2 at confluence)
      const peerLater: Array<[Use, string, string | null]> = [];
      for (const [name, range] of mergedDeps(mb)) {
        addSeed(name);
        const descriptor = descriptorFor(w.path, name, range, ident);
        const entry = lookupB(descriptor);
        if (!entry)
          throw new Guard(`${descriptor} (from added workspace ${w.path}) is not in the lockfile at HEAD`);
        const isWs = isWorkspaceEntry(entry);
        const use: Use = mkUse({c: w.path, u: ident, i: entry.resolution, p: 1, r: descriptor});
        if (isWs || isSoftEntry(entry))
          use.soft = 1;
        if (range.startsWith(`root:`))
          use.root = 1;
        if (!isWs) {
          // the peer names now (before the use itself is in: peersOfIdent reads the first use of the ident)
          const pn = peersOfIdent(name, use.i, entry);
          if (pn.length > 0) {
            use.pn = pn;
            // (rules.ts register only) the decision as it came out per dependency, to count where waiting moved it
            peerLater.push([use, name, rulesEnabled() ? JSON.stringify(peerSpecFor(use.c, use.u, pn)) : null]);
          } else {
            use.pn = undefined;
            use.pr = undefined;
          }
        }
        getUses(name).push(use);
        let wd = addedWsDeps.get(w.path);
        if (!wd) {
          wd = [];
          addedWsDeps.set(w.path, wd);
        }
        wd.push({name, ident: entry.resolution});
        const known = isWs || (rec(name)?.folders ?? []).some(f => devirt(f.loc) === entry.resolution) || (rec(name)?.uses ?? []).some(x => x.i === entry.resolution);
        if (!known) {
          checkSupportedEntry(entry);
          if (!userChanges.has(entry.resolution))
            userChanges.set(entry.resolution, {from: null, to: entry});
        }
      }
      for (const [use, name, early] of peerLater) {
        use.pr = peerSpecFor(use.c, use.u, use.pn!, name);
        if (early !== null && early !== JSON.stringify(use.pr))
          ruleHit(`ws-added-peer-order`, name);
      }
      noteUser(ident);
    }
    // A workspace that moved keeps its name: every use of it (other workspaces, singleton users)
    // now resolves to the new folder
    for (const w of wsAdded) {
      const old = wsRemoved.find(x => x.name === w.name);
      if (!old)
        continue;
      ruleHit(`ws-moved-keeps-name`, w.name);
      const from = `${w.name}@workspace:${old.path || `.`}`;
      const to = `${w.name}@workspace:${w.path || `.`}`;
      for (const x of getUses(w.name))
        if (x.i === from) {
          x.i = to;
          noteUser(x.u);
        }
    }

    // The descriptors regular uses were rewritten from and to (`root:` follows, re-resolution): Yarn gives a virtual
    // package's peer its provider's descriptor, so a peer use of a descriptor that is gone at B follows its
    // provider's rewrite when every regular use of that descriptor took the same one (retarget below)
    const rewrittenTo = new Map<string, Set<string>>();
    const noteRewrite = (from: string | undefined, to: string) => {
      if (from === undefined)
        return;
      let s = rewrittenTo.get(from);
      if (!s) {
        s = new Set();
        rewrittenTo.set(from, s);
      }
      s.add(to);
    };

    // `root:` users follow the product manifest, then the root manifest
    const followNames = new Map<string, Set<string>>();
    for (const [wsPath, changes] of wsChanges)
      followNames.set(wsPath, new Set(changes.keys()));
    // focused: AFM's root: plugin reads the product's package.json as written (getProductManifest), whatever the
    // product's class (a cleared product's dependencies are empty in the focused view)
    if (focusA) {
      for (const [f, r] of focusRaw) {
        const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
        if (p.includes(`/`) || r.a === null || r.b === null)
          continue;
        const da = workspaceDeps(r.a);
        const db = workspaceDeps(r.b);
        for (const n of new Set([...da.keys(), ...db.keys()])) {
          if (da.get(n) === db.get(n))
            continue;
          let names = followNames.get(p);
          if (!names)
            followNames.set(p, names = new Set());
          if (!names.has(n)) {
            names.add(n);
            ruleHit(`focus-root-follow-written`, `${p || `<root>`} ${n}`);
          }
        }
      }
    }
    for (const [wsPath, names] of followNames) {
      const isRoot = wsPath === ``;
      const isProduct = !isRoot && !wsPath.includes(`/`);
      if (!isRoot && !isProduct)
        continue;
      for (const name of names) {
        addSeed(name);
        const uses = getUses(name);
        for (const x of uses) {
          if (!x.root || x.peer)
            continue;
          if (isProduct && !(x.c === wsPath || x.c.startsWith(`${wsPath}/`)))
            continue;
          const descriptor = descriptorFor(x.c, name, `root:*`, x.u);
          noteRewrite(x.r, descriptor);
          if (descriptor === x.r)
            continue;
          ruleHit(`root-range-follow`, name);
          const entry = lookupB(descriptor);
          if (!entry)
            throw new Guard(`${descriptor} (root: for ${x.c}) is not in the lockfile at HEAD`);
          const known = (rec(name)?.folders ?? []).some(fo => devirt(fo.loc) === entry.resolution) || uses.some(y => y.i === entry.resolution);
          if (!known) {
            checkSupportedEntry(entry);
            if (!userChanges.has(entry.resolution))
              userChanges.set(entry.resolution, {from: null, to: entry});
          }
          const oldEntry = descA.get(x.r ?? ``) ?? (x.r ? lookupB(x.r) : null);
          x.r = descriptor;
          x.i = entry.resolution;
          x.dm = undefined;
          x.mmb = undefined;
          x.rm = undefined;
          x.ph = undefined;
          withPeers(x, name, entry, oldEntry);
          noteUser(x.u);
          providerChanged(x.c, x.u, name);
        }
      }
    }

    // Re-resolution (resolutions edits, singleton flips): every use of the name takes its range from
    // its user's lockfile entry at B (workspaces too: their entries list their dependencies) and goes
    // through the resolution step again
    let resIndex: Map<string, number> | null = null;
    const entryByResolutionB = (res: string): LockEntry | null => {
      for (const e of changedEntriesB.values())
        if (e.resolution === res)
          return e;
      if (resIndex === null) {
        resIndex = new Map();
        const needle = Buffer.from(`\n  resolution: "`);
        for (let at = lockB.indexOf(needle); at >= 0; at = lockB.indexOf(needle, at + 1)) {
          const end = lockB.indexOf(34, at + needle.length);
          const raw = lockB.toString(`utf8`, at + needle.length, end);
          resIndex.set(raw, at + 1);
          // users name a patched package by its hoister ident (the patch cut down to its selector)
          const cut = hoisterIdentOf(raw);
          if (cut !== raw && !resIndex.has(cut))
            resIndex.set(cut, at + 1);
        }
      }
      const at = resIndex.get(res);
      if (at === undefined)
        return null;
      const start = entryStartAt(lockB, at);
      return start >= 0 ? extend(parseEntry(lockB, start).entry) : null;
    };
    const reResolve = (name: string, only?: (x: Use) => boolean) => {
      addSeed(name);
      for (const x of getUses(name)) {
        if (x.peer || (only && !only(x)))
          continue;
        const userRes = x.u.replace(`$wsroot$@`, `@`);
        // a workspace's link to itself is not a dependency
        if (userRes === x.i)
          continue;
        // a user that goes at B (its own resolution was bumped too, say by the same resolutions edit) has no
        // entry there: placement drops its uses, and the package replacing it reads its ranges from its own entry
        const userChange = userChanges.get(userRes) ?? userChanges.get(hoisterIdentOf(userRes));
        if (userChange && userChange.from !== null && userChange.to === null)
          continue;
        const ue = entryByResolutionB(userRes);
        const range = ue?.dependencies[name];
        if (range === undefined)
          throw new Guard(`${name}: no range for it in ${userRes}'s lockfile entry`);
        const descriptor = descriptorFor(containersB.get(x.c)?.[2] ? x.c : null, name, range, x.u);
        noteRewrite(x.r, descriptor);
        if (descriptor === x.r)
          continue;
        const entry = lookupB(descriptor);
        if (!entry)
          throw new Guard(`${descriptor} (re-resolved for ${x.u}) is not in the lockfile at HEAD`);
        const isWs = isWorkspaceEntry(entry);
        const known = isWs || (rec(name)?.folders ?? []).some(fo => devirt(fo.loc) === entry.resolution) || getUses(name).some(y => y.i === entry.resolution);
        if (!known) {
          checkSupportedEntry(entry);
          if (!userChanges.has(entry.resolution))
            userChanges.set(entry.resolution, {from: null, to: entry});
        }
        const oldEntry = descA.get(x.r ?? ``) ?? (x.r ? lookupB(x.r) : null);
        x.r = descriptor;
        x.i = entry.resolution;
        if (isWs || isSoftEntry(entry))
          x.soft = 1;
        else
          x.soft = undefined;
        x.dm = undefined;
        x.mmb = undefined;
        x.rm = undefined;
        x.ph = undefined;
        if (!isWs)
          withPeers(x, name, entry, oldEntry);
        noteUser(x.u);
      }
    };
    for (const name of reResolveNames)
      reResolve(name);
    for (const [product, names] of productResolutionChanges)
      for (const name of names)
        reResolve(name, x => !!x.root && (x.c === product || x.c.startsWith(`${product}/`)));

    // Descriptor retargets on unchanged users
    const peerChanged = new Set<string>();
    for (const [descriptor, to] of retarget) {
      const name = descriptor.slice(0, descriptor.indexOf(`@`, 1));
      // Yarn never links a package for another platform: a retarget that crosses that line drops or adds a folder
      // and its dependencies, which this pass does not do (userChanges skips such a package the same way)
      const entryA = descA.get(descriptor) ?? null;
      const entryB = descB.get(descriptor) ?? null;
      if (entryA !== null && entryB !== null && isCompatible(entryA) !== isCompatible(entryB))
        throw new Guard(`${descriptor} retargets from ${entryA.resolution} to ${entryB.resolution}, and only ${isCompatible(entryB) ? `the new` : `the old`} one is for this platform`);
      const r = rec(name);
      if (!r)
        continue;
      if (!r.uses.some(x => x.r === descriptor))
        continue;
      addSeed(name);
      const uses = getUses(name);
      for (const x of uses) {
        if (x.r !== descriptor)
          continue;
        const userChange = userChanges.get(x.u);
        if (userChange && userChange.to === null)
          continue;
        if (x.peer) {
          // a peer use takes what its provider resolves: the first folder up with a regular use of the name
          let prov: string | null = to;
          if (prov === null) {
            for (const c of chainOf(x.c).slice(1)) {
              const y = uses.find(z => !z.peer && z.c === c);
              if (y) {
                prov = y.i;
                break;
              }
            }
          }
          // no provider in the folder chain (a hoisted user whose provider is a workspace elsewhere): the
          // descriptor Yarn gave the peer is its provider's, which a resolutions edit or a `root:` follow
          // rewrote; when every regular use of it took the same descriptor, so did the provider
          if (prov === null && to === null) {
            const tos = rewrittenTo.get(descriptor);
            const e = tos && tos.size === 1 ? lookupB([...tos][0]) : null;
            if (e) {
              ruleHit(`peer-follows-rewrite`, name);
              prov = e.resolution;
            }
          }
          if (prov !== null && prov !== x.i) {
            ruleHit(`retarget-peer-use`, name);
            x.i = prov;
            noteUser(x.u);
          }
          continue;
        }
        if (to === null)
          throw new Guard(`${descriptor} no longer resolves but ${x.u} still uses it`);
        const before = JSON.stringify([x.pn ?? [], x.pr ?? {}]);
        noteUser(x.u);
        // tree A's refusals belong to the old ident: the ones its dependencies explain are carried (carriedOf)
        if (!x.rm && x.mmb && x.mmb.length > 0 && x.i !== to)
          x.rm = {i: x.i, mmb: x.mmb};
        x.i = to;
        x.dm = undefined;
        x.mmb = undefined;
        const phA = x.ph;
        x.ph = undefined;
        withPeers(x, name, descB.get(descriptor) ?? null, descA.get(descriptor) ?? null);
        if (process.env.NM_DELTA_TRACE?.split(`,`).includes(name))
          process.stderr.write(`[nm-delta trace ${name}] retarget ${x.u} at ${x.c || `<root>`} -> ${to}: peers ${before} -> ${JSON.stringify([x.pn ?? [], x.pr ?? {}])}; ph ${phA ?? `-`}\n`);
        if (JSON.stringify([x.pn ?? [], x.pr ?? {}]) !== before) {
          // Tree A's peer check passed above the folder that B's peer decisions name for the retargeted use:
          // hoist.ts checks the peer along the path it walks to the user's node, and a node shared by several
          // parents (adminhub 1002-0230-rw-6cc422: post-office's @apollo/client instance, also reached through
          // workspaces that list it as `root:*` and not graphql) is checked along the first path, not along the
          // folder chain. Without tree A's record the placer would refuse what Yarn let through
          if (phA !== undefined && x.pr) {
            const chain = chainOf(x.c);
            const top = chain.indexOf(phA);
            for (const [pname, spec] of Object.entries(x.pr)) {
              const [kind, js] = spec.split(`|`);
              const j = Number(js);
              if (kind === `t` && j >= 0 && top > j)
                throw new Guard(`${name}: peer check of ${x.u} at ${x.c || `<root>`} (${pname}): tree A's passed up to ${phA || `<root>`}, above ${chain[j] || `<root>`} that B's peer decisions name`);
            }
          }
          peerChanged.add(name);
        } else if (phA !== undefined) {
          // hoist.ts's peer check reads only the target's peer names and the nodes the user's path resolves them
          // to, never the target's version: with the same peer names decided at the same folders as the same
          // idents, the check passes as far as it did in tree A (@babel/plugin-transform-optional-chaining 7.28.6
          // -> 7.29.7 for confluence's jscodeshift, whose own @babel/core 7.29.7 Yarn let it pass to the root).
          // A peer whose folders move later is checked again (phStands)
          x.ph = phA;
          ruleHit(`peer-record-kept-on-retarget`, name);
        }
      }
    }

    // A portal inside the project is workspace-like (buildNodeModulesTree's workspaceLikeLocators): a $wsroot$
    // node under the nearest workspace folder above it holds its dependencies (at hoisting priority 1, as a
    // workspace's), installed in the portal's folder; its link is a leaf (isWorkspaceDependency)
    const isPortal = (ident: string) => sourceKindOf(ident) === `portal` && !isExternalSoft(ident);
    const portalRootOf = (ident: string) => {
      const n = nameOfIdent(ident);
      return `${n}$wsroot$@${ident.slice(n.length + 1)}`;
    };
    const placePortal = (ident: string, entry: LockEntry) => {
      if (Object.keys(entry.dependencies).length === 0)
        return;
      const p = localPathOf(entry.rawResolution ?? ident, cwd)!;
      const root = portalRootOf(ident);
      // tree A's bake recorded the portal's $wsroot$ node like a workspace's (a portal there already)
      const recA = wsRecordAt(p);
      if (recA && recA.ident !== root)
        throw new Guard(`${ident}: a portal to a workspace's folder (Yarn keeps the workspace; not modelled)`);
      let parent = p;
      do {
        parent = parent.includes(`/`) ? parent.slice(0, parent.lastIndexOf(`/`)) : ``;
      } while (parent !== `` && !isWsB(parent));
      if (!containersB.has(parent)) {
        const recP = wsRecordAt(parent);
        if (!recP)
          throw new Guard(`${ident}: no record for the workspace ${parent || `<root>`} above the portal`);
        for (const [c, info] of Object.entries(recP.containers))
          if (!containersB.has(c))
            containersB.set(c, info);
      }
      if (recA)
        for (const [c, info] of Object.entries(recA.containers))
          if (!containersB.has(c))
            containersB.set(c, info);
      containersB.set(p, [parent, [root], 1]);
      goneContainers.delete(p);
      for (const [dn, range] of Object.entries(entry.dependencies)) {
        addSeed(dn);
        const descriptor = descriptorFor(null, dn, range, ident);
        const e = lookupB(descriptor);
        if (!e)
          throw new Guard(`${descriptor} (from portal ${ident}) is not in the lockfile at HEAD`);
        if (!isCompatible(e)) {
          ruleHit(`platform-package-skipped`, e.resolution);
          continue;
        }
        const isWs = isWorkspaceEntry(e);
        const use: Use = mkUse({c: p, u: root, i: e.resolution, p: 1, r: descriptor});
        if (isWs || isSoftEntry(e))
          use.soft = 1;
        getUses(dn).push(isWs ? use : withPeers(use, dn, e));
        const known = isWs || (rec(dn)?.folders ?? []).some(f => devirt(f.loc) === e.resolution) || (rec(dn)?.uses ?? []).some(x => x.i === e.resolution);
        if (!known) {
          checkSupportedEntry(e);
          if (!userChanges.has(e.resolution))
            userChanges.set(e.resolution, {from: null, to: e});
        }
      }
      noteUser(root);
    };
    const goneContainers = new Set<string>();
    const dropPortal = (ident: string, entry: LockEntry) => {
      const root = portalRootOf(ident);
      const p = localPathOf(entry.rawResolution ?? ident, cwd);
      if (p !== null && Object.keys(entry.dependencies).length > 0)
        goneContainers.add(p);
      for (const dn of Object.keys(entry.dependencies)) {
        addSeed(dn);
        usesB.set(dn, getUses(dn).filter(x => x.u !== root));
      }
    };

    // Packages whose dependencies change (new versions, changed entries): their deps join
    const peerTemplates = new Map<string, Array<string>>();
    for (const [ident, {from, to}] of userChanges) {
      if (from !== null)
        noteUser(ident);
      if (isPortal(ident)) {
        if (from !== null)
          ruleHit(`portal-drop`, ident);
        if (to !== null)
          ruleHit(`portal-place`, ident);
        if (to !== null)
          checkSupportedEntry(to);
        if (from !== null)
          dropPortal(ident, from);
        if (to !== null)
          placePortal(ident, to);
        // its link holds none of its dependencies
        if (to !== null)
          depTemplates.set(ident, []);
        addSeed(nameOfIdent(ident));
        continue;
      }
      // a package for another platform is not installed: nothing of it to place
      if (to !== null && !isCompatible(to)) {
        ruleHit(`platform-package-skipped`, ident);
        continue;
      }
      if (to !== null) {
        checkSupportedEntry(to);
        const deps: Array<{name: string, descriptor: string, ident: string, pn?: Array<string>}> = [];
        for (const [dn, range] of Object.entries(to.dependencies)) {
          const descriptor = descriptorFor(null, dn, range, ident);
          const e = lookupB(descriptor);
          if (!e)
            throw new Guard(`${descriptor} (from ${ident}) is not in the lockfile at HEAD`);
          // Yarn drops the edge to a package for another platform
          if (!isCompatible(e)) {
            ruleHit(`platform-package-skipped`, e.resolution);
            continue;
          }
          deps.push({name: dn, descriptor, ident: e.resolution, pn: peersOf(e)});
          // focused: tree A holds only what the focused install used, so a dependency whose entry the lockfile has
          // at A too can be new to it (only cleared workspaces used it); it joins as a new package, as any
          // dependency the lockfile change brings does
          if (focusA && !isWorkspaceEntry(e) && !userChanges.has(e.resolution) && !(rec(dn)?.folders ?? []).some(f => devirt(f.loc) === e.resolution) && !(rec(dn)?.uses ?? []).some(x => x.i === e.resolution)) {
            checkSupportedEntry(e);
            userChanges.set(e.resolution, {from: null, to: e});
            ruleHit(`focus-new-to-tree`, e.resolution);
          }
        }
        depTemplates.set(ident, deps);
        for (const d of deps)
          addSeed(d.name);
        // its peers get peer uses from each folder it is in (hoist.ts counts them as peer dependents, and a
        // folder holding it does not take the peer's name)
        // the hoister's peer names: a known use's (AFM drops some declared peers, singletons among them), else the entry's
        const peers = peersOfIdent(nameOfIdent(ident), ident, to);
        if (peers.length > 0) {
          peerTemplates.set(ident, peers);
          for (const p of peers)
            addSeed(p);
        }
      }
      if (from !== null) {
        const r = rec(nameOfIdent(ident));
        for (const dn of r?.deps[ident] ?? [])
          addSeed(dn);
      }
      addSeed(nameOfIdent(ident));
    }
    counts.seedNames = S.size;
    lap(`seedsMs`);

    // npm aliases (`x-v9@npm:x@^9`): the hoister's node for the alias folder (name x-v9, ident x) carries the
    // package's self-dependency as a node of its own (name x), which can never be hoisted out of the alias
    // folder (hoist.ts isSelfReference). That self-reference holds the name x in the alias folder, and Yarn
    // writes it as a folder `<alias folder>/node_modules/x` (with its own nested dependencies) when the alias
    // node's merged references differ from the self node's, which is when more than one virtual instance of x
    // lands in the alias folder (populateNodeModulesTree). Its dependencies are never hoisted into the alias
    // folder (hoist.ts runs no hoistTo below a node with the locator of one above).
    // the lockfile entries whose keys give the names a package is installed under (here and in keyNames below): the
    // changed ones, and for a focused tree A also the entries of packages new to it whose lockfile entry did not
    // change (only cleared workspaces used them at A, focus-new-to-tree): their alias keys are as new to the tree.
    // Without them a package new through an alias (charlie-table's `@tanstack/react-table-v9: root:*`, the entry
    // `@tanstack/react-table-v9@npm:@tanstack/react-table@^9.3.1` unchanged) had its alias folder placed but no host
    // for its dependency templates (userHostsOf), so none of its dependencies were placed
    const keyedEntries = [...changedEntriesB.values(), ...changedEntriesA.values()];
    if (focusA) {
      for (const {to} of userChanges.values()) {
        if (to !== null && !isWorkspaceEntry(to) && !changedEntriesB.has(to.keys.join(`, `))) {
          keyedEntries.push(to);
          if (to.keys.some(k => k.slice(0, k.indexOf(`@`, 1)) !== nameOfIdent(to.resolution)))
            ruleHit(`focus-new-alias`, to.resolution);
        }
      }
    }
    // real name -> alias names the lockfile installs it under
    const aliasNamesB = new Map<string, Set<string>>();
    for (const e of keyedEntries) {
      if (isWorkspaceEntry(e))
        continue;
      const n = nameOfIdent(e.resolution);
      for (const k of e.keys) {
        const a = k.slice(0, k.indexOf(`@`, 1));
        if (a === n)
          continue;
        let s = aliasNamesB.get(n);
        if (!s) {
          s = new Set();
          aliasNamesB.set(n, s);
        }
        s.add(a);
      }
    }
    const aliasNamesOf = (n: string) => {
      const out = new Set(aliasNamesB.get(n) ?? []);
      for (const x of usesB.get(n) ?? rec(n)?.uses ?? []) {
        if (!x.self)
          continue;
        const a = aliasOfContainer(x.c);
        if (a !== null && a !== n)
          out.add(a);
      }
      return out;
    };
    // alias name -> host -> ident -> peer contexts of the uses whose package landed there (last placement)
    const landedCtx = new Map<string, Map<string, Map<string, Set<string>>>>();
    // alias name \0 host -> the instances last seen in the folder of the package's own name beside the alias folder
    const besideSeen = new Map<string, string>();
    // self copy folder -> its alias folder (the same hoister locator, whatever the virtual instance)
    const selfCopies = new Map<string, string>();
    const peerCtx = (pr: Record<string, string> | undefined) => JSON.stringify(Object.entries(pr ?? {}).map(([p, v]) => [p, v.split(`|`)[2] ?? v]).sort());
    // the self copy is one of the merged instances, the one that reached the alias folder first; Yarn's walk meets
    // the instance whose user provides its peers first in the cases seen, so it takes the peers the folder's
    // instances provide (a peer two of them provide differently stays undecided)
    const selfPeerSpec = (ctx: Set<string>) => {
      const by = new Map<string, Set<string>>();
      for (const c of ctx) {
        for (const [p, i] of JSON.parse(c) as Array<[string, string]>) {
          let l = by.get(p);
          if (!l) {
            l = new Set();
            by.set(p, l);
          }
          if (i !== `-`)
            l.add(i);
        }
      }
      const pr: Record<string, string> = {};
      for (const [p, l] of by)
        if (l.size <= 1)
          pr[p] = l.size === 0 ? `n|-1|-` : `n|0|${[...l][0]}`;
      return pr;
    };
    // The instances (peer contexts) of name nm's `ident` whose uses resolve to the folder at `host`: tree A's (records,
    // tree A's folders) or B's (working uses, placed folders); null when a use's folder chain is not known
    const instancesAt = (nm: string, host: string, ident: string, atB: boolean): string | null => {
      const hosts = atB ? hostOf(nm) : hostsAOf(nm);
      const s = new Set<string>();
      for (const y of (atB ? getUses(nm) : rec(nm)?.uses ?? []) as Array<Use>) {
        if (y.peer || y.self || y.i !== ident)
          continue;
        let h: string | undefined;
        try {
          h = chainOf(y.c).find(c => hosts.has(c));
        } catch (e) {
          if (e instanceof Guard)
            return null;
          throw e;
        }
        if (h === host)
          s.add(peerCtx(y.pr));
      }
      return JSON.stringify([...s].sort());
    };
    // Whether every use of alias name `a`'s `ident` landing in its folder at `host` comes from a user that also uses
    // n's `ident` with the same peers through n's folder at `host` (so the alias folder's self node is that user's
    // own node of n, merged there); null when a use's folder chain is not known
    const selfNodeBeside = (a: string, n: string, host: string, ident: string): boolean | null => {
      const hostsA = hostOf(a);
      const hostsN = hostOf(n);
      try {
        const own = new Set<string>();
        for (const z of getUses(n) as Array<Use>)
          if (!z.peer && !z.self && z.i === ident && chainOf(z.c).find(c => hostsN.has(c)) === host)
            own.add(`${z.u}\u0000${z.c}\u0000${peerCtx(z.pr)}`);
        for (const y of getUses(a) as Array<Use>)
          if (!y.peer && !y.self && y.i === ident && chainOf(y.c).find(c => hostsA.has(c)) === host && !own.has(`${y.u}\u0000${y.c}\u0000${peerCtx(y.pr)}`))
            return false;
      } catch (e) {
        if (e instanceof Guard)
          return null;
        throw e;
      }
      return true;
    };
    const sameInstancesAsA = (nm: string, host: string, ident: string) => {
      const a = instancesAt(nm, host, ident, false);
      return a !== null && a === instancesAt(nm, host, ident, true);
    };
    // brings name n's self-reference uses in line with where its idents sit under alias names; true when they change
    const syncSelf = (n: string) => {
      const uses = getUses(n);
      const want = new Map<string, {u: string, kind: 1 | 2, host: string, alias: string, pr?: Record<string, string>}>();
      for (const a of aliasNamesOf(n)) {
        for (const [host, ident] of hostOf(a)) {
          if (nameOfIdent(ident) !== n)
            continue;
          const F = folderOf(host, a);
          let ctx = landedCtx.get(a)?.get(host)?.get(ident);
          let kind: 1 | 2;
          if (ctx !== undefined) {
            kind = ctx.size > 1 ? 2 : 1;
            // Yarn writes the self copy when the alias folder's node merged other references than its self node holds
            // (populateNodeModulesTree; hoist.ts adds a merged node's references to the node already there, never to
            // its self node). Its self node is shared with the folder of n beside it when that one is the same
            // instance, which then merges the same references: more than one instance in the alias folder does not
            // make a self copy then (node_modules/react-intl-next, 4 instances of react-intl 7.1.14, and
            // node_modules/react-intl the same 4: no node_modules/react-intl-next/node_modules/react-intl). Where
            // this count would turn tree A's choice over:
            // - it stands when the instances merged into both folders are tree A's (0507-00+c19: two added
            //   post-office workspaces take react-intl-next 7.1.14 through root:*, with contexts the root folders
            //   already merge);
            // - else, with the same ident in the folder of n beside it, the count stands when it agrees with
            //   comparing the two folders' instances (0602-00+c144: five workspaces move from react-intl-next to
            //   react-intl, the alias folder keeps 2 of the 4 contexts and Yarn writes the self copy), and
            //   otherwise Yarn's choice cannot be told
            const kindA = (rec(n)?.uses ?? []).find(x => x.self && !x.peer && x.c === F && x.i === ident)?.self;
            if (kindA !== undefined && sameInstancesAsA(a, host, ident) && sameInstancesAsA(n, host, ident)) {
              if (kind !== kindA) {
                ruleHit(`alias-self-kept`, n);
                kind = kindA;
                ctx = undefined;
              }
            } else if (hostOf(n).get(host) === ident) {
              // With n's folder of the same ident beside it, Yarn writes the self copy exactly when the two folders'
              // instance sets differ, whatever the count: 0507-00+c19 (4 = 4, none), 0602-00+c144 (2 of 4, copy),
              // 0918-00+3h-c182 (A 2 of 3, copy; B 3 = 3, none), 0622-00+12h-c477 (B: the platform workspace alone
              // takes react-intl-next 7.1.14, node_modules/react-intl merges every platform context: copy). The
              // alias folder's self node is then its users' own node of n, merged into the folder beside it. Where
              // the count and this comparison disagree it decides only when every use landing in the alias folder
              // has that own use of n (selfNodeBeside), and stops otherwise; where they agree nothing changes
              const ia = instancesAt(a, host, ident, true);
              const ix = instancesAt(n, host, ident, true);
              const checked = kind === 2 || (kindA !== undefined && kind !== kindA);
              if (ia === null || ix === null) {
                // (a count of one that keeps tree A's choice was never checked: it stands, as before)
                if (checked)
                  throw new Guard(`${n}: whether Yarn writes its self copy in ${F} cannot be told (the instances merged into ${F} or beside it change at B)`);
              } else {
                const byBeside: 1 | 2 = ia === ix ? 1 : 2;
                if (byBeside !== kind) {
                  if (selfNodeBeside(a, n, host, ident) !== true)
                    throw new Guard(`${n}: whether Yarn writes its self copy in ${F} cannot be told (the instance count and the folder of ${n} beside it disagree)`);
                  ruleHit(`alias-self-beside`, n);
                  kind = byBeside;
                }
              }
            }
          } else {
            kind = uses.find(x => x.self && x.c === F && x.i === ident)?.self ?? 1;
          }
          want.set(F, {u: ident, kind, host, alias: a, pr: ctx !== undefined ? selfPeerSpec(ctx) : undefined});
        }
      }
      let changed = false;
      const kept: Array<Use> = [];
      for (const x of uses) {
        if (x.self) {
          const w = want.get(x.c);
          if (!w || w.u !== x.i || x.u !== x.i) {
            changed = true;
            continue;
          }
          if (x.self !== w.kind) {
            x.self = w.kind;
            changed = true;
          }
          if (w.pr !== undefined && JSON.stringify(w.pr) !== JSON.stringify(x.pr ?? {})) {
            x.pr = w.pr;
            changed = true;
          }
          want.delete(x.c);
        }
        kept.push(x);
      }
      for (const [F, w] of want) {
        if (!containersB.has(F)) {
          containersB.set(F, [w.host, [w.u], 0]);
          newFolders.add(F);
          const aliasRec = rec(w.alias);
          if (aliasRec)
            state.mergeContainers(aliasRec, containersB);
        }
        const use: Use = {c: F, u: w.u, i: w.u, p: 0, self: w.kind};
        if (w.pr !== undefined)
          use.pr = w.pr;
        const pn = getUses(w.alias).find(y => !y.peer && y.i === w.u && y.pn)?.pn;
        if (pn && pn.length > 0)
          use.pn = pn;
        kept.push(use);
        changed = true;
      }
      // the self copy's folder shares the alias folder's locator (the hoister's same-locator rule)
      for (const x of kept) {
        if (x.self !== 2)
          continue;
        const fl = containersB.get(x.c)![1];
        const Sf = folderOf(x.c, n);
        selfCopies.set(Sf, x.c);
        const sc = containersB.get(Sf);
        if (!sc || !sc[1].some(l => fl.includes(l)))
          containersB.set(Sf, [x.c, [...fl], 0]);
      }
      if (changed)
        usesB.set(n, kept);
      return changed;
    };

    // The tree delta's git reads (workspace bin targets that changed, added workspaces' manifests) depend on
    // neither placement nor its results: they run while names are placed
    const wsBins = state.get<Array<{path: string, name: string, bins: Record<string, string>}>>(`\u0000wsbins`);
    const wsBinTargets = new Map<string, Array<{path: string, name: string, bin: string}>>();
    for (const w of wsBins ?? []) {
      for (const [bin, value] of Object.entries(w.bins)) {
        const t = path.posix.normalize(path.posix.join(w.path || `.`, value));
        let l = wsBinTargets.get(t);
        if (!l)
          wsBinTargets.set(t, l = []);
        l.push({path: w.path, name: w.name, bin});
      }
    }
    const wsBinTargetsMovedP = wsBins !== null && wsBins.length > 0 ? gitAsync(cwd, [`diff`, `--no-renames`, `--name-only`, `-z`, a, b, `--`, ...wsBinTargets.keys()]) : null;
    // (one that cannot be read is skipped, as before)
    const wsAddedManifestsP = catFiles(cwd, wsAdded.map(w => `${b}:${w.path ? `${w.path}/` : ``}package.json`)).catch(() => wsAdded.map(() => null));

    // The peers a changed package gets in a folder: each merged instance's parent's (graph.ts records a peer use
    // per distinct ident across the folder's instances), which the uses resolving to the folder record in `pr`
    // (`n|j|ident` or `t|j|ident`, ident `-` for none); failing that, the old version's peer uses in the same
    // folder. Empty when there is none (no peer edge, so no use)
    // the folders holding a user, under its own name and every alias the lockfile installs it as
    // (`string-width-cjs@npm:string-width@^4.2.0` puts string-width in node_modules/string-width-cjs)
    const userHostsOf = (u: string) => {
      const userNames = new Set([nameOfIdent(u), ...(keyNames.get(u) ?? []), ...aliasNamesOf(nameOfIdent(u))]);
      const userHosts: Array<[string, string]> = [];
      for (const n of userNames)
        for (const [host, ident] of hostOf(n))
          if (ident === u)
            userHosts.push([host, n]);
      return userHosts;
    };
    // The peers an unchanged package gets in a folder when a provider changed (providerChanged): as hoist.ts counts
    // peer dependents (buildPreferenceMap), from the dependency graph and not the folders, so each merged instance's
    // parent's own dependency on the peer, which does not move while the folders settle; a parent that passes the peer
    // on is decided further up (its use's `t|` decision). Null when one is not known
    const peerIdentsByParent = (host: string, hostName: string, u: string, p: string): Array<string> | null => {
      const found = new Set<string>();
      const h = hostOf(hostName);
      for (const y of getUses(hostName)) {
        if (y.peer || y.i !== u)
          continue;
        const at = chainOf(y.c).find(c => h.has(c));
        if (at !== host || !y.pn?.includes(p))
          continue;
        if (!containersB.get(y.c)?.[2] && passesThrough(y.u, p)) {
          const spec = y.pr?.[p];
          if (spec === undefined)
            return null;
          found.add(spec.split(`|`)[2]);
          continue;
        }
        if (!hasRegularUse(p, y.c, y.u))
          continue;
        const d = getUses(p).find(w => !w.peer && w.c === y.c && w.u === y.u);
        if (d)
          found.add(d.i);
      }
      return [...found].filter(i => i !== `-`).sort();
    };
    const peerIdentsAt = (host: string, hostName: string, u: string, p: string, folder: string, final = false): Array<string> => {
      const found = new Set<string>();
      let unknown = false;
      for (const y of getUses(hostName)) {
        if (y.peer || y.i !== u)
          continue;
        const h = hostOf(hostName);
        const at = chainOf(y.c).find(c => h.has(c));
        if (at !== host)
          continue;
        // the instance this use makes has the peer only if its peer names list it (they differ per instance)
        if (!y.pn?.includes(p)) {
          found.add(`-`);
          continue;
        }
        const spec = y.pr?.[p];
        if (spec === undefined)
          unknown = true;
        else
          found.add(spec.split(`|`)[2]);
      }
      if (!unknown && found.size > 0)
        return [...found].filter(i => i !== `-`).sort();
      const uname = nameOfIdent(u);
      const old = (rec(p)?.uses ?? []).filter(y => y.peer && y.c === folder && nameOfIdent(y.u) === uname && y.u !== u);
      if (old.length > 0) {
        ruleHit(`peer-from-old-version`, p);
        return [...new Set(old.map(y => y.i))].sort();
      }
      // the old version in the same folder had the same peer and no peer use of it (not provided there): none now
      // either, when no use resolving to the folder says otherwise
      if (!unknown) {
        const oldIdent = (rec(hostName)?.folders ?? []).find(f => f.f === folder)?.i;
        const oldPn = oldIdent && oldIdent !== u && nameOfIdent(oldIdent) === uname ? (rec(hostName)?.uses ?? []).find(y => y.i === oldIdent && !y.peer)?.pn : undefined;
        if (oldPn?.includes(p)) {
          ruleHit(`peer-from-old-version`, p);
          return [];
        }
      }
      // mid-placement the folders can be between moves: decided again once they settle (checked at the end)
      if (!final)
        return [];
      throw new Guard(`${u} in ${folder}: cannot tell what its peer ${p} resolves to (${unknown ? `a resolving use has no peer decision` : `no use resolves to the folder`})`);
    };
    // 4b. Yarn's first-round walk from the root at B (walk.ts): it breaks every root tie, so the root order of
    // the names placed here comes from it, and a name nothing else touches is placed again when its tie flips
    // Yarn's inner workspace order at B (walk.ts), when the walk runs: binOrder.ts places a workspace new at B by it
    let innerWsOrderB: Map<string, Array<string>> | null = null;
    // set when tree A's walk record is not usable while the walk's inputs change (below): Yarn's root walk at B is
    // tree A's up to this position (the first a changed key holds in A's root walk); a root tie between idents that
    // both come at or after it cannot be ordered (placer.ts rootKnownBefore)
    let rootWalkKnownBefore: number | undefined;
    // B's walk graph, once the root walk below has built it (nestedB reads it)
    let walkGraphAtB: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void} | null = null;
    const firstB = (() => {
      // a package's dependencies at B by name, for users whose ident stays: from the uses the steps above edited
      const edgeChanges = new Map<string, Map<string, string | null>>();
      for (const name of S) {
        const a = new Map<string, string>();
        const b = new Map<string, string>();
        for (const x of rec(name)?.uses ?? [])
          if (!x.peer && !x.self)
            a.set(x.u, x.i);
        for (const x of usesB.get(name) ?? [])
          if (!x.peer && !x.self && !userChanges.has(x.u))
            b.set(x.u, x.i);
        for (const u of new Set([...a.keys(), ...b.keys()])) {
          if (userChanges.has(u) || a.get(u) === b.get(u))
            continue;
          let m = edgeChanges.get(u);
          if (!m) {
            m = new Map();
            edgeChanges.set(u, m);
          }
          m.set(name, b.get(u) ?? null);
        }
      }
      // nothing the walk reads changes: tree A's order stands (the bake's)
      if (edgeChanges.size === 0 && wsAdded.length === 0 && wsRemoved.length === 0 && ![...userChanges.values()].some(c => c.from !== null && c.to !== null))
        return null;
      const tw0 = Date.now();
      const wr = state.get<WalkRecord>(`\u0000walk`);
      if (!wr?.ok) {
        // The bake could not reproduce Yarn's walk (0804-00+c475-pkgonly: "workspace discovery differs"), so the
        // walk at B cannot be simulated. buildPreferenceMap's walk at B is tree A's until it first meets a key whose
        // dependencies change (A's root first of that key, `pref`; a workspace added or removed moves the order from
        // the start): every key first met before it keeps its position and every later one stays later, so a tie
        // keeps A's order unless two of its idents come at or after it. A root tie of a name nothing places again
        // (`\0ties`) that it can flip stops here; the placer refuses such a tie of a name it places
        const why = wr ? wr.why ?? `not ok` : `none`;
        const rootFirstOf = (u: string): number => {
          const p = rec(nameOfIdent(u))?.pref?.[u] as Array<number> | undefined;
          return Array.isArray(p) && typeof p[0] === `number` ? p[0] : 0;
        };
        let known = wsAdded.length > 0 || wsRemoved.length > 0 ? 0 : Number.MAX_SAFE_INTEGER;
        const changedKeys = [...edgeChanges.keys(), ...[...userChanges].filter(([, c]) => c.from !== null && c.to !== null).map(([i]) => i)];
        for (const u of changedKeys) {
          if (known === 0)
            break;
          known = Math.min(known, rootFirstOf(u));
        }
        rootWalkKnownBefore = known;
        // the bake writes its tie index only with a usable walk record: the ties again from every name's `pref`
        // (state.ts, the same grouping: hoist priority and number of users)
        const tw = Date.now();
        let ties = state.get<Array<[string, Array<Array<[string, number]>>]>>(`\u0000ties`);
        if (ties === null) {
          if (!wr)
            throw new Guard(`Yarn's walk at B cannot be simulated and tree A's walk record is not usable (${why})`);
          ties = [];
          for (const name of wr.names) {
            if (S.has(name))
              continue;
            const groups = new Map<string, Array<[string, number]>>();
            for (const [ident, p] of Object.entries<any>(rec(name)?.pref ?? {})) {
              const k = `${p[1]}/${p[2] + p[3]}`;
              let g = groups.get(k);
              if (!g)
                groups.set(k, g = []);
              g.push([ident, p[0]]);
            }
            const tied = [...groups.values()].filter(g => g.length > 1);
            if (tied.length > 0)
              ties.push([name, tied]);
          }
        }
        timings.walkTiesMs = Date.now() - tw;
        for (const [name, groups] of ties) {
          if (S.has(name))
            continue;
          for (const g of groups) {
            const late = g.filter(x => x[1] >= known);
            if (late.length >= 2)
              throw new Guard(`root tie of ${name} between ${late.map(x => `${x[0]} (${x[1]})`).join(` and `)}, which Yarn's walk at B may order otherwise from ${known} on, and tree A's walk record is not usable (${why})`);
          }
        }
        ruleHit(`root-walk-prefix-kept`, `${changedKeys.length + wsAdded.length + wsRemoved.length} changed keys from ${known}`);
        return null;
      }
      timings.walkReadMs = Date.now() - tw0;
      if (wr.order === `sorted` && process.env.AFM_AP_YARN_STATE_DISABLE === `1`)
        throw new Guard(`the bake sorted workspaces (AFM's ap-yarn-state plugin) but AFM_AP_YARN_STATE_DISABLE is set`);
      const g = new WalkGraph(wr);
      timings.walkGraphMs = Date.now() - tw0 - timings.walkReadMs;
      const pending: Array<string> = [];
      const need = (k: string) => {
        if (!g.has(k))
          pending.push(k);
      };
      for (const [u, m] of edgeChanges) {
        for (const k of g.byIdent(u)) {
          const l = g.get(k);
          if (!l)
            continue;
          for (const [name, i] of m) {
            const at = l.findIndex(x => x.name === name);
            if (i === null) {
              if (at >= 0)
                l.splice(at, 1);
              continue;
            }
            const t = keyOf(name, i);
            need(t);
            if (at >= 0) {
              l[at] = {name, target: t, peer: false};
              continue;
            }
            // a dependency a workspace adds: Yarn's descriptor order after its own entry
            let j = 1;
            while (j < l.length && (l[j].peer || descriptorOrder(l[j].name, name) < 0))
              j++;
            l.splice(j, 0, {name, target: t, peer: false});
          }
          g.set(k, l);
        }
      }
      // workspaces at B
      const wsB = new Map(wr.ws.map(w => [w.path, w]));
      for (const w of wsRemoved)
        wsB.delete(w.path);
      for (const w of wsAdded) {
        const mb = manifestAt(w.path, `b`);
        const patterns = Array.isArray(mb?.workspaces) ? mb.workspaces : Array.isArray(mb?.workspaces?.packages) ? mb.workspaces.packages : [];
        wsB.set(w.path, {path: w.path, name: w.name, patterns});
        const deps = [...(addedWsDeps.get(w.path) ?? [])].sort((x, y) => descriptorOrder(x.name, y.name));
        const l: Array<Entry> = [{name: w.name, target: keyOf(w.name, `${w.name}@workspace:${w.path || `.`}`), peer: false}];
        for (const d of deps)
          l.push({name: d.name, target: keyOf(d.name, d.ident), peer: false});
        for (const x of l)
          need(x.target!);
        g.set(wsrootKey(w.name, w.path), l);
      }
      // a package's entries from its lockfile entry at B: own entry, peers, then dependencies in Yarn's order
      // (descriptor order; a virtual package, one with peers, by name)
      const entriesOf = (ident: string): Array<Entry> | null => {
        const change = userChanges.get(ident);
        const deps = depTemplates.get(ident);
        if (!change?.to || !deps)
          return null;
        const own = nameOfIdent(ident);
        // Configuration.normalizePackage: every peer without an `@types` one of its own gets an optional `@types` peer
        const declared = peersOf(change.to);
        const pn = [...declared];
        for (const p of declared) {
          if (p.startsWith(`@types/`))
            continue;
          const types = `@types/${p.startsWith(`@`) ? p.slice(1).replace(`/`, `__`) : p}`;
          if (!pn.includes(types) && !(types in change.to.dependencies))
            pn.push(types);
        }
        const l: Array<Entry> = [{name: own, target: keyOf(own, ident), peer: false}];
        for (const p of [...pn].sort(descriptorOrder))
          l.push({name: p, target: null, peer: true});
        const regs = deps.filter(d => !pn.includes(d.name)).sort((x, y) => pn.length > 0 ? nameOrder(x.name, y.name) : descriptorOrder(x.name, y.name));
        for (const d of regs)
          l.push({name: d.name, target: keyOf(d.name, d.ident), peer: false});
        for (const x of l)
          if (x.target !== null)
            need(x.target);
        return l;
      };
      // same ident, other dependencies (a lockfile entry edited in place)
      for (const [ident, {from, to}] of userChanges) {
        if (from === null || to === null)
          continue;
        for (const k of g.byIdent(ident)) {
          const l = entriesOf(ident);
          if (l)
            g.set(k, l);
        }
      }
      // packages new at B (again when a walk at B below the root reaches more of them: nestedB)
      const fill = () => {
      while (pending.length > 0) {
        const k = pending.pop()!;
        if (g.has(k))
          continue;
        const alias = aliasOfKey(k);
        const ident = k.slice(alias.length + 1);
        if (ident.includes(`@workspace:`)) {
          // a workspace dependency is a leaf of the input tree
          g.set(k, []);
          continue;
        }
        const same = g.byIdent(ident).find(x => g.has(x));
        if (same !== undefined) {
          g.set(k, g.get(same)!);
          continue;
        }
        const l = entriesOf(ident);
        if (l)
          g.set(k, l);
      }
      };
      fill();
      let order: Array<string> | null;
      if (wr.order === `sorted`) {
        order = sortedWorkspaceOrder(wsB.keys());
      } else {
        // Yarn's own project order: the patterns as B's manifests write them
        for (const [p, w] of wsB) {
          const mb = manifests.get(p === `` ? `package.json` : `${p}/package.json`)?.b;
          if (mb)
            w.patterns = Array.isArray(mb.workspaces) ? mb.workspaces : Array.isArray(mb.workspaces?.packages) ? mb.workspaces.packages : [];
        }
        const all = new Set(wsB.keys());
        order = projectOrder(wsB, w => workspaceCwds(w, all));
      }
      if (order === null)
        throw new Guard(`Yarn's workspace order at B is beyond walk.ts (a workspaces pattern it cannot match)`);
      const nameAt = (p: string) => wsB.get(p)?.name ?? ``;
      const td = Date.now();
      // (internal portals are workspace-like folders: walk.ts discoveryOrder)
      const portals = new Map<string, WalkKey>();
      const disc = discoveryOrder(g, order, p => wsB.get(p)?.name, portals);
      const keyAt = (p: string) => workspaceLikeKey(p, x => wsB.get(x)?.name, portals) ?? wsrootKey(nameAt(p), p);
      timings.walkDiscoveryMs = Date.now() - td;
      const innerKeys = new Map<number, Array<number>>();
      innerWsOrderB = innerWorkspaces(disc);
      for (const [p, l] of innerWsOrderB)
        innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(c => g.intern(keyAt(c))));
      walkGraphAtB = {g, innerKeys, need, fill};
      const tw1 = Date.now();
      const {pos, missing} = walkFirst(g, innerKeys);
      timings.walkRunMs = Date.now() - tw1;
      if (missing.size > 0)
        throw new Guard(`Yarn's walk at B reaches ${[...missing][0].replace(`\u0000`, ` as `)}, which neither tree A nor the lockfile changes describe`);
      counts.walkKeysB = pos.size;
      counts.walkEdgeChanges = edgeChanges.size;
      if (process.env.NM_DELTA_WALK_OUT)
        fs.writeFileSync(process.env.NM_DELTA_WALK_OUT, JSON.stringify([...pos]));
      // a root tie of a name nothing else touches, which the walk at B now orders otherwise
      let flipped = 0;
      for (const [name, groups] of state.get<Array<[string, Array<Array<[string, number]>>]>>(`\u0000ties`) ?? []) {
        if (S.has(name))
          continue;
        const flips = groups.some(g => {
          const a = [...g].sort((x, y) => x[1] - y[1]).map(x => x[0]);
          const b = [...g].sort((x, y) => (pos.get(keyOf(name, x[0])) ?? -1) - (pos.get(keyOf(name, y[0])) ?? -1)).map(x => x[0]);
          return g.some(x => !pos.has(keyOf(name, x[0]))) || a.some((x, j) => x !== b[j]);
        });
        if (flips) {
          addSeed(name);
          flipped++;
          ruleHit(`root-tie-flip-reseed`, name);
        }
      }
      counts.tieFlips = flipped;
      return pos;
    })();
    lap(`walkMs`);

    // Yarn's first-round walk from a container below the root at B (walk.ts walkNested), for a tie the walk the
    // bake recorded there cannot order (a folder new at B or holding another package, idents A's walk never met
    // there): B's walk graph and the plan as it stands. The bake checked the simulation against Yarn's own walk at
    // every nested hoisting root of tree A (`nestedCheck`); every order used is simulated again from the final
    // plan, and one that changed falls back
    const nestedB = (() => {
      let base: {g: WalkGraph, innerKeys: Map<number, Array<number>>, need?: (k: string) => void, fill?: () => void, ctxOut: Map<number, Array<Map<number, number> | null>>, wsOk: boolean} | null | undefined;
      const baseOf = () => {
        if (base !== undefined)
          return base;
        base = null;
        const wr = state.get<WalkRecord>(`\u0000walk`);
        if (!wr?.ok || !wr.nestedCheck?.ok)
          return null;
        let wg = walkGraphAtB;
        if (wg === null) {
          // B changes nothing the root walk reads: tree A's graph and workspaces
          const g = new WalkGraph(wr);
          const paths = wr.ws.map(w => w.path);
          const order = wr.order === `sorted` ? sortedWorkspaceOrder(paths) : projectOrder(new Map(wr.ws.map(w => [w.path, w])), w => workspaceCwds(w, new Set(paths)));
          if (order === null)
            return null;
          const nameAt = new Map(wr.ws.map(w => [w.path, w.name]));
          const innerKeys = new Map<number, Array<number>>();
          const portals = new Map<string, WalkKey>();
          const keyAt = (p: string) => workspaceLikeKey(p, x => nameAt.get(x), portals) ?? wsrootKey(nameAt.get(p) ?? ``, p);
          for (const [p, l] of innerWorkspaces(discoveryOrder(g, order, x => nameAt.get(x), portals)))
            innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(x => g.intern(keyAt(x))));
          wg = {g, innerKeys};
        }
        const t0 = Date.now();
        const ctxOut = new Map<number, Array<Map<number, number> | null>>();
        walkFirst(wg.g, wg.innerKeys, ctxOut);
        timings.nestedCtxMs = Date.now() - t0;
        base = {...wg, ctxOut, wsOk: wr.nestedCheck.wsOk};
        return base;
      };
      // a name's self references at B (a folder resolving its own name), by container
      const selfIdx = new Map<string, Map<string, string>>();
      const selfOf = (name: string) => {
        let m = selfIdx.get(name);
        if (!m) {
          m = new Map();
          for (const x of (usesB.get(name) ?? rec(name)?.uses ?? []) as Array<Use>)
            if (x.self && !x.peer)
              m.set(x.c, x.i);
          selfIdx.set(name, m);
        }
        return m;
      };
      // the names whose folders a walk read (their moves place the tied name again: dmWatchers)
      let reads: Set<string> | null = null;
      const resolveB = (folder: string, name: string): [string, string] | null => {
        reads?.add(name);
        const h = hostOf(name);
        const self = selfOf(name);
        let cur: string | null = folder;
        while (cur !== null) {
          const i = h.get(cur) ?? self.get(cur);
          if (i !== undefined)
            return [cur, i];
          const info = containersB.get(cur);
          if (info) {
            cur = info[0];
          } else {
            // a folder only the walk knows (a node kept below a shadowing one)
            const at = cur.lastIndexOf(`/node_modules/`);
            cur = at >= 0 ? cur.slice(0, at) : cur.startsWith(`node_modules/`) ? `` : null;
          }
        }
        return null;
      };
      // laxName: the name being placed (walk.ts walkNested), not when the settled layout is checked
      const simulate = (c: string, laxName?: string): Array<NestedWalk> | null => {
        const b = baseOf();
        if (b === null)
          return null;
        const info = containersB.get(c);
        if (!info || info[0] === null)
          return null;
        let sk: WalkKey;
        if (info[2]) {
          if (!b.wsOk)
            return null;
          // a workspace folder is its `$wsroot$` node
          const loc = info[1][0] ?? ``;
          const at = loc.indexOf(`$wsroot$@`);
          if (at < 0)
            return null;
          sk = wsrootKey(loc.slice(0, at), c);
        } else {
          const alias = aliasOfContainer(c);
          const ident = alias === null ? undefined : hostOf(alias).get(info[0]);
          if (alias === null || ident === undefined)
            return null;
          sk = keyOf(alias, ident);
        }
        // keys new at B the walk reaches are described from B's lockfile, then it walks again
        let walks: Array<NestedWalk> = [];
        for (let tries = 0; ; tries++) {
          const id = b.g.idOf(sk);
          const {candidates, fits} = rootPeerCandidates(b.g, c, sk, resolveB, id === undefined ? undefined : b.ctxOut.get(id));
          if (!fits)
            return null;
          walks = candidates.map(rootPeers => walkNested({g: b.g, c, startKey: sk, resolve: resolveB, rootPeers, inner: b.innerKeys, laxName}));
          const missing = new Set(walks.flatMap(w => [...w.missing]));
          if (missing.size === 0 || !b.need || !b.fill || tries >= 6)
            break;
          for (const k of missing)
            b.need(k);
          b.fill();
        }
        // development only (never set in production): NM_DELTA_TRACE_WALK=<container> prints the walk there
        if (process.env.NM_DELTA_TRACE_WALK === c)
          for (const w of walks)
            process.stderr.write(`[nm-delta walk ${c}] ${sk.replace(`\u0000`, ` as `)}: ${JSON.stringify(w.anomalies)} ${w.example ?? ``}\n${[...w.pos].sort((x, y) => x[1][0] - y[1][0]).map(([k, v]) => `  ${v[0]} ${v[1]} ${k.replace(`\u0000`, ` `)}`).join(`\n`)}\n`);
        return walks.some(w => Object.keys(w.anomalies).length > 0) ? null : walks;
      };
      const identsOf = (w: NestedWalk, name: string) => [...w.pos].filter(([k]) => aliasOfKey(k) === name).sort((x, y) => x[1][0] - y[1][0]).map(([k]) => identOfKey(k)).join(`\n`);
      // the name's idents in walk order, when every root peer candidate gives the same
      const orderAt = (c: string, name: string, placing: boolean): [string, NestedWalk] | null => {
        const t0 = Date.now();
        reads = new Set();
        const walks = simulate(c, placing ? name : undefined);
        for (const n of reads) {
          let w = dmWatchers.get(n);
          if (!w) {
            w = new Set();
            dmWatchers.set(n, w);
          }
          w.add(name);
        }
        reads = null;
        timings.nestedWalkMs = (timings.nestedWalkMs ?? 0) + Date.now() - t0;
        counts.nestedWalks = (counts.nestedWalks ?? 0) + 1;
        if (walks === null)
          return null;
        const o = identsOf(walks[0], name);
        return walks.every(w => identsOf(w, name) === o) ? [o, walks[0]] : null;
      };
      const used = new Map<string, string>();
      return {
        at: (c: string, name: string): Map<string, [number, number]> | null => {
          const r = orderAt(c, name, true);
          if (r === null)
            return null;
          used.set(`${c}\u0000${name}`, r[0]);
          // development only (never set in production): NM_DELTA_TRACE_NESTED=1 prints every order used
          if (process.env.NM_DELTA_TRACE_NESTED === `1`)
            process.stderr.write(`[nm-delta nested] ${name} at ${c}: ${r[0].replace(/\n/g, ` < `)}\n`);
          const out = new Map<string, [number, number]>();
          for (const [k, v] of r[1].pos)
            if (aliasOfKey(k) === name)
              out.set(identOfKey(k), v);
          return out;
        },
        verify: () => {
          for (const [key, order] of used) {
            const [c, name] = key.split(`\u0000`);
            const r = orderAt(c, name, false);
            if (r === null || r[0] !== order)
              throw new Guard(`${name}: Yarn's walk at B from ${c}, which ordered its tie, changes once placement settles`);
          }
          counts.nestedTies = used.size;
        },
      };
    })();

    // 5-6. Patch and place, until nothing more moves
    // NM_DELTA_TRACE: comma-separated names whose placement is traced to stderr (development)
    const traceNames = new Set((process.env.NM_DELTA_TRACE ?? ``).split(`,`).filter(x => x));

    // A package new at B below a folder tree A had (a container) reached that folder by hoisting from where its
    // users put it. In Yarn's first round its dependencies try the root along those users' paths, and a user
    // there that depends on the name directly with another ident shadows them; by the next round the container
    // holds what it hoisted from such users, so the refusal stays (graph.ts records it as `mmb` for tree A, and
    // a new folder has no record). Derived here for the uses of a new folder whose container holds another ident of
    // the name: refusals at every folder above the container when each of the package's user paths inside the
    // container is shadowed, nothing otherwise (a mix depends on which path Yarn's walk takes first).
    const folderIsNew = (c: string) => {
      const info = containersB.get(c);
      const alias = aliasOfContainer(c);
      if (c === `` || !info || info[2] || alias === null)
        return false;
      const host = info[0] ?? ``;
      return hostsAOf(alias).get(host) !== hostOf(alias).get(host);
    };
    // the container of a derived refusal below the root (placer.ts placeName stops when it, or a folder above it below
    // a refused one, takes the use's own ident)
    const mmsContainer = new Map<Use, string>();
    const derivedShadows = (name: string, uses: Array<Use>, x: Use): Array<string> | null => {
      const chain = chainOf(x.c);
      let k = 1;
      while (k < chain.length && folderIsNew(chain[k]))
        k++;
      // the container: the first folder up that tree A had; only one below the root can hold another ident.
      // Every folder up to the root new at B (a package now installed from the registry with its own subtree, where
      // it was a workspace: @post-office/graphql-client), and the root holding the use's ident: Yarn's first round
      // refuses the root on every shadowed user path too (optimism@0.18.0's @wry/trie@0.4.3 below
      // @apollo/client@3.13.9, which takes 0.5.0). That refusal holds only while a folder between holds another
      // ident after placement (`mms`, placer.ts placeName).
      const atRoot = k >= chain.length - 1;
      const container = atRoot ? `` : chain[k];
      // below the root, the refusal outlasts the first round only where the container holds another ident of the
      // name. A container that holds no folder of it yet (the subtree below moved there at B: update-notifier's
      // latest-version 5.1.0 once the root takes 7.0.0, its got 9.6.0 and responselike holding lowercase-keys 1.0.1,
      // its cacheable-request 2.0.0) is decided by this placement: Yarn's round 1 refuses the root all the same, and
      // the container's own pass then takes what the uses below it prefer. The placer keeps a derived refusal only
      // while a folder between still holds another ident once placed (placeName), so the refusal is offered and
      // checked there
      const held = hostOf(name).get(container);
      if (atRoot ? held !== x.i : held === x.i)
        return null;
      const ownOther = (c: string, u: string) => uses.some(z => !z.peer && z.c === c && z.u === u && z.i !== x.i);
      let shadowedPaths = 0;
      let openPaths = 0;
      const seen = new Set<string>();
      const walk = (folder: string, ident: string, depth: number) => {
        if (seen.has(folder) || depth > 16) {
          openPaths++;
          return;
        }
        seen.add(folder);
        const alias = aliasOfContainer(folder);
        const host = containersB.get(folder)?.[0] ?? null;
        if (alias === null || host === null) {
          openPaths++;
          return;
        }
        // a user up the path whose folder is at the root: Yarn's first round hoists it to the root before it reaches
        // the dependencies below it, so the users above it no longer stand between them and the root
        // (@forge/bundler, new at B below @forge/cli, which holds ajv@8: schema-utils@2.7.1 below its babel-loader
        // still takes the root's ajv@6, 0902-12+c189)
        if (atRoot && depth > 0 && host === ``) {
          openPaths++;
          return;
        }
        let users = 0;
        for (const y of getUses(alias)) {
          if (y.peer || y.i !== ident)
            continue;
          const yc = chainOf(y.c);
          // users whose lookup lands on this folder, inside the container
          if (!yc.includes(host) || !yc.includes(container) || y.c === folder)
            continue;
          let land: string | null = null;
          for (const c of yc) {
            if (hostOf(alias).has(c)) {
              land = c;
              break;
            }
          }
          if (land !== host)
            continue;
          users++;
          if (ownOther(y.c, y.u))
            shadowedPaths++;
          else if (y.c !== container && folderIsNew(y.c))
            walk(y.c, y.u, depth + 1);
          else
            openPaths++;
        }
        if (users === 0)
          openPaths++;
      };
      walk(x.c, x.u, 0);
      // a mix depends on which path Yarn's walk takes first: left to the placement as before
      if (shadowedPaths === 0 || openPaths > 0)
        return null;
      if (atRoot) {
        ruleHit(`derived-shadow-refusal-root`, name);
        return [``];
      }
      if (held === undefined)
        ruleHit(`derived-shadow-refusal-open-container`, name);
      mmsContainer.set(x, container);
      return chain.slice(k + 1);
    };
    const dmWatchers = new Map<string, Set<string>>();
    const toPlacerUses = (uses: Array<Use>): Array<PlacerUse> => uses.map(x => ({
      chain: chainOf(x.c),
      u: x.u,
      i: x.i,
      p: x.p,
      peer: !!x.peer,
      pn: x.pn,
      self: !!x.self,
      selfFolder: x.self === 2,
      peers: x.pr,
      dm: x.dm,
      mmb: x.mmb,
      ph: x.ph,
      pu: !!x.pu,
    }));
    const placerInputB = (name: string, placerUses: Array<PlacerUse>, traced: boolean): PlacerInput => {
      const r = rec(name);
      const first: Record<string, number> = {};
      if (firstB !== null) {
        // the root's order at B (walk.ts)
        // (one lookup per ident, not per use)
        const seen = new Set<string>();
        for (const x of placerUses) {
          if (seen.has(x.i))
            continue;
          seen.add(x.i);
          const f = firstB.get(keyOf(name, x.i));
          if (f !== undefined)
            first[x.i] = f;
        }
      } else {
        for (const [ident, [f]] of Object.entries(r?.pref ?? {}))
          first[ident] = f;
      }
      return {
        name,
        uses: placerUses,
        first,
        nested: r?.nested,
        posOf: (c, n, ident) => walkPos(c, n, ident, 0),
        rootWindows: Object.values<any>(r?.pref ?? {}).some(p => p.length >= 5),
        walkChanged,
        firstAtB: firstB !== null,
        rootKnownBefore: rootWalkKnownBefore,
        walkKeeps: (c: string, ident: string) => walkKeeps(c, name, ident),
        walkStale: (c: string, ident: string) => walkStale(c, name, ident),
        walkB: c => nestedB.at(c, name),
        hostsA: hostsAOf(name),
        trace: traced ? (msg: string) => process.stderr.write(`[nm-delta trace ${name}] ${msg}\n`) : undefined,
        // (the placer asks for the folders of its chains, whose cached records are found by identity)
        locs: c => {
          const cached = chainCache?.get(c);
          return cached !== undefined ? cached.locs : containersB.get(c)?.[1];
        },
        locsUnknown: c => newFolders.has(c),
        selfCopyHost: c => selfCopies.get(c),
        passOf: passOfB,
        resolvedOf: (n, f) => resolvedOfB(n, f, name),
        peerNamesOf: peerNamesOfContainer,
        provides: (c, n) => getUses(n).some(x => !x.peer && x.c === c),
        holder: (c, n) => {
          // the dependency-mismatch rule reads another name's current folders; if that name is
          // still to be placed, `name` is placed again once it moves (dmWatchers)
          let w = dmWatchers.get(n);
          if (!w) {
            w = new Set();
            dmWatchers.set(n, w);
          }
          w.add(name);
          const h = hostOf(n);
          return h.get(c) ?? ((usesB.get(n) ?? rec(n)?.uses ?? []).some(x => x.self && x.c === c) ? `self` : null);
        },
      };
    };
    // Hoisting passes per name and container (placer `passes`, read by the placement of the names that peer on
    // it): a name placed here has its placement's; any other is placed once on its current uses
    const passesB = new Map<string, Map<string, number> | null>();
    // and tree A's: each name placed on tree A's own uses, folders and walk order (its peers' passes and
    // placements tree A's too), to tell a pass at B that changed (see below). A placement that cannot be made
    // stops; one the placer is not sure of reads as not known
    const passesA = new Map<string, Map<string, number> | null>();
    const resolvedA = new Map<string, Map<string, string> | null>();
    const placeA = (n: string) => {
      if (passesA.has(n))
        return;
      // a name still being placed (a peer cycle) reads as not known
      passesA.set(n, null);
      resolvedA.set(n, null);
      const r = rec(n);
      if (!r || r.unsupported || r.uses.length === 0 || n.endsWith(`$wsroot$`))
        return;
      const prevSink = setSink(null);
      try {
        getUses(n);
        const usesA = [...toPlacerUses((r.uses as Array<Use>).map(mkUse)), ...ghostUsesOf(n)];
        const first: Record<string, number> = {};
        for (const [ident, [f]] of Object.entries<any>(r.pref ?? {}))
          first[ident] = f;
        const res = placeName({
          ...placerInputB(n, usesA, false),
          first,
          firstAtB: false,
          walkB: undefined,
          passOf: (c, m) => {
            placeA(m);
            return passesA.get(m)?.get(c);
          },
          resolvedOf: (m, f) => {
            placeA(m);
            return resolvedA.get(m)?.get(f);
          },
          provides: (c, m) => (rec(m)?.uses ?? []).some(x => !x.peer && x.c === c),
          holder: (c, m) => hostsAOf(m).get(c) ?? ((rec(m)?.uses ?? []).some(x => x.self && x.c === c) ? `self` : null),
        });
        if (!res.unsupported) {
          passesA.set(n, res.passes);
          resolvedA.set(n, res.resolved);
        }
      } catch (e) {
        throw new Guard(`${n}: the hoisting passes of tree A cannot be told (${(e as Error).message})`);
      } finally {
        setSink(prevSink);
      }
    };
    const passesAOf = (n: string): Map<string, number> | null => {
      placeA(n);
      return passesA.get(n) ?? null;
    };
    // where each placed name's uses went (placer `resolved`), read by the names whose users list it as a peer;
    // those are placed again when it changes
    const resolvedB = new Map<string, Map<string, string> | null>();
    const resolvedWatchers = new Map<string, Set<string>>();
    function resolvedOfB(n: string, f: string, reader: string): string | undefined {
      let w = resolvedWatchers.get(n);
      if (!w) {
        w = new Set();
        resolvedWatchers.set(n, w);
      }
      w.add(reader);
      if (!resolvedB.has(n))
        passOfB(``, n);
      return resolvedB.get(n)?.get(f);
    }
    function passOfB(c: string, n: string): number | undefined {
      if (!passesB.has(n)) {
        passesB.set(n, null);
        resolvedB.set(n, null);
        const r = rec(n);
        let out: Map<string, number> | null = null;
        if (r && !r.unsupported && r.uses.length > 0 && !n.endsWith(`$wsroot$`)) {
          // (rules.ts: a side placement for another name's peer passes records nothing)
          const prevSink = setSink(rulesEnabled() ? newSink() : null);
          try {
            const res = placeName(placerInputB(n, [...toPlacerUses(getUses(n)), ...ghostUsesOf(n)], false));
            if (!res.unsupported) {
              out = res.passes;
              resolvedB.set(n, res.resolved);
            }
          } catch (e) {
            if (!(e instanceof Guard))
              throw e;
          } finally {
            setSink(prevSink);
          }
        }
        passesB.set(n, out);
      }
      return passesB.get(n)?.get(c);
    }
    const histPlaced = new Set<string>();
    // uses of nodes Yarn merged away (bake `gh`, placer.ts GhostUse): a name is placed with them, and they are checked
    // once placement settles
    const ghostPlaced = new Set<string>();
    function ghostUsesOf(name: string): Array<PlacerUse> {
      const r = rec(name);
      if (!r?.gh || r.gh.length === 0)
        return [];
      const prio = new Map(r.uses.map(x => [x.i, x.p]));
      return ghostPlacerUses(r.gh, c => chainOf(c), i => prio.get(i) ?? 0);
    }
    let rounds = 0;
    let placements = 0;
    const unsettled = new Map<string, string>();
    const pending = new Set(S);
    chainCache = new Map();
    // what the loop below reads of the seeds, which it does not change: per name the users whose dependency
    // templates name it, the users that go, and per ident the names the lockfile installs it as
    const templateUsers = new Map<string, Array<string>>();
    for (const [ident, deps] of depTemplates) {
      for (const n of new Set(deps.map(d => d.name))) {
        let l = templateUsers.get(n);
        if (!l) {
          l = [];
          templateUsers.set(n, l);
        }
        l.push(ident);
      }
    }
    // and the changed users whose peers name it (their peer uses), and the unchanged ones whose peer uses of it
    // follow a changed provider (providerChanged)
    for (const [ident, peers] of [...peerTemplates, ...peerRefresh]) {
      for (const n of peers) {
        let l = templateUsers.get(n);
        if (!l) {
          l = [];
          templateUsers.set(n, l);
        }
        if (!l.includes(ident))
          l.push(ident);
      }
    }
    const goneUsers: Array<string> = [];
    for (const [ident, {from, to}] of userChanges)
      if (from !== null && to === null)
        goneUsers.push(ident);
    const goneIndex = new Map(goneUsers.map((ident, k) => [ident, k]));
    // the name of a user ident, kept (not a new slice per user and placement)
    const userNames = new Map<string, string>();
    const userNameOf = (ident: string) => {
      let n = userNames.get(ident);
      if (n === undefined) {
        n = nameOfIdent(ident);
        userNames.set(ident, n);
      }
      return n;
    };
    // virtual-instance priority inputs: tree A's per name, and per peer-decision object its signature and JSON
    const virtualFromBake = new Map<string, {wsA: Map<string, Set<string>>, bakeP: Map<string, number>}>();
    // uses an unchanged user lost in an earlier round because its folder stopped holding it (name, user, folder,
    // ident): if the folder holds the user again, the use is the one it had, history and all (optimism@0.18.0 in
    // @post-office/message-template-contracts, gone for one round while the package's new @apollo/client was placed)
    const awayUses = new Map<string, Use>();
    const awayKey = (name: string, u: string, c: string, i: string) => `${name}\u0000${u}\u0000${c}\u0000${i}`;
    // the same uses (peer ones too) per name and user: once the user has left every folder it had a use of the name
    // in, the name's uses no longer name it, and the user's folder coming back (its move places the name again)
    // finds them here (cpu-features@0.0.10, gone for one round while ssh2 1.17.0 replaced ssh2 1.15.0, its only
    // user, at dockerode: buildcheck and its nested node-gyp lost their only user)
    const awayByName = new Map<string, Map<string, Map<string, Use>>>();
    const putAway = (name: string, x: Use) => {
      let byU = awayByName.get(name);
      if (!byU)
        awayByName.set(name, byU = new Map());
      let l = byU.get(x.u);
      if (!l)
        byU.set(x.u, l = new Map());
      l.set(`${x.c}\u0000${x.i}\u0000${x.peer ?? 0}`, x);
    };
    const peerSigs = new WeakMap<Record<string, string>, string>();
    const peerJsons = new WeakMap<Record<string, string>, string>();
    const keyNames = new Map<string, Array<string>>();
    for (const e of keyedEntries) {
      let l = keyNames.get(e.resolution);
      if (!l) {
        l = [];
        keyNames.set(e.resolution, l);
      }
      for (const k of e.keys)
        l.push(k.slice(0, k.indexOf(`@`, 1)));
    }
    while (pending.size > 0) {
      if (++rounds > MAX_ROUNDS)
        throw new Guard(`placement did not settle in ${MAX_ROUNDS} rounds`);
      const batch = [...pending];
      pending.clear();
      for (const name of batch) {
        if (rulesEnabled()) {
          const sk = newSink();
          placementHits.set(name, sk);
          setSink(sk);
        }
        const r = rec(name);
        // Regenerate uses of users whose folders or dependencies changed
        let uses = getUses(name);
        const regenerated: Array<Use> = [];
        const usersInS = new Set<string>();
        // the uses of each user, in order (one pass instead of a filter per user); whether the user's name is
        // affected is the same for all its uses, an alias folder's per use; it joins at its first such use
        const byUser = new Map<string, {list: Array<Use>, nameInS: boolean, added: boolean}>();
        const goneHere: Array<string> = [];
        for (const x of uses) {
          let g = byUser.get(x.u);
          if (!g) {
            g = {list: [], nameInS: S.has(userNameOf(x.u)), added: false};
            byUser.set(x.u, g);
            if (goneIndex.has(x.u))
              goneHere.push(x.u);
          }
          g.list.push(x);
          if (g.added || containersB.get(x.c)?.[2])
            continue;
          // a user's folders are placed under its own name and every alias it is installed as
          const alias = aliasOfContainer(x.c);
          if (g.nameInS || (alias !== null && S.has(alias))) {
            usersInS.add(x.u);
            g.added = true;
          }
        }
        for (const ident of templateUsers.get(name) ?? [])
          usersInS.add(ident);
        // unchanged users with no use of the name left, which had one in a folder they left in an earlier round
        const awayHere = awayByName.get(name);
        if (awayHere)
          for (const u of awayHere.keys())
            if (!byUser.has(u) && !userChanges.has(u))
              usersInS.add(u);
        // gone users, in their order: one without uses of the name changes nothing here
        if (goneHere.length > 1)
          goneHere.sort((x, y) => goneIndex.get(x)! - goneIndex.get(y)!);
        for (const ident of goneHere)
          usersInS.add(ident);
        if (usersInS.size > 0) {
          const keep = uses.filter(x => !usersInS.has(x.u));
          for (const u of usersInS) {
            const uname = nameOfIdent(u);
            const change = userChanges.get(u);
            // the folders holding the user, under its own name and every alias the lockfile installs it as
            // (`string-width-cjs@npm:string-width@^4.2.0` puts string-width in node_modules/string-width-cjs)
            const userNames = new Set([uname, ...(keyNames.get(u) ?? [])]);
            let templates: Array<Use>;
            if (change && change.to !== null) {
              templates = depTemplates.get(u)!.filter(d => d.name === name).map(d => mkUse({c: ``, u, i: d.ident, p: 0, r: d.descriptor, pn: d.pn && d.pn.length > 0 ? d.pn : undefined}));
              // a peer use: what it resolves to is decided per folder
              if (peerTemplates.get(u)?.includes(name))
                templates.push({c: ``, u, i: ``, p: 0, peer: 1});
            } else if (change && change.to === null) {
              templates = [];
            } else {
              // an unchanged user: its uses stay wherever one of its folders (under any alias) still
              // holds it; only folders it newly occupies get uses, built from its ordinary ones
              // (no use of the name left: the ones it had where it left, kept where it is back, templates elsewhere)
              const one = byUser.get(u)?.list ?? [...(awayHere?.get(u)?.values() ?? [])];
              if (!byUser.has(u))
                awayHere?.delete(u);
              const stillHeld = (c: string) => {
                const alias = aliasOfContainer(c);
                const info = containersB.get(c);
                if (alias === null || !info || info[2])
                  return true;
                return hostOf(alias).get(info[0] ?? ``) === u;
              };
              // a provider of the peer changed (providerChanged): the user's peer uses of the name in every folder
              // that holds it come from the peer decisions of the uses resolving there, as a changed package's do
              // (a user that also depends on the name has no peer edge of it: nothing to rebuild)
              if (peerRefresh.get(u)?.has(name) && !one.some(x => !x.peer && !x.self)) {
                ruleHit(`peer-uses-rebuilt`, name);
                for (const x of one)
                  if (!x.peer && stillHeld(x.c))
                    regenerated.push(x);
                for (const [host, hostName] of userHostsOf(u)) {
                  const folder = folderOf(host, hostName);
                  // (a folder new at B, as the templates below record it)
                  const known = containersB.get(folder);
                  if (!known || (!known[2] && devirt(known[1][0] ?? ``) !== u)) {
                    containersB.set(folder, [host, [u], 0]);
                    newFolders.add(folder);
                    const hostRec = rec(hostName);
                    if (hostRec)
                      state.mergeContainers(hostRec, containersB);
                  }
                  const idents = peerIdentsByParent(host, hostName, u, name);
                  if (idents === null)
                    throw new Guard(`${u} in ${folder}: cannot tell what its peer ${name} resolves to after its provider changed`);
                  for (const i of idents)
                    regenerated.push({c: folder, u, i, p: 0, peer: 1});
                }
                continue;
              }
              const droppedPeers: Array<Use> = [];
              let backAfterGap = false;
              for (const x of one) {
                if (stillHeld(x.c)) {
                  regenerated.push(x);
                  backAfterGap ||= !byUser.has(u);
                } else {
                  if (!x.peer)
                    awayUses.set(awayKey(name, x.u, x.c, x.i), x);
                  else
                    droppedPeers.push(x);
                  putAway(name, x);
                }
              }
              if (backAfterGap)
                ruleHit(`use-back-after-gap`, name);
              const have = new Set(one.filter(x => stillHeld(x.c)).map(x => x.c));
              // A folder where tree A gave the user no use of the name, and which still holds it, stays without
              // one: a peer the user takes in one folder is not provided in another (debug@3's optional
              // supports-color comes only from parents that depend on it, nodemon@2's). A folder whose A uses
              // were dropped in an earlier round (the user moved away and back) gets them again from templates.
              const foldersA = new Set<string>();
              const usedA = usedAtA(name);
              for (const n of userNames) {
                const hosts = hostOf(n);
                for (const [f, host] of foldersOfIdentA(n, u)) {
                  foldersA.add(f);
                  if (hosts.get(host) === u && !usedA.has(`${u}\u0000${f}`))
                    have.add(f);
                }
              }
              // A folder that goes, whose instances now land in another folder of the user that stays (hoist.ts
              // merges them there): their peer goes along, as hoist.ts counts peer dependents from the dependency
              // graph and the bake records a peer use per distinct ident across a folder's instances (0723-00+c2:
              // @storybook/addon-webpack5-compiler-swc's swc-loader, which peers on @swc/core 1.11.22, merges into
              // node_modules/swc-loader once the root holds 1.11.22)
              for (const x of droppedPeers) {
                const alias = aliasOfContainer(x.c);
                const hostA = containersB.get(x.c)?.[0];
                if (alias === null || hostA === undefined || hostA === null)
                  continue;
                const hA = hostsAOf(alias);
                const hB = hostOf(alias);
                for (const y of getUses(alias)) {
                  if (y.peer || y.i !== u)
                    continue;
                  const chain = chainOf(y.c);
                  if (chain.find(c => hA.has(c)) !== hostA)
                    continue;
                  const at = chain.find(c => hB.has(c));
                  if (at === undefined || hB.get(at) !== u)
                    continue;
                  const folder = folderOf(at, alias);
                  if (folder === x.c || !have.has(folder) || regenerated.some(z => z.peer && z.u === u && z.c === folder && z.i === x.i))
                    continue;
                  ruleHit(`peer-use-follows-merge`, name);
                  regenerated.push({...x, c: folder});
                }
              }
              // A folder that goes while every folder holding the user at B is one it keeps: its instances merge into
              // one of those (hoist.ts adds the node's references to the one of the same ident there and drops it),
              // but what the root's pass had hoisted out of the node stays where it went. That is the kept folder's own
              // when the user's dependency on the name resolves its peers alike there; where it does not (another
              // virtual instance), the merged-away instance's dependency is not modelled (0609-00+12h-c576: root
              // @storybook/react 8.6.14 gives the root to 9.1.16 and merges into platform/node_modules/@storybook/react,
              // whose @storybook/components takes platform's storybook 8.6.14; Yarn keeps the peerless shims at the root)
              if (have.size > 0) {
                const goneRegular = one.filter(x => !x.peer && !x.self && !stillHeld(x.c));
                if (goneRegular.length > 0 && userHostsOf(u).every(([host, hostName]) => have.has(folderOf(host, hostName)))) {
                  const peerIdents = (x: Use) => JSON.stringify(Object.entries(x.pr ?? {}).map(([pn, spec]) => [pn, spec.split(`|`)[2] ?? spec]).sort());
                  for (const x of goneRegular) {
                    const want = peerIdents(x);
                    if (!regenerated.some(z => !z.peer && z.u === u && z.i === x.i && have.has(z.c) && peerIdents(z) === want)) {
                      throw new Guard(`${name}: ${u} leaves ${x.c} and merges into a folder it keeps, where its ${name} resolves other peers (the merged-away instance's ${name} is not modelled)`);
                    }
                  }
                }
              }
              const seen = new Set<string>();
              templates = [];
              let peerTpl: Use | null = null;
              for (const x of one) {
                if (x.self)
                  continue;
                if (x.peer) {
                  peerTpl ??= x;
                  continue;
                }
                const k = `${x.i}\u0000${x.peer ?? 0}`;
                if (!seen.has(k)) {
                  seen.add(k);
                  templates.push({...x});
                }
              }
              if (peerTpl !== null) {
                // A new folder takes the peer only when tree A gives one answer for the user: every folder
                // of it took the same ident, or the uses that now resolve to the new folder agree on it
                const tpl = peerTpl;
                const peerAt = new Map<string, string>();
                for (const x of one)
                  if (x.peer && foldersA.has(x.c))
                    peerAt.set(x.c, peerAt.has(x.c) && peerAt.get(x.c) !== x.i ? `\u0000` : x.i);
                const answers = new Set<string>();
                for (const f of foldersA)
                  answers.add(peerAt.get(f) ?? `-`);
                const unanimous = answers.size === 1 ? [...answers][0] : null;
                templates.push({...tpl});
                // per alias: host -> what the uses resolving to the user's folder there say (null: unknown)
                const byHost = new Map<string, Map<string, Set<string> | null>>();
                (templates as any).peerFor = (host: string, hostName: string): string | Array<string> => {
                  let m = byHost.get(hostName);
                  if (!m) {
                    m = new Map();
                    const hosts = hostOf(hostName);
                    for (const y of getUses(hostName)) {
                      if (y.peer || y.i !== u)
                        continue;
                      let at: string | null = null;
                      for (const c of chainOf(y.c)) {
                        if (hosts.has(c)) {
                          at = c;
                          break;
                        }
                      }
                      if (at === null)
                        continue;
                      // `n|j|ident`: the user lists the peer, so the target takes what the user resolves (`-`:
                      // none); a peer the user passes through (`t|...`) is decided further up, not followed here
                      const spec = y.pr?.[name];
                      const known = m.has(at) ? m.get(at)! : new Set<string>();
                      if (known === null || spec === undefined || !spec.startsWith(`n|`)) {
                        m.set(at, null);
                        continue;
                      }
                      known.add(spec.split(`|`)[2]);
                      m.set(at, known);
                    }
                    byHost.set(hostName, m);
                  }
                  const wants = m.get(host);
                  if (wants && wants.size === 1)
                    return [...wants][0];
                  if (unanimous !== null && unanimous !== `\u0000`)
                    return unanimous;
                  // which instance lands in the new folder is not known: every answer tree A has for the user is
                  // tried when the name is placed, and the placement must not depend on it
                  if (answers.has(`\u0000`))
                    throw new Guard(`${u} takes two idents of peer ${name} in one folder`);
                  return [...answers].sort();
                };
              }
              (templates as any).skip = have;
            }
            if (templates.length === 0)
              continue;
            const skip: Set<string> | undefined = (templates as any).skip;
            const peerFor: ((host: string, hostName: string) => string | Array<string>) | undefined = (templates as any).peerFor;
            const userHosts = userHostsOf(u);
            for (const [host, hostName] of userHosts) {
              const folder = folderOf(host, hostName);
              if (skip?.has(folder))
                continue;
              const known = containersB.get(folder);
              if (!known || (!known[2] && devirt(known[1][0] ?? ``) !== u)) {
                containersB.set(folder, [host, [u], 0]);
                newFolders.add(folder);
                const hostRec = rec(hostName);
                if (hostRec)
                  state.mergeContainers(hostRec, containersB);
              }
              const peerIdent = peerFor ? peerFor(host, hostName) : null;
              for (const tpl of templates) {
                if (tpl.peer && tpl.i === ``) {
                  for (const i of peerIdentsAt(host, hostName, u, name, folder))
                    regenerated.push({c: folder, u, i, p: 0, peer: 1});
                  continue;
                }
                let alts: Array<string> | undefined;
                if (peerFor && tpl.peer) {
                  if (Array.isArray(peerIdent)) {
                    alts = peerIdent;
                    tpl.i = peerIdent.find(x => x !== `-`)!;
                  } else {
                    if (peerIdent === null || peerIdent === `-`)
                      continue;
                    tpl.i = peerIdent;
                  }
                  ruleHit(`peer-new-folder-from-tree-a`, name);
                }
                const use: Use = mkUse({...tpl, c: folder});
                use.alts = alts;
                // tree A's hoisting history belongs to the old folder
                use.dm = undefined;
                use.mmb = undefined;
                use.rm = undefined;
                use.ph = undefined;
                if (use.pn && use.pn.length > 0)
                  use.pr = peerSpecFor(folder, u, use.pn, name);
                // the user is back in a folder it left in an earlier round: the use it had there, with tree A's
                // history, when nothing it was decided from differs
                const back = use.peer ? undefined : awayUses.get(awayKey(name, u, folder, use.i));
                if (back && back.r === use.r && back.p === use.p && JSON.stringify(back.pn ?? []) === JSON.stringify(use.pn ?? []) && JSON.stringify(back.pr ?? {}) === JSON.stringify(use.pr ?? {})) {
                  use.dm = back.dm;
                  use.mmb = back.mmb;
                  use.rm = back.rm;
                  use.ph = back.ph;
                  if (back.mmb || back.dm || back.ph !== undefined)
                    ruleHit(`use-back-in-folder`, name);
                }
                regenerated.push(use);
              }
            }
          }
          // a changed package's peer uses come from the peer decisions of the uses resolving to it: when those
          // change here, its peer names are placed again (their peer uses are built from these)
          // (and an unchanged package's whose peer uses follow a changed provider)
          if (peerTemplates.size > 0 || peerRefresh.size > 0) {
            const sig = (l: Array<Use>, i: string) => JSON.stringify(l.filter(x => !x.peer && x.i === i).map(x => [x.c, x.pn ?? [], x.pr ?? {}]).sort((m, n) => (m[0] as string) < (n[0] as string) ? -1 : 1));
            const before = uses;
            const after = [...keep, ...regenerated];
            for (const i of new Set(after.filter(x => !x.peer && (peerTemplates.has(x.i) || peerRefresh.has(x.i))).map(x => x.i))) {
              if (sig(before, i) === sig(after, i))
                continue;
              for (const pn of [...(peerTemplates.get(i) ?? []), ...(peerRefresh.get(i) ?? [])])
                if (pn !== name)
                  pending.add(pn);
            }
          }
          uses = [...keep, ...regenerated];
          usesB.set(name, uses);
        }
        // focused: a peer decision that read whether a user in a folder has a peer use of this name (unprovidedPeer)
        // is made again when that changed here, and the deciding name is placed again
        const watched = peerUseWatch.get(name);
        if (watched) {
          for (const w of watched.values()) {
            if (hasPeerUse(name, w.c, w.u) === w.had)
              continue;
            w.had = !w.had;
            for (const n of [...w.names]) {
              if (n === name)
                continue;
              let again = false;
              for (const x of getUses(n)) {
                if (x.peer || !x.pn?.includes(name) || !chainOf(x.c).includes(w.c))
                  continue;
                const prA = x.pr?.[name];
                x.pr = peerSpecFor(x.c, x.u, x.pn, n);
                if (x.pr[name] === prA)
                  continue;
                if (x.ph !== undefined) {
                  stopIfPassedPastOther(x, n, name, [prA, x.pr?.[name]]);
                  x.ph = undefined;
                }
                again = true;
              }
              if (again) {
                ruleHit(`focus-peer-use-back`, n);
                addSeed(n);
                pending.add(n);
              }
            }
          }
        }
        // self-references of the name's idents in alias folders
        if (syncSelf(name)) {
          ruleHit(`alias-self-sync`, name);
          uses = getUses(name);
        }

        // hoist priority: 1 when a workspace uses the ident
        // (one container lookup per use for this and the placer's chains)
        const infos = uses.map(x => chainInfoOf(x.c));
        // (uses grouped by ident: one lookup per use)
        const prio = new Map<string, {p: number, set: Array<Use>}>();
        for (let k = 0; k < uses.length; k++) {
          const x = uses[k];
          let g = prio.get(x.i);
          if (!g) {
            g = {p: 0, set: []};
            prio.set(x.i, g);
          }
          const v = isExternalSoft(x.i) ? 2 : infos[k].ws ? 1 : 0;
          if (v > g.p)
            g.p = v;
          // a peer use takes its target's priority too: buildPreferenceMap sets the entry's priority from the node
          // on peer edges as well, and a peer use moved to another ident keeps tree A's (townsquare
          // 0925-0340-rs-10bac6: the `*` users of @types/node move from 24.12.4 to 26.6.2, a peer use among them
          // kept 24.12.4's workspace priority 1, so 26.6.2 outranked it at the root; Yarn's 26.6.2 has 0)
          if (!(x.pn && x.pn.length > 0) && (!x.peer || x.i !== ``))
            g.set.push(x);
        }
        for (const g of prio.values()) {
          for (const x of g.set) {
            if (x.peer && x.p !== g.p)
              ruleHit(`peer-use-priority-at-b`, name);
            x.p = g.p;
          }
        }

        // A target with peers has its virtual instance's priority: 1 when the instance is shared with a
        // workspace's. Yarn deduplicates virtual instances with the same resolved dependencies, so an instance is
        // shared only with a workspace use of the ident whose peers resolve to the same idents: none at B gives 0;
        // one at B, while every peer target is a package without peers (one locator per ident), gives 1; tree A's
        // value stands while its sharing is unchanged. Else the priority is not known (`pu`)
        {
          const isWsB = (c: string) => !!containersB.get(c)?.[2];
          const isWsA = (c: string) => !!r?.containers?.[c]?.[2] || isWsB(c);
          const virtualUse = (x: Use) => !x.peer && !!x.pn && x.pn.length > 0;
          const peerSig = (x: Use) => {
            if (!x.pr)
              return ``;
            let sig = peerSigs.get(x.pr);
            if (sig === undefined) {
              sig = Object.entries(x.pr).map(([pname, v]) => `${pname}=${v.split(`|`)[2] ?? v}`).sort().join(`,`);
              peerSigs.set(x.pr, sig);
            }
            return sig;
          };
          const wsSigs = (list: Array<Use>, isWs: (c: string) => boolean) => {
            const m = new Map<string, Set<string>>();
            for (const x of list) {
              if (!virtualUse(x) || !isWs(x.c))
                continue;
              let l = m.get(x.i);
              if (!l) {
                l = new Set();
                m.set(x.i, l);
              }
              l.add(peerSig(x));
            }
            return m;
          };
          const prJson = (pr: Record<string, string> | undefined) => {
            if (!pr)
              return `{}`;
            let j = peerJsons.get(pr);
            if (j === undefined) {
              j = JSON.stringify(pr);
              peerJsons.set(pr, j);
            }
            return j;
          };
          const keyOf = (x: Use) => `${x.c}\u0000${x.u}\u0000${x.i}\u0000${prJson(x.pr)}`;
          const wsB = wsSigs(uses, isWsB);
          const setKey = (l: Set<string> | undefined) => [...(l ?? [])].sort().join(`\n`);
          // what tree A's record says (fixed for the name: read once however often it is placed)
          let fromBake = virtualFromBake.get(name);
          if (!fromBake) {
            const wsA = wsSigs((r?.uses ?? []) as Array<Use>, isWsA);
            const bakeP = new Map<string, number>();
            for (const x of (r?.uses ?? []) as Array<Use>)
              if (virtualUse(x) && !isWsA(x.c))
                bakeP.set(keyOf(x), x.p);
            fromBake = {wsA, bakeP};
            virtualFromBake.set(name, fromBake);
          }
          const {wsA, bakeP} = fromBake;
          // every peer resolves to nothing or to a package without peers: the same idents are the same locators
          const plainPeers = (x: Use) => Object.entries(x.pr ?? {}).every(([pname, v]) => {
            const h = v.split(`|`)[2] ?? `-`;
            return h === `-` || peersOfIdent(pname, h, entryByResolutionB(h)).length === 0;
          });
          for (const x of uses) {
            if (!virtualUse(x) || isWsB(x.c))
              continue;
            delete x.pu;
            const p0 = x.p;
            const sig = peerSig(x);
            const bp = bakeP.get(keyOf(x));
            const inA = wsA.get(x.i)?.has(sig) ?? false;
            const inB = wsB.get(x.i)?.has(sig) ?? false;
            if (bp !== undefined && (bp === 1) !== inA) {
              // the peer resolutions do not explain tree A's value: it stands only while nothing changed
              if (setKey(wsA.get(x.i)) === setKey(wsB.get(x.i)))
                x.p = bp;
              else
                x.pu = 1;
            } else if (!inB) {
              x.p = 0;
            } else if (bp === 1 || plainPeers(x)) {
              // (an ident new at B takes its peer names from the lockfile with Yarn's implicit `@types` peers, W19)
              x.p = 1;
            } else {
              x.pu = 1;
            }
            if (x.pu) {
              counts.virtualPrioUnknown = (counts.virtualPrioUnknown ?? 0) + 1;
              ruleHit(`virtual-prio-unknown`, name);
            } else if (x.p !== p0) {
              counts.virtualPrioSet = (counts.virtualPrioSet ?? 0) + 1;
              ruleHit(`virtual-prio-set`, name);
            }
          }
        }

        // Yarn's last round refused some moves (`mmb`) for reasons rooted in how the user's folder came about.
        // When that folder gains or loses users of its package below its host (a new jest-runner under jira
        // also bringing jest-watcher there), the history differs at B and the refusals may not hold
        const historyChanged = (x: Use): string | undefined => {
          if (!x.mmb || x.mmb.length === 0)
            return undefined;
          const alias = aliasOfContainer(x.c);
          if (alias === null || !S.has(alias))
            return undefined;
          const host = containersB.get(x.c)?.[0];
          if (host === undefined || host === null)
            return undefined;
          const below = (c: string) => host === `` || c === host || c.startsWith(`${host}/`);
          const usersOf = (l: Array<Use>) => l.filter(y => !y.peer && y.i === x.u && below(y.c)).map(y => `${y.c}\u0000${y.u}`).sort().join(`\n`);
          const before = usersOf(rec(alias)?.uses as Array<Use> ?? []);
          const after = usersOf(getUses(alias));
          return before === after ? undefined : `the users of ${x.u} below ${host || '<root>'} change at B (its folder's hoisting history is not tree A's)`;
        };
        // only a use the name's own folders above could serve, from a folder new at B
        const mmsOf = uses.map((x, k) => {
          const mms = !x.peer && !x.self && !infos[k].ws && infos[k].chain.length > 2 && folderIsNew(x.c) && [...hostOf(name).values()].includes(x.i)
            ? derivedShadows(name, uses, x)
            : null;
          if (mms && traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: derived shadow refusals at ${mms.map(c => c || '<root>').join(', ')}\n`);
          return mms;
        });
        // Yarn's first round hoists to the root along every parent path of a package (hoist.ts clones a node per
        // parent, decoupleGraphNode), before the host's own pass: a dependency moves to the root from any path on
        // which no package between holds another ident of the name (the shadow check; round 1 has no mismatch
        // check). The host's pass then finds the name used (usedDependencies, "filled by") and takes no other
        // ident of it. A new folder below the host (jira/node_modules/jest-runner once the root takes jest-runner
        // 29.7.0) can open such a path to a package tree A's last round held back (jest-watcher's ansi-escapes
        // 4.3.2). Whether one exists: walk up from the user through users of each package inside the host, each
        // not held at the root (else its path runs from the root) and without another ident of the name.
        // `needNew`: only paths through a folder tree A did not have. `anyRoot`: whatever the root holds now (the
        // question is whether the root could take x.i in round 1). null: not decidable here.
        const roundOneRoute = (x: Use, atB: boolean, needNew: boolean, anyRoot = false): boolean | null => {
          const host = containersB.get(x.c)?.[0];
          if (host === undefined || host === null || host === `` || containersB.get(host)?.[0] !== ``)
            return null;
          if (x.peer || x.self || (x.pn && x.pn.length > 0))
            return null;
          // at B the answer reads other names' uses and root folders, which may still change while placement
          // settles: `name` is placed again when one of them moves (dmWatchers)
          const watch = (n: string) => {
            if (!atB || n === name)
              return;
            let w = dmWatchers.get(n);
            if (!w) {
              w = new Set();
              dmWatchers.set(n, w);
            }
            w.add(name);
          };
          const rootHolder = (n: string) => {
            watch(n);
            return (atB ? hostOf(n) : hostsAOf(n)).get(``);
          };
          if (!anyRoot && rootHolder(name) !== x.i)
            return null;
          const usesOf = (n: string): Array<Use> => {
            watch(n);
            return atB ? getUses(n) : (rec(n)?.uses as Array<Use> | undefined ?? []);
          };
          const below = (c: string) => c.startsWith(`${host}/`);
          const nameUses = usesOf(name);
          // at B a peer counts as another ident (no path); in tree A it does not (a path): both lean to keeping
          // the recorded refusal
          const shadows = (ident: string, c?: string) => nameUses.some(z => z.u === ident && (c === undefined || z.c === c) && !z.self && z.i !== x.i && (atB || !z.peer));
          const seen = new Set<string>();
          let frontier: Array<[string, boolean]> = [[x.u, false]];
          let steps = 0;
          while (frontier.length > 0) {
            const next: Array<[string, boolean]> = [];
            for (const [v, sawNew] of frontier) {
              for (const y of usesOf(nameOfIdent(v))) {
                if (y.peer || y.i !== v)
                  continue;
                if (++steps > 20000)
                  return null;
                if (y.c === host) {
                  if (!shadows(y.u, host) && (sawNew || !needNew))
                    return true;
                  continue;
                }
                if (!below(y.c))
                  continue;
                const isNew = atB && hostsAOf(aliasOfContainer(y.c) ?? ``).get(containersB.get(y.c)?.[0] ?? `\u0000`) !== y.u;
                const key = `${y.u}\u0000${sawNew || isNew}`;
                if (seen.has(key))
                  continue;
                seen.add(key);
                if (!y.u.includes(`@workspace:`) && rootHolder(nameOfIdent(y.u)) === y.u)
                  continue;
                if (shadows(y.u))
                  continue;
                next.push([y.u, sawNew || isNew]);
              }
            }
            frontier = next;
          }
          return false;
        };
        // A use retargeted to another ident (an unchanged user's descriptor now resolving to a bumped package) drops
        // tree A's refusals of its old ident (`mmb`). One that hoist.ts's "previously hoisted dependency mismatch"
        // check (getNodeHoistInfo) explains outlives the bump: a dependency the old package gave up (tree A resolves
        // it outside the package's folder, between the folder and the refused one) that the new package still needs
        // with the same ident, still gives up at B, and that the refused folder still resolves to another ident
        // (@whatwg-node/fetch 0.10.8 -> 0.10.13 at post-office and store: its urlpattern-polyfill 10.1.0 sits in the
        // workspace, the root holds 5.0.9). Read at B, so `name` is placed again when such a dependency moves
        // (dmWatchers)
        const carriedOf = (x: Use): Array<string> | undefined => {
          const rm = x.rm;
          if (!rm || x.peer || x.self)
            return undefined;
          const chain = chainOf(x.c);
          const hostsName = hostsAOf(name);
          const h = chain.findIndex(c => hostsName.has(c));
          if (h < 0 || hostsName.get(chain[h]) !== rm.i)
            return undefined;
          const targetFolder = folderOf(chain[h], name);
          const entry = entryByResolutionB(x.i);
          if (!entry)
            return undefined;
          const resolveAt = (hosts: Map<string, string>, from: number) => {
            for (let j = from; j < chain.length; j++) {
              const v = hosts.get(chain[j]);
              if (v !== undefined)
                return v;
            }
            return null;
          };
          const needAtB = (d: string): string | null => {
            const y = getUses(d).find(z => !z.peer && z.u === x.i);
            if (y)
              return y.i;
            return lookupB(descriptorFor(null, d, entry.dependencies[d], x.i))?.resolution ?? null;
          };
          const out: Array<string> = [];
          for (const T of rm.mmb) {
            const t = chain.indexOf(T);
            if (t <= h)
              continue;
            for (const d of Object.keys(entry.dependencies)) {
              if (d === name)
                continue;
              // tree A: the old package's own use of d, from its folder
              const needA = (rec(d)?.uses as Array<Use> | undefined ?? []).find(z => !z.peer && z.c === targetFolder && z.u === rm.i)?.i;
              if (needA === undefined)
                continue;
              const atA = hostsAOf(d);
              if (atA.get(targetFolder) !== undefined || resolveAt(atA, h) !== needA || resolveAt(atA, t) === needA)
                continue;
              if (needAtB(d) !== needA)
                continue;
              let w = dmWatchers.get(d);
              if (!w) {
                w = new Set();
                dmWatchers.set(d, w);
              }
              w.add(name);
              const atB = hostOf(d);
              if (atB.get(targetFolder) !== undefined || resolveAt(atB, h) !== needA || resolveAt(atB, t) === needA)
                continue;
              out.push(T);
              break;
            }
          }
          if (out.length > 0) {
            counts.mismatchCarried = (counts.mismatchCarried ?? 0) + 1;
            if (traceNames.has(name))
              process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: ${rm.i} -> ${x.i} keeps tree A's dependency-mismatch refusals at ${out.map(c => c || '<root>').join(', ')}\n`);
          }
          return out.length > 0 ? out : undefined;
        };
        // A version bump that renames an ident everywhere (no use keeps the old ident at B, tree A holds none of the
        // new one, same dependencies and peers) gives Yarn's hoister a graph of the same shape. A refusal at a folder
        // that held the use's own old ident was about the path there (a shadow on the way), not that folder's
        // package: the renamed use keeps it as an unchanged use keeps its refusals, and the placer's shadow and
        // history checks read it as before (terser 4's acorn 8.18 -> 8.19 below platform, where webpack 4's acorn
        // 6.4.2 sits at platform/node_modules)
        const renameKept = (x: Use): Array<string> | undefined => {
          const rm = x.rm;
          if (!rm || x.mmb || x.peer || x.self)
            return undefined;
          const hostsName = hostsAOf(name);
          const chain = chainOf(x.c);
          const h = chain.findIndex(c => hostsName.has(c));
          if (h < 0 || hostsName.get(chain[h]) !== rm.i)
            return undefined;
          if (getUses(name).some(z => z.i === rm.i))
            return undefined;
          if ([...hostsName.values()].includes(x.i) || ((rec(name)?.uses as Array<Use> | undefined) ?? []).some(z => z.i === x.i))
            return undefined;
          const entry = entryByResolutionB(x.i);
          let old: LockEntry | null = null;
          for (const e of changedEntriesA.values())
            if (e.resolution === rm.i)
              old = e;
          if (!entry || !old)
            return undefined;
          const sig = (e: LockEntry) => JSON.stringify([Object.entries(e.dependencies).sort(), Object.entries(e.peerDependencies).sort(), [...e.peerMeta].sort()]);
          if (sig(old) !== sig(entry))
            return undefined;
          const kept = rm.mmb.filter(T => chain.indexOf(T) > h && hostsName.get(T) === rm.i);
          if (kept.length === 0)
            return undefined;
          ruleHit(`rename-keeps-refusal`, name);
          if (traceNames.has(name))
            process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: ${rm.i} -> ${x.i} renames the ident everywhere and keeps tree A's refusals at ${kept.map(c => c || '<root>').join(', ')}\n`);
          return kept;
        };
        const routedToRoot = new Set<string>();
        // each use's refusals as the first-round path rule leaves them (decided once per placement)
        const mmbOf: Array<Array<string> | undefined> = [];
        const unsureOf: Array<string | undefined> = [];
        // uses refused the root whose every first-round path inside their host is shadowed (placer `r1Shut`)
        const r1ShutOf: Array<boolean> = [];
        const carriedOfK: Array<Array<string> | undefined> = [];
        for (const x of uses) {
          const kept = renameKept(x);
          if (kept)
            x.mmb = kept;
          const carried = carriedOf(x)?.filter(T => !x.mmb?.includes(T));
          carriedOfK.push(carried && carried.length > 0 ? carried : undefined);
          let mmb = x.mmb;
          let mmbUnsure = historyChanged(x);
          if (mmbUnsure !== undefined && mmb!.includes(``) && roundOneRoute(x, true, true) === true && roundOneRoute(x, false, false) === false) {
            mmb = mmb!.filter(T => T !== ``);
            if (mmb.length === 0) {
              mmb = undefined;
              mmbUnsure = undefined;
            }
            counts.roundOneRoutes = (counts.roundOneRoutes ?? 0) + 1;
            routedToRoot.add(x.i);
            ruleHit(`round-one-route-to-root`, name);
            if (traceNames.has(name))
              process.stderr.write(`[nm-delta trace ${name}] ${x.u} at ${x.c}: a new path inside its host takes ${x.i} to <root> in Yarn's first round\n`);
          }
          mmbOf.push(mmb);
          unsureOf.push(mmbUnsure);
          if (mmbUnsure !== undefined)
            ruleHit(`history-changed-unsure`, name);
          // the placer's later-round-shadow rule (roundOneMove) reads tree A's final chain; Yarn's first round at
          // the root walked the user's own parent paths inside its host (csso 4.2.0, hoisted into react-svg-core out of
          // svgo 1.x, which holds css-tree 1.0.0-alpha.37: its css-tree 1.1.3 never reaches the root)
          const shut = !!mmb && mmb.includes(``) && !x.peer && roundOneRoute(x, true, false, true) === false;
          if (shut)
            counts.roundOneShut = (counts.roundOneShut ?? 0) + 1;
          r1ShutOf.push(shut);
        }
        // peer uses whose ident is not known (alts, `-` for none): each answer is tried, and they must agree
        const altUses = uses.filter(x => x.alts);
        let combos = 1;
        for (const x of altUses)
          combos *= x.alts!.length;
        if (combos > 16)
          throw new Guard(`${name}: ${altUses.length} peer uses whose ident is not known`);
        const choice = new Map<Use, string>();
        const placerUsesFor = (): Array<PlacerUse> => uses.map((x, k) => [x, k] as [Use, number]).filter(([x]) => choice.get(x) !== `-`).map(([x, k]) => {
          const mms = mmsOf[k];
          return {
            chain: infos[k].chain,
            u: x.u,
            i: choice.get(x) ?? x.i,
            p: x.p,
            peer: !!x.peer,
            pn: x.pn,
            self: !!x.self,
            selfFolder: x.self === 2,
            peers: x.pr,
            dm: x.dm,
            mmb: mms ? [...new Set([...(mmbOf[k] ?? []), ...mms])] : mmbOf[k],
            mms: mms ?? undefined,
            mmsc: mms ? mmsContainer.get(x) : undefined,
            mmbUnsure: unsureOf[k],
            r1Shut: r1ShutOf[k] || undefined,
            mmd: carriedOfK[k],
            ph: x.ph,
            pu: !!x.pu,
          };
        });
        const ghostUses = ghostUsesOf(name);
        if (ghostUses.length > 0) {
          ghostPlaced.add(name);
          ruleHit(`ghost-uses`, name);
        }
        const withGhosts = (uses: Array<PlacerUse>) => ghostUses.length > 0 ? [...uses, ...ghostUses] : uses;
        // Each refusal of unsure standing either holds or not: when every combination places the name alike,
        // nothing hangs on it (chalk on jestschemas-7a79: jira holds chalk 4.1.2 as its own dependency either way)
        const placeWith = (placerUses: Array<PlacerUse>): PlacerResult => {
          const unsureUses = placerUses.flatMap((u, k) => u.mmbUnsure !== undefined ? [k] : []);
          if (unsureUses.length > 0 && unsureUses.length <= 4) {
            let agreed: PlacerResult | null = null;
            for (let m = 0; m < (1 << unsureUses.length); m++) {
              const variant = placerUses.map((u, k) => {
                const bit = unsureUses.indexOf(k);
                return bit < 0 ? u : {...u, mmbUnsure: undefined, mmb: (m >> bit) & 1 ? u.mms : u.mmb};
              });
              const r = placeName(placerInputB(name, withGhosts(variant), m === 0 && traceNames.has(name)));
              if (r.unsupported || (agreed !== null && !sameHosts(agreed, r))) {
                agreed = null;
                break;
              }
              agreed ??= r;
            }
            if (agreed !== null) {
              counts.unsureAgreed = (counts.unsureAgreed ?? 0) + 1;
              ruleHit(`unsure-refusals-agree`, name);
              return agreed;
            }
          }
          return placeName(placerInputB(name, withGhosts(placerUses), traceNames.has(name)));
        };
        // the first-round path ends at the root's folder of the name, which the rule took as it stood
        const placeChecked = (placerUses: Array<PlacerUse>): PlacerResult => {
          let r = placeWith(placerUses);
          for (const i of routedToRoot)
            if (r.hosts.get(``) !== i && !r.unsupported)
              r = {...r, unsupported: `a new path inside a host takes ${i} to <root> in Yarn's first round, and the root's folder of the name changes`};
          return r;
        };
        const placerUses = placerUsesFor();
        const res = placeChecked(placerUses);
        if (traceNames.has(name)) {
          for (const u of placerUses)
            process.stderr.write(`[nm-delta trace ${name}] use ${u.u} at ${u.chain[0] || `<root>`} -> ${u.i} (p ${u.p}${u.peer ? `, peer` : ``}): chain ${u.chain.slice(0, 4).map(c => c || `<root>`).join(` > `)}${u.chain.length > 4 ? ` ...` : ``}; ph ${u.ph ?? `-`}; peers ${JSON.stringify(u.peers ?? null)}; mmb ${JSON.stringify(u.mmb ?? null)}\n`);
          process.stderr.write(`[nm-delta trace ${name}] hosts ${[...res.hosts].map(([c, i]) => `${c || `<root>`}=${i}`).join(`, `)}${res.unsupported ? `; unsupported ${res.unsupported}` : ``}\n`);
        }
        if (altUses.length > 0) {
          const key = (rr: ReturnType<typeof placeName>) => JSON.stringify([[...rr.hosts].sort(), [...rr.selfHosts].sort(), rr.unsupported]);
          const want = key(res);
          for (let n = 0; n < combos; n++) {
            let rest = n;
            for (const x of altUses) {
              choice.set(x, x.alts![rest % x.alts!.length]);
              rest = Math.floor(rest / x.alts!.length);
            }
            if (key(placeChecked(placerUsesFor())) !== want)
              throw new Guard(`${name}: the placement depends on which peer ${altUses.map(x => `${x.u} at ${x.c}`).join(`, `)} takes`);
          }
          choice.clear();
          ruleHit(`peer-alternatives-agree`, name);
        }
        placements++;
        // A placement that leans on what the placer cannot know (a tie without Yarn's walk order, say) is only
        // final once nothing places the name again: its uses may still change while other names settle (the
        // users of an ident a moved workspace no longer reaches go once their folders do)
        if (res.unsupported)
          unsettled.set(name, res.unsupported);
        else
          unsettled.delete(name);
        passesB.set(name, res.passes);
        {
          const was = resolvedB.get(name);
          const key = (m: Map<string, string> | null | undefined) => m ? [...m].sort().join(`\n`) : ``;
          if (key(was) !== key(res.resolved))
            for (const watcher of resolvedWatchers.get(name) ?? [])
              if (watcher !== name && S.has(watcher))
                pending.add(watcher);
          resolvedB.set(name, res.resolved);
        }
        if (res.passSkips > 0)
          counts.passSkips = (counts.passSkips ?? 0) + res.passSkips;
        // below a history region, tree A's folders stand (checked once placement settles)
        if (r?.hist) {
          for (const X of r.hist) {
            for (const c of [...res.hosts.keys()])
              if (inSubtree(c, X))
                res.hosts.delete(c);
            for (const f of r.folders)
              if (inSubtree(hostOfFolder(f.f), X))
                res.hosts.set(hostOfFolder(f.f), f.i);
          }
          histPlaced.add(name);
          ruleHit(`history-region-kept`, name);
        }

        const before = placed.get(name) ?? hostOf(name);
        // Tree A's record of how far a use's target passed Yarn's peer check (`ph`) stands when `name`, one of its
        // peers, moves only where the check does not see it: hoist.ts compares the node the first package up that
        // does not pass the peer on resolves (the user itself for a peer it lists) with the node each hoisting root
        // up to `ph` resolves. When every one of those folders resolves `name` from the same folder at A and at B,
        // and that is one folder (or no ident there changed), each comparison comes out as at A (root's
        // @typescript-eslint/parser 8.67.0 -> 8.69.0 for eslint-module-utils under studio's eslint-plugin-import,
        // whose parser comes from the root on both sides)
        const phStands = (x: Use, specA: string | undefined, specB: string | undefined, hostsB: Map<string, string>): boolean => {
          if (specA === undefined || specB === undefined)
            return false;
          const [kindA, jA] = specA.split(`|`);
          const [kindB, jB] = specB.split(`|`);
          if (kindA !== kindB || jA !== jB)
            return false;
          const j = Number(jB);
          const chain = chainOf(x.c);
          const top = chain.indexOf(x.ph!);
          if (top < 0)
            return false;
          if (j < 0)
            return kindB === `n`;
          const start = kindB === `n` ? 0 : j;
          if (start > top)
            return true;
          const hostsA = hostsAOf(name);
          const firstHolder = (k: number, hosts: Map<string, string>) => {
            for (let m = k; m < chain.length; m++)
              if (hosts.has(chain[m]))
                return chain[m];
            return null;
          };
          const folders = new Set<string | null>();
          for (let k = start; k <= top; k++) {
            const fa = firstHolder(k, hostsA);
            if (fa !== firstHolder(k, hostsB))
              return false;
            folders.add(fa);
          }
          if (folders.size > 1) {
            // the folder the peer's source resolves `name` from (the same at A and B, checked above)
            const src = firstHolder(start, hostsA);
            const srcA = src === null ? undefined : hostsA.get(src);
            const srcB = src === null ? undefined : hostsB.get(src);
            let otherIdent = false;
            for (const f of folders) {
              if (f === null || hostsA.get(f) === hostsB.get(f))
                continue;
              // hoist.ts compares nodes, and a node of another ident is another node: a folder that holds another
              // ident than the source's at A and at B compares unequal on both sides (confluence's ajv 8.17.1 ->
              // 8.20.0, above babel-loader's ajv 6.12.6 that ajv-keywords 3.5.2 takes as its peer up to the root)
              if (f !== src && srcA !== undefined && srcA === srcB && hostsA.get(f) !== srcA && hostsB.get(f) !== srcB) {
                otherIdent = true;
                continue;
              }
              return false;
            }
            if (otherIdent)
              ruleHit(`peer-record-other-ident`, name);
          }
          return true;
        };
        {
          let changedHosts = before.size !== res.hosts.size;
          for (const [c, i] of res.hosts)
            if (before.get(c) !== i)
              changedHosts = true;
          if (changedHosts)
            for (const watcher of dmWatchers.get(name) ?? [])
              if (watcher !== name && S.has(watcher))
                pending.add(watcher);
          if (changedHosts) {
            const moved = new Set<string>();
            for (const [c, i] of before)
              if (res.hosts.get(c) !== i)
                moved.add(c);
            for (const [c, i] of res.hosts)
              if (before.get(c) !== i)
                moved.add(c);
            // names whose uses decide a peer on `name` through a folder that moved: those registered when their
            // peer decisions were made here, and the packages that declare `name` as a peer below a moved folder
            // (an unchanged user's decision comes from the bake, which registers nothing)
            const peerDeciders = new Set(peerUsers.get(name) ?? []);
            // a package hoisted above a moved folder still has users below it, whose peer decisions go through
            // the folder (@atlassian/logging-opentracing at the root, used by @atlassian/koa-logging-opentracing,
            // which now holds its own node-fetch): every move below the package's host (the uses are checked below)
            const peerAbove = new Set<string>();
            const movedBelow = (host: string) => {
              for (const m of moved)
                if (m !== host && (host === `` || m.startsWith(`${host}/`)))
                  return true;
              return false;
            };
            for (const y of getUses(name)) {
              if (!y.peer || containersB.get(y.c)?.[2])
                continue;
              const alias = aliasOfContainer(y.c);
              if (alias === null || peerDeciders.has(alias))
                continue;
              if (chainOf(y.c).some(c => moved.has(c))) {
                peerDeciders.add(alias);
              } else if (movedBelow(chainOf(y.c)[1] ?? ``)) {
                peerDeciders.add(alias);
                peerAbove.add(alias);
              }
            }
            for (const n of peerDeciders) {
              if (n === name)
                continue;
              let again = false;
              for (const x of getUses(n)) {
                if (x.peer || !x.pn?.includes(name))
                  continue;
                if (!chainOf(x.c).some(c => moved.has(c)))
                  continue;
                placed.set(name, res.hosts);
                const prA = x.pr?.[name];
                x.pr = peerSpecFor(x.c, x.u, x.pn, n);
                // peer uses of the name that follow this decision are built again with it (providerChanged)
                if (x.pr?.[name] !== prA && peerRefresh.get(x.i)?.has(name))
                  pending.add(name);
                if (x.ph !== undefined && !phStands(x, prA, x.pr?.[name], res.hosts)) {
                  stopIfPassedPastOther(x, n, name, [prA, x.pr?.[name]]);
                  x.ph = undefined;
                } else if (x.ph !== undefined) {
                  ruleHit(`peer-record-kept-on-move`, n);
                }
                again = true;
              }
              if (again) {
                if (peerAbove.has(n))
                  ruleHit(`peer-decider-above-move`, n);
                addSeed(n);
                pending.add(n);
              }
            }
          }
        }
        placed.set(name, res.hosts);
        // Alias folders: the peer contexts of the instances that landed in each (they merge there), then the
        // self-references of the idents they hold
        {
          const real = new Set<string>();
          for (const i of [...before.values(), ...res.hosts.values()])
            if (nameOfIdent(i) !== name)
              real.add(nameOfIdent(i));
          if (real.size > 0 || landedCtx.has(name)) {
            const m = new Map<string, Map<string, Set<string>>>();
            res.landed.forEach((c, k) => {
              const x = placerUses[k];
              if (x.peer || x.self || nameOfIdent(x.i) === name)
                return;
              let byIdent = m.get(c);
              if (!byIdent) {
                byIdent = new Map();
                m.set(c, byIdent);
              }
              let ctx = byIdent.get(x.i);
              if (!ctx) {
                ctx = new Set();
                byIdent.set(x.i, ctx);
              }
              ctx.add(peerCtx(x.peers));
            });
            landedCtx.set(name, m);
            if (traceNames.has(name))
              for (const [c, byIdent] of m)
                for (const [i, ctx] of byIdent)
                  process.stderr.write(`[nm-delta trace ${name}] landed at ${c || '<root>'}: ${i} contexts ${[...ctx].join(' | ')}\n`);
            for (const n of real) {
              if (syncSelf(n)) {
                ruleHit(`alias-self-sync`, n);
                addSeed(n);
                pending.add(n);
              }
            }
          }
        }
        // An alias folder holding one of this name's idents, with this name's folder of the same ident beside it, is
        // placed again when the instances merged into that folder are not tree A's (or cannot be told): Yarn's self
        // copy choice there can follow the two folders' instances, so syncSelf decides it with the alias folder's
        // landed instances (or stops) instead of keeping tree A's choice. Only names installed under an alias name
        {
          for (const a of aliasNamesOf(name)) {
            for (const [host, ident] of hostOf(a)) {
              if (nameOfIdent(ident) !== name || res.hosts.get(host) !== ident)
                continue;
              const ix = String(instancesAt(name, host, ident, true));
              const k = `${a}\u0000${host}`;
              if (besideSeen.get(k) === ix)
                continue;
              besideSeen.set(k, ix);
              if (ix === String(instancesAt(name, host, ident, false)) && ix !== `null`)
                continue;
              ruleHit(`alias-self-beside-moved`, a);
              addSeed(a);
              pending.add(a);
            }
          }
        }
        // What moved: idents whose folders changed take their dependencies along
        const moved = new Set<string>();
        for (const [c, i] of before)
          if (res.hosts.get(c) !== i)
            moved.add(i);
        for (const [c, i] of res.hosts)
          if (before.get(c) !== i)
            moved.add(i);
        for (const i of moved) {
          const depsOfIdent = depTemplates.get(i)?.map(d => d.name) ?? rec(name)?.deps[i] ?? rec(nameOfIdent(i))?.deps[i] ?? [];
          // a changed package's peer uses follow its folders
          for (const pn of peerTemplates.get(i) ?? [])
            pending.add(pn);
          for (const dn of depsOfIdent) {
            // a peer edge places nothing, and the user's ident (what preference counts) is unchanged
            if (!depTemplates.has(i) && !S.has(dn) && !getUses(dn).some(y => y.u === i && !y.peer))
              continue;
            if (!S.has(dn))
              addSeed(dn);
            pending.add(dn);
          }
        }
        // A folder that comes or goes inside a host directly under the root changes the paths Yarn's first round
        // walks to the packages it uses there (roundOneRoute): a package of the host the moved one uses, which
        // keeps its own folder, has its root-refused dependencies placed again
        for (const [c, i] of [...before, ...res.hosts]) {
          if (before.get(c) === res.hosts.get(c) || c === ``)
            continue;
          const host = chainOf(c).at(-2);
          if (host === undefined || !containersB.get(host)?.[2])
            continue;
          for (const dn of depTemplates.get(i)?.map(d => d.name) ?? rec(name)?.deps[i] ?? []) {
            const held = hostOf(dn);
            for (const y of getUses(dn)) {
              if (y.peer || y.u !== i || held.get(``) === y.i)
                continue;
              for (const [hc, hi] of held) {
                if (hi !== y.i || !(hc === host || hc.startsWith(`${host}/`)))
                  continue;
                const f = folderOf(hc, dn);
                for (const m of depTemplates.get(hi)?.map(d => d.name) ?? rec(dn)?.deps[hi] ?? []) {
                  if (S.has(m) || !getUses(m).some(z => z.c === f && z.u === hi && z.mmb?.includes(``)))
                    continue;
                  addSeed(m);
                  pending.add(m);
                  counts.roundOneSeeds = (counts.roundOneSeeds ?? 0) + 1;
                  ruleHit(`round-one-reseed`, m);
                }
              }
            }
          }
        }
      }
    }
    setSink(null);
    if (unsettled.size === 0)
      nestedB.verify();
    for (const [name, why] of unsettled)
      throw new Guard(`${name}: ${why}`);
    // A placed name that other packages peer on, whose hoisting pass changed at a container above one of them:
    // hoist.ts tries the k-th candidate of every name in pass k (and a peer-bearing package only rises once its
    // peer has), so whether those packages rise there, and as which candidate, follows that pass. They keep tree
    // A's folders unless something places them again, and the placer's pass model does not cover every refusal
    // there (a peer passed on from a grandparent that has not risen yet): stop. (adfa8d19d4c1 removes a workspace
    // using @yarnpkg/cli 3.8.0: 4.2.2 now comes first at the root and is refused, 3.8.0 rises one pass later, and
    // the Yarn plugins that peer on it stay below it instead of rising to the root.)
    for (const name of S) {
      const passes = passesB.get(name);
      if (!passes || passes.size === 0)
        continue;
      const peerFolders = new Set<string>();
      for (const y of [...getUses(name), ...(rec(name)?.uses ?? [])])
        if (y.peer)
          peerFolders.add(y.c);
      if (peerFolders.size === 0)
        continue;
      const was = passesAOf(name);
      if (was === null)
        continue;
      for (const [c, p] of passes) {
        const q = was.get(c);
        if (q === undefined || q === p)
          continue;
        const under = [...peerFolders].find(f => chainOf(f).includes(c));
        if (under !== undefined) {
          ruleHit(`peer-provider-pass-changed`, name);
          throw new Guard(`${name}: its hoisting pass at ${c || `<root>`} changes (${q} -> ${p}) above ${under}, a package that peers on it`);
        }
      }
    }
    // the peer uses of changed packages must match their final folders (and those rebuilt for a changed provider)
    for (const [u, peers] of [...peerTemplates, ...peerRefresh]) {
      const rebuilt = !peerTemplates.has(u);
      for (const [host, hostName] of userHostsOf(u)) {
        const folder = folderOf(host, hostName);
        for (const p of peers) {
          const have = [...new Set(getUses(p).filter(y => y.peer && y.u === u && y.c === folder).map(y => y.i))].sort().join(`,`);
          // a rebuilt one also as the folders resolve it: Yarn's tree gives each instance its parent's
          const wants = [peerIdentsAt(host, hostName, u, p, folder, true).join(`,`)];
          if (rebuilt)
            wants.push(peerIdentsByParent(host, hostName, u, p)?.join(`,`) ?? `?`);
          for (const want of wants)
            if (want !== have)
              throw new Guard(`${u} in ${folder}: its peer uses of ${p} did not settle (${have || `none`}, want ${want || `none`})`);
        }
      }
    }
    // A merged-away node's use stands for Yarn's history only while the merge and the use are as in tree A: the
    // package still sits at the merge root with the same ident, the folder the merged copy sat under still uses it
    // as before, and the package still needs the same ident of the name
    for (const name of ghostPlaced) {
      const r = rec(name)!;
      type U = {c: string, u: string, i: string, peer?: unknown};
      for (const g of r.gh!) {
        const uName = nameOfIdent(g.u);
        const hA = hostsAOf(uName).get(g.r) ?? null;
        const hB = (placed.get(uName) ?? hostOf(uName)).get(g.r) ?? null;
        const why = (what: string) => new Guard(`${name}: Yarn's hoisting history (${g.u} merged into ${folderOf(g.r, uName)}) ${what}`);
        if (hA !== hB)
          throw why(`changes: that folder holds ${hB ?? `(none)`} at B, ${hA ?? `(none)`} in tree A`);
        const k = g.c.lastIndexOf(`/node_modules/`);
        const parent = k >= 0 ? g.c.slice(0, k) : ``;
        const usesAt = (l: Array<U>) => l.filter(x => !x.peer && x.c === parent).map(x => x.i).sort().join(`,`);
        if (usesAt((rec(uName)?.uses ?? []) as Array<U>) !== usesAt(getUses(uName) as Array<U>))
          throw why(`changes: the uses of ${uName} at ${parent || `<root>`} change`);
        const needs = (l: Array<U>) => [...new Set(l.filter(x => !x.peer && x.u === g.u).map(x => x.i))].sort().join(`,`);
        if (needs(r.uses as Array<U>) !== needs(getUses(name) as Array<U>))
          throw why(`changes: ${g.u} needs another ${name}`);
      }
    }
    counts.ghostNames = ghostPlaced.size;
    // A history region keeps tree A's folders only if Yarn sees the same there: no affected name's uses change in
    // the subtree, and no affected name's folders change in it or on the way up to the root
    {
      const useKey = (x: Use) => `${x.c}\u0000${x.u}\u0000${x.i}\u0000${x.peer ? 1 : 0}`;
      for (const name of histPlaced) {
        for (const X of rec(name)!.hist!) {
          const up = X === `` ? [] : chainOf(X).slice(1);
          const near = (c: string) => inSubtree(c, X) || up.includes(c);
          // what Yarn's decisions for the name there read: the name, the packages on the way from X down to its
          // users, its targets' peers and its targets' dependencies (dependency-mismatch rule)
          const relevant = new Set([name]);
          for (const x of [...rec(name)!.uses, ...getUses(name)]) {
            if (!inSubtree(x.c, X))
              continue;
            for (const c of chainOf(x.c)) {
              if (c === X || !inSubtree(c, X))
                break;
              const alias = aliasOfContainer(c);
              if (alias !== null)
                relevant.add(alias);
            }
            for (const p of x.pn ?? [])
              relevant.add(p);
            for (const d of rec(name)!.deps[x.i] ?? [])
              relevant.add(d);
          }
          // focused: a folder tree A has inside X that no use inside X takes is there by the history of other
          // packages (a copy merged away after hoisting it there), which the names above do not cover: every affected
          // name counts, through its uses and folders inside X (post-office's readable-stream 4.7.0 in tree A, no
          // user below post-office; post-office drops @post-office/placement-common-v2 at B and Yarn drops the folder)
          let unexplained = false;
          if (focusA) {
            const usedInX = new Set(rec(name)!.uses.filter(x => !x.peer && inSubtree(x.c, X)).map(x => x.i));
            unexplained = rec(name)!.folders.some(f => inSubtree(hostOfFolder(f.f), X) && !usedInX.has(f.i));
          }
          for (const m of S) {
            if (!relevant.has(m) && !unexplained)
              continue;
            const rm = rec(m);
            // regular uses: a peer's provider shows in its own name's folders, and the packages' peer names in theirs
            const ua = (rm?.uses ?? []).filter(x => !x.peer && inSubtree(x.c, X)).map(useKey).sort();
            const ub = getUses(m).filter(x => !x.peer && inSubtree(x.c, X)).map(useKey).sort();
            if (ua.length !== ub.length || ua.some((k, j) => k !== ub[j]))
              throw new Guard(`${name}: Yarn's hoisting history decides it below ${X || `<root>`}, where ${m}'s uses change (${[...ua.filter(k => !ub.includes(k)).map(k => `-${k.split(`\u0000`).slice(0, 3).join(` `)}`), ...ub.filter(k => !ua.includes(k)).map(k => `+${k.split(`\u0000`).slice(0, 3).join(` `)}`)].slice(0, 3).join(`; `)})`);
            // a name nothing in the subtree uses only matters to it through folders inside it
            const at = ua.length > 0 && relevant.has(m) ? near : (c: string) => inSubtree(c, X);
            const ha = new Map<string, string>();
            for (const f of rm?.folders ?? [])
              if (at(hostOfFolder(f.f)))
                ha.set(hostOfFolder(f.f), f.i);
            const hb = new Map([...(placed.get(m) ?? hostOf(m))].filter(([c]) => at(c)));
            const moved = [...new Set([...ha.keys(), ...hb.keys()])].find(c => ha.get(c) !== hb.get(c));
            if (moved !== undefined)
              throw new Guard(`${name}: Yarn's hoisting history decides it below ${X || `<root>`}, where ${m}'s folders change (${folderOf(moved, m)}: ${ha.get(moved) ?? `(none)`} -> ${hb.get(moved) ?? `(none)`})`);
          }
        }
      }
      counts.historyNames = histPlaced.size;
    }
    counts.affectedNames = S.size;
    counts.placements = placements;
    counts.rounds = rounds;
    lap(`placeMs`);

    // 8. Tree delta
    for (const name of [...S].sort()) {
      const before = oldHosts.get(name) ?? hostOf(name);
      const after = placed.get(name) ?? before;
      const keys = new Set([...before.keys(), ...after.keys()]);
      for (const c of keys) {
        const from = before.get(c) ?? null;
        const to = after.get(c) ?? null;
        if (from !== to)
          result.folders.push({folder: folderOf(c, name), from, to});
      }
    }
    for (const ident of contentChanged) {
      // under its own name and every alias the lockfile installs it as
      const names = new Set([nameOfIdent(ident)]);
      for (const e of [...changedEntriesB.values(), ...[...localRewrite.values()].map(x => x.entry), ...localRelink.values()])
        if (e.resolution === ident)
          for (const k of e.keys)
            names.add(k.slice(0, k.indexOf(`@`, 1)));
      for (const n of names) {
        for (const [c, i] of placed.get(n) ?? hostOf(n)) {
          const folder = folderOf(c, n);
          if (i === ident && !result.folders.some(f => f.folder === folder))
            result.folders.push({folder, from: ident, to: ident});
        }
      }
    }
    counts.contentChanged = contentChanged.size;
    // A workspace bin is linked only when its target exists: a target added or removed at B (prebuilt output
    // in git) links or unlinks it, as a bin field change does (bake record; older states have none)
    if (wsBinTargetsMovedP !== null) {
      const targetOf = wsBinTargets;
      const moved = (await wsBinTargetsMovedP).toString().split(`\0`).filter(x => x);
      for (const t of moved) {
        for (const w of targetOf.get(t) ?? []) {
          if (!wsAtB.has(w.path))
            continue;
          binChangedWorkspaces.set(w.name, w.path);
          ruleHit(`ws-bin-changed`, w.name);
          if (!ownBinsAtB(w.path))
            continue;
          let m = wsSelfBins.get(w.path);
          if (!m)
            wsSelfBins.set(w.path, m = new Set());
          m.add(w.bin);
        }
      }
      counts.wsBinTargetsMoved = moved.length;
    }
    const wsAddedManifests = await wsAddedManifestsP;
    for (const [k, w] of wsAdded.entries()) {
      try {
        const body = wsAddedManifests[k];
        if (body === null)
          continue;
        const raw = JSON.parse(body.toString(`utf8`));
        const names = binNamesOf(raw);
        if (names.size > 0 && ownBinsAtB(w.path))
          wsSelfBins.set(w.path, names);
        else if (names.size > 0)
          ruleHit(`focus-ws-cleared-no-own-bins`, w.path);
      } catch {}
    }
    for (const [wsName, wsPath] of binChangedWorkspaces) {
      const ident = `${wsName}@workspace:${wsPath || `.`}`;
      for (const [c, i] of placed.get(wsName) ?? hostOf(wsName)) {
        const folder = folderOf(c, wsName);
        if (i === ident && !result.folders.some(f => f.folder === folder))
          result.folders.push({folder, from: ident, to: ident});
      }
    }
    result.folders.sort((x, y) => x.folder < y.folder ? -1 : x.folder > y.folder ? 1 : 0);
    // B's lockfile entry for a folder ident: the ident is the resolution, except where the reference has a
    // `#` (a patch, a `file:` package, a git commit): the ident keeps only what follows it (hoisterIdent)
    // the changed entries by resolution (the first in order for each), built once: the resolution check asks per folder
    let changedByResolution: Map<string, LockEntry> | null = null;
    const entryOf = (ident: string): LockEntry | null => {
      if (changedByResolution === null) {
        changedByResolution = new Map();
        for (const e of changedEntriesB.values())
          if (!changedByResolution.has(e.resolution))
            changedByResolution.set(e.resolution, e);
      }
      const changed = changedByResolution.get(ident);
      if (changed !== undefined)
        return changed;
      const name = nameOfIdent(ident);
      const ref = ident.slice(name.length + 1);
      const isPatch = !/^[a-z]+:/.test(ref) || ref.includes(`::version=`) && !ref.startsWith(`npm:`);
      let idx = -1;
      // the first resolution line `"<name>@patch:...#<ref>"` for a patch, `"<ident>"` otherwise
      const quoted = JSON.stringify(ident);
      if (isPatch && !ref.includes(`"`) && !ref.includes(`\\`)) {
        idx = indexB.patchLine(name, ref);
      } else if (isPatch) {
        const tail = `#${ref}"\n`;
        for (let from = 0; ;) {
          const k = lockB.indexOf(tail, from);
          if (k < 0)
            break;
          const lineStart = lockB.lastIndexOf(10, k) + 1;
          const line = lockB.toString(`utf8`, lineStart, k + tail.length - 1);
          if (line.startsWith(`  resolution: "${name}@patch:`)) {
            idx = lineStart;
            break;
          }
          from = k + 1;
        }
      } else if (!quoted.includes(`\\`)) {
        idx = indexB.resolutionLine(quoted.slice(1, -1));
      } else {
        idx = lockB.indexOf(`  resolution: ${quoted}\n`);
      }
      if (idx < 0 && isPatch) {
        // an ident cut after the first `#` of a reference that is not a patch (a `file:` folder or archive, a git
        // commit): the resolution of the same name that ends with it
        const tail = `#${ref}"\n`;
        for (let from = 0; ;) {
          const k = lockB.indexOf(tail, from);
          if (k < 0)
            break;
          const lineStart = lockB.lastIndexOf(10, k) + 1;
          if (lockB.toString(`utf8`, lineStart, k).startsWith(`  resolution: "${name}@`)) {
            idx = lineStart;
            break;
          }
          from = k + 1;
        }
      }
      if (idx < 0)
        return null;
      const start = entryStartAt(lockB, lockB.lastIndexOf(10, idx - 1) + 1);
      return start >= 0 ? extend(parseEntry(lockB, start).entry) : null;
    };
    // Resolution check (resolution.ts): every dependency the plan can change resolves, Node's way in the planned tree,
    // to the ident B's yarn.lock gives (a peer: to the folder its parent finds), unless tree A breaks that promise too.
    // A broken one stops to the exact path. NM_DELTA_RESOLUTION_CHECK: unset or 1 checks and stops, `log` checks only,
    // `all` checks and also counts every promise tree A breaks (reads every name record), 0 skips the check
    {
      const rcMode = process.env.NM_DELTA_RESOLUTION_CHECK ?? `1`;
      if (rcMode !== `0`) {
        const tr = Date.now();
        // its lockfile reads take the same yarn-input rules as the planner's: not counted as the planner's
        const prevSink = setSink(newSink());
        try {
          const fileOfWs = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
          const isPkgFolder = (c: string) => c.includes(`node_modules/`);
          const reResolved = new Set([...reResolveNames, ...[...productResolutionChanges.values()].flatMap(x => [...x])]);
          const names = new Set<string>();
          for (const f of result.folders) {
            const n = aliasOfContainer(f.folder);
            if (n !== null)
              names.add(n);
          }
          for (const m of [changedEntriesA, changedEntriesB])
            for (const e of m.values())
              for (const k of e.keys)
                names.add(k.slice(0, k.indexOf(`@`, 1)));
          for (const n of reResolved)
            names.add(n);
          const workspaces = new Set<string>(addedPaths);
          for (const f of manifests.keys())
            workspaces.add(f === `package.json` ? `` : f.slice(0, -`/package.json`.length));
          const entries = new Map<string, LockEntry | null>();
          // a package with peers keeps its whole patch reference (`<name>@patch:<source>#<patch>`): its resolution line
          // as written, which entryOf (for hoister idents cut after the `#`) does not look for
          const rawEntryOf = (ident: string): LockEntry | null => {
            const at = indexB.resolutionLine(ident);
            if (at < 0)
              return null;
            const start = entryStartAt(lockB, at);
            return start >= 0 ? extend(parseEntry(lockB, start).entry) : null;
          };
          const entryFor = (ident: string) => {
            if (!entries.has(ident))
              entries.set(ident, (ident.includes(`@patch:`) ? rawEntryOf(ident) : null) ?? entryOf(ident));
            return entries.get(ident)!;
          };
          const holderA = (c: string, n: string) => hostsAOf(n).get(c);
          const holderB = (c: string, n: string) => hostOf(n).get(c);
          const usesA = (n: string) => (rec(n)?.uses ?? []) as Array<Use>;
          const regularUsersMemo = new Map<string, Set<string>>();
          const regularUsersA = (n: string) => {
            let u = regularUsersMemo.get(n);
            if (!u)
              regularUsersMemo.set(n, u = new Set(usesA(n).filter(x => !x.peer).map(x => x.c)));
            return u;
          };
          const wsKept = (p: string) => (p === `` || !!wsRecordAt(p)) && !addedPaths.has(p) && !manifests.has(fileOfWs(p));
          const quiet = <T>(fn: () => T): T | null => {
            try {
              return fn();
            } catch (error) {
              if (error instanceof Guard)
                return null;
              throw error;
            }
          };
          const consumer = (c: string): RcConsumer | null => {
            if (isPkgFolder(c)) {
              const ident = holderB(hostOfFolder(c), aliasOfContainer(c)!);
              if (ident === undefined || ident.includes(`@workspace:`))
                return null;
              const e = entryFor(ident);
              if (e === null || isSoftEntry(e)) {
                if (process.env.NM_DELTA_RESOLUTION_TRACE)
                  process.stderr.write(`[resolution] no consumer at ${c}: ${ident} ${e === null ? `has no entry in B's lockfile` : `is a link`}\n`);
                return null;
              }
              return {ident, deps: new Map(Object.entries(e.dependencies)), provides: n => e.dependencies[n] !== undefined, peers: peersOf(e)};
            }
            const name = wsNameAtB(c);
            if (name === null)
              return null;
            const ident = `${name}@workspace:${c || `.`}`;
            const mb = manifestAt(c, `b`);
            if (mb !== null) {
              const deps = mergedDeps(mb);
              return {ident, deps, provides: n => deps.has(n), peers: []};
            }
            // a workspace B keeps as it was: its lockfile entry for the ranges, tree A's uses for what Yarn reads of it
            const e = indexB.entryByKey(ident);
            const deps = new Map(Object.entries(e?.dependencies ?? {}));
            return {ident, deps, provides: n => deps.has(n) && regularUsersA(n).has(c), peers: []};
          };
          const rangesA = new Map<string, Record<string, string> | null>();
          // lookupB parses the entry on every call: many users share a descriptor
          const lookups = new Map<string, LockEntry | null>();
          const lookup = (d: string | null) => {
            if (d === null)
              return null;
            let e = lookups.get(d);
            if (e === undefined)
              lookups.set(d, e = quiet(() => lookupB(d)));
            return e;
          };
          const expected = (c: string, cons: RcConsumer, n: string, hint: RcHint | null): string | null => {
            const range = cons.deps.get(n);
            if (range === undefined)
              return null;
            const ws = isPkgFolder(c) ? null : c;
            let e: LockEntry | null = null;
            // tree A's descriptor (Yarn's reduceDependency at A) while nothing that rewrites it changes
            if (hint?.r && !hint.root && !reResolved.has(n) && (hint.rangeA === undefined || hint.rangeA === range))
              e = lookup(hint.r);
            if (e === null) {
              const loc = ws !== null ? `${nameOfIdent(cons.ident)}$wsroot$@workspace:${ws || `.`}` : cons.ident;
              e = lookup(quiet(() => descriptorFor(ws, n, range, loc)));
            }
            if (e === null || !isCompatible(e))
              return null;
            return e.resolution;
          };
          const input: RcInput = {
            names,
            written: new Map(result.folders.filter(f => f.to !== null).map(f => [f.folder, f.from])),
            rangeA: (ident, n) => {
              if (!rangesA.has(ident)) {
                const at = indexA.resolutionLine(ident);
                const start = at < 0 ? -1 : entryStartAt(lockA, at);
                rangesA.set(ident, start >= 0 ? parseEntry(lockA, start).entry.dependencies : null);
              }
              return rangesA.get(ident)?.[n];
            },
            workspaces,
            holderA,
            holderB,
            foldersB: n => hostOf(n),
            usesA,
            isWsB,
            wsKept,
            consumer,
            expected,
          };
          const traced = new Set((process.env.NM_DELTA_RESOLUTION_TRACE ?? ``).split(`,`).filter(x => x !== ``));
          if (traced.size > 0)
            input.trace = (n, msg) => traced.has(n) && process.stderr.write(`[resolution] ${n}: ${msg}\n`);
          const heap0 = process.memoryUsage().heapUsed;
          const reads0 = state.recordsRead;
          const tb = Date.now();
          const rc = resolutionCheck(input);
          timings.resolutionCheckRunMs = Date.now() - tb;
          timings.resolutionCheckTreeAMs = rc.msA;
          counts.resolutionRecordReads = state.recordsRead - reads0;
          counts.resolutionHeapMb = Math.round((process.memoryUsage().heapUsed - heap0) / 1048576);
          const report: NonNullable<DeltaResult[`resolutionCheck`]> = {
            checked: rc.checked,
            skipped: rc.skipped,
            broken: rc.broken.length,
            fresh: rc.fresh.length,
            self: rc.self,
            first: rc.fresh.slice(0, 5).map(describeViolation),
            alsoAtA: rc.broken.filter(v => !rc.fresh.includes(v)).slice(0, 3).map(describeViolation),
            ms: 0,
          };
          result.resolutionCheck = report;
          if (rcMode === `all`) {
            const tall = Date.now();
            const all = new Set<string>();
            for (const [f] of state.get<{layout: Array<[string, string]>}>(`\u0000binorder`)?.layout ?? []) {
              const n = aliasOfContainer(f);
              if (n !== null)
                all.add(n);
            }
            report.treeA = {names: all.size, ...treeABroken({holderA, usesA}, all), ms: Date.now() - tall};
          }
          timings.resolutionCheckMs = report.ms = Date.now() - tr;
          counts.resolutionChecked = rc.checked;
          counts.resolutionBroken = rc.broken.length;
          counts.resolutionNew = rc.fresh.length;
          if (rc.fresh.length > 0 && rcMode !== `log` && rcMode !== `all`)
            throw new Guard(`resolution check: tree B breaks ${rc.fresh.length} promise${rc.fresh.length === 1 ? `` : `s`} tree A keeps (${rc.fresh.slice(0, 3).map(describeViolation).join(`; `)})`);
        } finally {
          setSink(prevSink);
        }
      }
    }
    // `enableScripts: false`, except the packages the root `dependenciesMeta` marks `built: true`. Yarn builds
    // such a package in every folder of it whenever its build hash changes, and the hash covers every folder
    // it is in: so a folder of it added, changed or removed rebuilds it in all its folders at B
    // Project.getDependencyMeta: the `name` entry, then the `name@<exact version>` one over it
    const builtIn = (dependenciesMeta: Record<string, any>, ident: string) => {
      const n = nameOfIdent(ident);
      if (!Object.keys(dependenciesMeta).some(k => k === n || k.startsWith(`${n}@`)))
        return false;
      const meta: Record<string, any> = {...(dependenciesMeta[n] ?? {})};
      const version = entryOf(ident)?.version;
      if (typeof version === `string` && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) && dependenciesMeta[`${n}@${version}`])
        Object.assign(meta, dependenciesMeta[`${n}@${version}`]);
      return meta.built === true;
    };
    const dependenciesMetaB: Record<string, any> = rootManifestB.dependenciesMeta ?? {};
    const isBuilt = (ident: string) => builtIn(dependenciesMetaB, ident);
    const builds = new Map<string, Set<string>>(); // ident -> its folders at B
    for (const f of result.folders)
      for (const i of [f.from, f.to])
        if (i !== null && !i.includes(`@workspace:`) && isBuilt(i))
          builds.set(i, new Set());
    // a package that turns `built: true` has no build state at A: Yarn builds it in every folder of it. One that
    // stops being built keeps what its last build wrote
    if (dependenciesMetaA !== null) {
      const metaA = dependenciesMetaA ?? {};
      // every name whose meta changed (a `name@<version>` entry can turn one version on or off)
      const names = new Set([...new Set([...Object.keys(metaA), ...Object.keys(dependenciesMetaB)])]
        .filter(k => JSON.stringify(metaA[k]) !== JSON.stringify(dependenciesMetaB[k]))
        .map(k => k.indexOf(`@`, 1) > 0 ? k.slice(0, k.indexOf(`@`, 1)) : k));
      for (const n of names) {
        const idents = new Set([...(rec(n)?.folders ?? []).map(fo => devirt(fo.loc)), ...result.folders.filter(f => f.to !== null && nameOfIdent(f.to) === n).map(f => f.to!)]);
        for (const i of idents)
          if (!i.includes(`@workspace:`) && isBuilt(i) && !builtIn(metaA, i))
            builds.set(i, new Set());
      }
    }
    // Yarn's build hash of a built package covers the locators of its whole dependency tree (Project.ts
    // getBaseHash): a package in it whose dependencies change (a changed user) rebuilds it in all its folders. So
    // does a virtual instance in it that gets another name (BakedVirtual): Yarn's peer-pass order, which picks the
    // name, is not known here, so a possible rename rebuilds it too (the build writes what it wrote before; Yarn
    // would have rerun it or kept the same output)
    const normUser = (u: string) => u.replace(`$wsroot$@`, `@`);
    const renameable = (v: BakedVirtual) => {
      if (!S.has(v.name))
        return false;
      if (v.pr === null || v.parent === null)
        return true;
      const sameInstance = (x: Use) => x.i === v.i && JSON.stringify(x.pr ?? {}) === v.pr;
      const usersA = new Set((rec(v.name)?.uses ?? []).filter(x => sameInstance(x as Use)).map(x => normUser(x.u)));
      const usersB = new Set(getUses(v.name).filter(sameInstance).map(x => normUser(x.u)));
      return !usersB.has(v.parent) || [...usersB].some(u => !usersA.has(u));
    };
    for (const b of state.get<Array<BakedBuild>>(`\u0000builds`) ?? []) {
      const ident = devirt(b.ident);
      if (!isBuilt(ident) || builds.has(ident))
        continue;
      if (nodeChanged) {
        builds.set(ident, new Set());
        counts.packageRebuildsByNode = (counts.packageRebuildsByNode ?? 0) + 1;
      } else if (changedUsers.has(b.ident) || b.reach.some(i => changedUsers.has(i))) {
        builds.set(ident, new Set());
        counts.packageRebuildsByTree = (counts.packageRebuildsByTree ?? 0) + 1;
        ruleHit(`build-tree-rebuild`, ident);
      } else if (b.virtuals.some(renameable)) {
        builds.set(ident, new Set());
        counts.packageRebuildsByRename = (counts.packageRebuildsByRename ?? 0) + 1;
        ruleHit(`build-rename-rebuild`, ident);
      }
    }
    for (const [ident, locs] of builds) {
      for (const fo of rec(nameOfIdent(ident))?.folders ?? [])
        if (devirt(fo.loc) === ident)
          locs.add(fo.f);
      for (const f of result.folders) {
        if (f.from === ident && f.to !== ident)
          locs.delete(f.folder);
        if (f.to === ident)
          locs.add(f.folder);
      }
      if (locs.size === 0)
        builds.delete(ident);
    }
    counts.packageBuilds = [...builds.values()].reduce((n, l) => n + l.size, 0);
    // Counted, not handled (needs a bake record of Yarn's state order): a package gaining a folder is hardlinked from
    // the first copy that stays in the order of the state Yarn reads (a DFS of tree A's location tree); the writer
    // takes the record's first. Only copies that differ (a build, or anything writing into one copy) tell them apart
    {
      const touched = new Set(result.folders.map(f => f.folder));
      const seen = new Set<string>();
      for (const f of result.folders) {
        if (f.to === null || f.from === f.to || seen.has(f.to))
          continue;
        seen.add(f.to);
        const stay = new Set<string>();
        for (const name of new Set([aliasOfContainer(f.folder)!, nameOfIdent(f.to)]))
          for (const fo of rec(name)?.folders ?? [])
            if (devirt(fo.loc) === f.to && !touched.has(fo.f))
              stay.add(fo.f);
        if (stay.size >= 2) {
          counts.copySourceUnsure = (counts.copySourceUnsure ?? 0) + 1;
          if (isBuilt(f.to))
            counts.copySourceUnsureBuilt = (counts.copySourceUnsureBuilt ?? 0) + 1;
        }
      }
    }

    // What Yarn's build step puts in a build's environment besides the base (scriptUtils makeScriptEnv for the
    // package's locator): where Yarn finds the package (npm_package_json) and the binaries of the package and
    // of its dependencies, each at where Yarn finds that package. Read here, while the state file is open, for
    // the plan (result.builds); the build itself runs with the fast path's own lookup (runPackageBuilds).
    // NodeModulesLinker.findPackageLocation: the B install state lists a locator's folders in descending path
    // order; the shallowest one inside <startingCwd>/node_modules, else the shallowest one
    const startingCwd = process.cwd();
    const yarnLocation = (folders: Iterable<string>) => {
      const sorted = [...folders]
        .sort((x, y) => x < y ? 1 : x > y ? -1 : 0)
        .sort((x, y) => x.split(`/`).length - y.split(`/`).length);
      const startingModules = `${path.join(startingCwd, `node_modules`)}/`;
      return sorted.find(f => path.join(cwd, f).startsWith(startingModules)) ?? sorted[0] ?? null;
    };
    // folder -> ident of every folder named `name` at B
    const foldersAtB = (name: string) => {
      const m = new Map<string, string>();
      for (const fo of rec(name)?.folders ?? [])
        m.set(fo.f, devirt(fo.loc));
      for (const f of result.folders) {
        if (aliasOfContainer(f.folder) !== name)
          continue;
        if (f.to === null)
          m.delete(f.folder);
        else
          m.set(f.folder, f.to);
      }
      return m;
    };
    const binsOf = (e: LockEntry | null) => {
      const out: Array<[string, string]> = [];
      for (const o of e?.other ?? []) {
        if (!o.startsWith(`bin:`))
          continue;
        const m = o.slice(`bin:`.length).match(/^("(?:[^"\\]|\\.)*"|[^:]+):\s*(.*)$/);
        if (m)
          out.push([unquote(m[1]), unquote(m[2])]);
      }
      return out;
    };
    for (const [ident, locs] of builds) {
      const self = entryOf(ident);
      const packageLocation = yarnLocation(locs)!;
      const binaries: Array<[string, string]> = [];
      const addBins = (e: LockEntry | null, loc: string) => {
        for (const [binName, target] of binsOf(e))
          binaries.push([binName, path.resolve(cwd, loc, target)]);
      };
      // getPackageAccessibleBinaries: the package itself, then its dependencies in order of name (a virtual
      // copy's peers among them); one Yarn does not install (another platform's) has none
      addBins(self, packageLocation);
      const deps = self?.dependencies ?? {};
      const names = [...new Set([...Object.keys(deps), ...(self ? peersOf(self) : [])])].sort();
      const firstLoc = [...locs].sort()[0];
      for (const n of names) {
        let depIdent: string | null = null;
        let depEntry: LockEntry | null = null;
        if (typeof deps[n] === `string`) {
          // the lockfile keys the range after Yarn's reduceDependency (root resolutions, compat patches)
          let descriptor = `${n}@${deps[n]}`;
          try {
            descriptor = descriptorFor(null, n, deps[n], ident);
          } catch (error) {
            if (!(error instanceof Guard))
              throw error;
          }
          depEntry = lookupB(descriptor) ?? lookupB(`${n}@${deps[n]}`);
          depIdent = depEntry?.resolution ?? null;
          if (depEntry === null || binsOf(depEntry).length === 0)
            continue;
        }
        const at = foldersAtB(n);
        if (depIdent === null) {
          // a peer: the copy its parent gives it, which is what Node finds from the package's folder
          for (let d = firstLoc; ; d = path.posix.dirname(d)) {
            if (path.posix.basename(d) !== `node_modules`) {
              const found = at.get(path.posix.join(d, `node_modules`, n));
              if (found !== undefined) {
                depIdent = found;
                break;
              }
            }
            if (d === `.` || d === ``)
              break;
          }
          if (depIdent === null || depIdent.includes(`@workspace:`))
            continue;
          depEntry = entryOf(depIdent);
        }
        const loc = yarnLocation([...at].filter(([, i]) => i === depIdent).map(([f]) => f));
        if (loc !== null)
          addBins(depEntry, loc);
      }
      result.builds.push({ident, folders: [...locs].sort(), packageLocation, binaries: binaries.map(([n, b]) => `${n}=${path.relative(cwd, b)}`)});
    }
    lap(`diffMs`);

    // Workspace entries of node_modules/.yarn-state.yml at B (afm reads them): removed ones go, added ones get
    // the folders their links are in
    const wsEntryChanges = new Map<string, Array<string>>();
    for (const w of wsRemoved)
      wsEntryChanges.set(`${w.name}@workspace:${w.path || `.`}`, []);
    for (const w of wsAdded) {
      const key = `${w.name}@workspace:${w.path || `.`}`;
      const locs: Array<string> = [];
      for (const [c, i] of placed.get(w.name) ?? hostOf(w.name))
        if (i === key)
          locs.push(folderOf(c, w.name));
      wsEntryChanges.set(key, locs);
    }

    // read before the state file closes
    const scripted = state.get<Array<ScriptedWorkspace>>(`\u0000scripts`) ?? [];
    // `.bin` names two packages share in one node_modules: the bake's records (older states have none)
    const binClashes = state.get<Array<BinClash>>(`\u0000bins`);
    let bins: BinChoice | null = null;
    if (binClashes !== null) {
      // which of two providers the running Yarn links (binRule.ts); only the writer asks
      const binRule = apply ? await binClashRule(npath.toPortablePath(cwd)) : null;
      const identChanged = result.folders.filter(f => f.from !== f.to);
      const changedFolders = new Set(identChanged.map(f => f.folder));
      const touchedIdents = new Set<string>();
      for (const f of identChanged)
        for (const i of [f.from, f.to])
          if (i !== null)
            touchedIdents.add(i);
      // the folders at or above a changed one, up to its container's node_modules
      const changedBelow = new Set<string>();
      for (const f of changedFolders)
        for (let p = f; p.includes(`node_modules/`) && !changedBelow.has(p); p = p.slice(0, p.lastIndexOf(`/`)))
          changedBelow.add(p);
      const atA = new Map<string, Array<string>>();
      const forced = new Map<string, Set<string>>();
      for (const k of binClashes) {
        atA.set(`${k.c}\u0000${k.n}`, k.p);
        // a provider, or a folder that orders it, changes: Yarn's pick may move
        const provider = k.p.some(f => changedFolders.has(f));
        const touched = k.ids.some(i => touchedIdents.has(i));
        // a folder that comes, goes or changes below a provider (or its scope, against a provider outside it): k.ids
        // holds only tree A's idents there, and a locator new to the subtree creates the provider's folder in
        // buildLocationTree when it first appears, which may be before the other provider's (townsquare
        // 1104-12+12h-c465: folders new below node_modules/oas-resolver at B make Yarn create it before
        // node_modules/resolve, so resolve's bin is linked, last wins; tree A's oas-resolver link was left)
        let below = false;
        if (!provider && !touched) {
          const nm = k.c ? `${k.c}/node_modules` : `node_modules`;
          const scopeOf = (f: string) => f.startsWith(`${nm}/@`) ? f.slice(0, f.indexOf(`/`, nm.length + 2)) : null;
          below = k.p.some(f => {
            const s = scopeOf(f);
            return changedBelow.has(s !== null && k.p.some(q => scopeOf(q) !== s) ? s : f);
          });
          if (below)
            ruleHit(`bin-clash-subtree-changed`, `${k.c || `<root>`}/node_modules/.bin/${k.n}`);
        }
        if (provider || touched || below) {
          let m = forced.get(k.c);
          if (!m)
            forced.set(k.c, m = new Set());
          m.add(k.n);
        }
      }
      counts.binClashesRechecked = [...forced.values()].reduce((n, m) => n + m.size, 0);
      // a workspace's own bins (createBinSymlinkMap gives them to its node_modules/.bin, over its dependencies')
      for (const [wsPath, names] of wsSelfBins) {
        let m = forced.get(wsPath);
        if (!m)
          forced.set(wsPath, m = new Set());
        for (const n of names)
          m.add(n);
      }
      let model: BinOrderModel | null = null;
      // tree A's workspace bins (the bake records every workspace that has one; older states have no record)
      const wsBinsA = wsBins === null ? null : new Map(wsBins.map(w => [`${w.name}@workspace:${w.path || `.`}`, new Map(Object.entries(w.bins))] as const));
      bins = {
        providersAtA: (c, n) => atA.get(`${c}\u0000${n}`) ?? null,
        forced,
        wsBinsAtA: ident => wsBinsA === null ? null : wsBinsA.get(ident) ?? new Map(),
        winner: (c, n, providers) => {
          if (binRule === null)
            return {why: `which provider the running Yarn links is not known (binRule.ts)`};
          if (model === null) {
            const tm = Date.now();
            const rec = state.get<{layout: Array<[string, string]>, rootOriginalsEnd: number | null, wsWindows?: Record<string, [number, number]> | null}>(`\u0000binorder`);
            const layoutA = rec?.layout ?? [];
            const order = new Map<string, number>();
            const locA = new Map<string, string>();
            const foldersB = new Map<string, string>();
            layoutA.forEach(([f, l], i) => {
              order.set(f, i);
              locA.set(f, l);
              if (!changedFolders.has(f))
                foldersB.set(f, devirt(l));
            });
            for (const f of identChanged)
              if (f.to !== null)
                foldersB.set(f.folder, f.to);
            const rootOriginals = new Set<string>();
            for (const field of DEP_FIELDS)
              for (const n of Object.keys(rootManifestB[field] ?? {}))
                rootOriginals.add(n);
            model = new BinOrderModel(order, locA, changedFolders, foldersB, {rootOriginalsEnd: rec?.rootOriginalsEnd ?? null, rootOriginals, wsWindows: rec?.wsWindows ? new Map(Object.entries(rec.wsWindows)) : null, innerOrderB: innerWsOrderB, firstWins: binRule === `first`});
            timings.binOrderModelMs = Date.now() - tm;
            counts.binFirstWins = binRule === `first` ? 1 : 0;
          }
          const folder = model.winner(c, providers);
          counts.binPicks = (counts.binPicks ?? 0) + 1;
          return folder !== null ? {folder} : {why: `Yarn's order of ${model.describe(c, providers)} at B cannot be told from tree A`};
        },
      };
    }

    // 9. Apply (iteration 2): write the folders and their .bin links
    if (apply && result.folders.length > 0) {
      const touched = new Set(result.folders.map(f => f.folder));
      const copies = new Map<string, string>();
      // the names B's lockfile installs a package under besides its own (npm aliases: `<alias>: "npm:<name>@<range>"`):
      // Yarn hardlinks every copy of a locator from one, whatever folder name it has
      let lockAliases: Map<string, Set<string>> | null = null;
      const lockAliasNamesOf = (name: string): Set<string> => {
        if (lockAliases === null) {
          lockAliases = new Map();
          const re = /^ +"?([^"\s:]+)"?: "?npm:((?:@[^/@"\s]+\/)?[^@"\s]+)@/gm;
          const text = lockB.toString(`utf8`);
          for (let m = re.exec(text); m !== null; m = re.exec(text)) {
            if (m[1] === m[2])
              continue;
            let l = lockAliases.get(m[2]);
            if (!l)
              lockAliases.set(m[2], l = new Set());
            l.add(m[1]);
          }
        }
        return lockAliases.get(name) ?? new Set();
      };
      for (const f of result.folders) {
        if (f.to === null || copies.has(f.to) || contentChanged.has(f.to))
          continue;
        const alias = aliasOfContainer(f.folder)!;
        for (const name of new Set([alias, nameOfIdent(f.to)])) {
          for (const fo of rec(name)?.folders ?? []) {
            if (devirt(fo.loc) === f.to && !touched.has(fo.f) && !copies.has(f.to))
              copies.set(f.to, fo.f);
          }
        }
        if (copies.has(f.to))
          continue;
        for (const name of lockAliasNamesOf(nameOfIdent(f.to))) {
          for (const fo of rec(name)?.folders ?? []) {
            if (devirt(fo.loc) === f.to && !touched.has(fo.f) && !copies.has(f.to)) {
              copies.set(f.to, fo.f);
              ruleHit(`copy-from-alias-folder`, f.to);
            }
          }
        }
      }
      // a local package resolved again to other files: its new resolution, its archive made without a checksum (the
      // lockfile Yarn would write then has the new one)
      const checksumOf = (ident: string) => localRewrite.has(ident) ? null : entryOf(ident)?.checksum ?? null;
      const resolutionOf = (ident: string) => {
        const local = localRewrite.get(ident);
        if (local)
          return local.raw;
        const e = entryOf(ident);
        return e ? e.rawResolution ?? e.resolution : null;
      };
      try {
        // Yarn's add list (persistNodeModulesWith): the folders that held another package at A first, in the order of
        // the state it read, then the new ones, per locator of B's map in descending path order. Known here: a single
        // folder that held another package, or only new ones of a package without peers (one locator at B)
        const firstOf = (ident: string, fs: Array<{folder: string, from: string | null}>) => {
          const held = fs.filter(f => f.from !== null);
          if (held.length === 1)
            return held[0].folder;
          const e = held.length === 0 ? entryOf(ident) : null;
          if (e !== null && Object.keys(e.peerDependencies).length === 0 && e.peerMeta.length === 0)
            return fs.reduce((x, y) => y.folder > x.folder ? y : x).folder;
          return null;
        };
        result.applied = await applyDelta({cwd, folders: result.folders, copyOf: ident => copies.get(ident) ?? null, firstOf, checksumOf, resolutionOf, plugins, timings, bins, fetchContext, goneContainers});
      } catch (error) {
        if (error instanceof ApplyGuard)
          throw new Guard(`cannot apply: ${error.message}`);
        throw error;
      }
      lap(`applyTotalMs`);
    }
    counts.recordsRead = state.recordsRead;
    counts.stateBytesRead = state.bytesRead;
    state.close();

    if (apply && wsEntryChanges.size > 0 && !result.guard)
      counts.yarnStateWorkspaceEntries = updateWorkspaceEntries(cwd, wsEntryChanges);

    // Yarn's build step runs package builds and workspace scripts under one buildConcurrency limit
    counts.buildConcurrency = buildConcurrencyOf(cwd);
    const buildLimit = makeLimit(counts.buildConcurrency);

    // 9b. Builds of `built: true` packages (Yarn's build step, before the workspaces that use them), in the
    // `yarn run` fast path's runner (runFolderScript)
    if (apply && builds.size > 0)
      await runPackageBuilds({cwd, jobs: [...builds].map(([ident, locs]) => ({ident, locs})), buildLimit, yarnEnv, plugins, timings});

    // 10. Workspace install scripts Yarn would run again (G): their build hash covers the whole
    // dependency tree, so any package reached whose dependencies changed reruns them
    for (const w of scripted) {
      // a removed workspace has nothing left to run
      if (wsRemoved.some(r => r.path === w.cwd))
        continue;
      const edited = scriptsB.get(w.cwd);
      if (edited)
        w.scripts = edited.after;
      if (w.scripts.length === 0)
        continue;
      if (nodeChanged || changedUsers.has(w.ident) || w.reach.some(i => changedUsers.has(i)))
        result.scripts.push({workspace: w.cwd || `.`, scripts: w.scripts, ran: false});
    }
    // a workspace with install scripts at B and none at A (no build state at A): Yarn builds it
    for (const [wsPath, {name, before, after}] of scriptsB) {
      if (before.length > 0 || after.length === 0 || scripted.some(w => w.cwd === wsPath))
        continue;
      const w: ScriptedWorkspace = {name, cwd: wsPath, ident: `${name}@workspace:${wsPath || `.`}`, scripts: after, reach: []};
      scripted.push(w);
      result.scripts.push({workspace: wsPath || `.`, scripts: after, ran: false});
    }
    for (const w of addedScripted) {
      scripted.push(w);
      result.scripts.push({workspace: w.cwd || `.`, scripts: w.scripts, ran: false});
    }
    counts.changedUsers = changedUsers.size;
    if (apply && result.scripts.length > 0)
      await runWorkspaceScripts({cwd, scripts: result.scripts, scripted, buildLimit, yarnEnv, plugins, timings});
  } catch (error) {
    setSink(null);
    if (rulesEnabled() && (error instanceof Guard || error instanceof StateFileError))
      rulesStop = {id: stopRuleOf(error.message), reason: error.message, exactEligible: error instanceof Guard && exactPathFor(error.message, true)};
    // the state file is read only before anything is written
    if (error instanceof Guard && exactPathFor(error.message, apply)) {
      // nothing is written yet: Yarn's own resolution and hoist decide B's tree instead (exact.ts)
      result.folders = [];
      result.scripts = [];
      result.applied = null;
      try {
        const te = Date.now();
        const exact = await runExactPath({cwd, cli, apply, timings, counts, plugins, statePath: statePath ?? path.join(cwd, `node_modules/.yarn-delta-state`), focusProducts: focusProductsWanted()});
        result.exact = error.message;
        result.folders = exact.folders;
        result.applied = exact.applied;
        const buildLimit = makeLimit(buildConcurrencyOf(cwd));
        if (apply && exact.builds.length > 0)
          await runPackageBuilds({cwd, jobs: exact.builds, buildLimit, yarnEnv, plugins, timings});
        result.scripts = exact.scripts.scripts;
        if (apply && result.scripts.length > 0) {
          await runWorkspaceScripts({cwd, scripts: result.scripts, scripted: exact.scripts.scripted, buildLimit, yarnEnv, plugins, timings});
        }
        if (apply)
          await exact.finish();
        timings.exactTotalMs = Date.now() - te;
      } catch (exactError) {
        if (exactError instanceof ExactGuard)
          result.guard = `falling back to a normal install: ${error.message}; the exact path cannot stand in: ${exactError.message}`;
        else
          throw exactError;
      }
    } else if (error instanceof Guard || error instanceof StateFileError) {
      result.guard = `falling back to a normal install: ${error.message}`;
    } else {
      throw error;
    }
  }

  timings.totalMs = Date.now() - t.start;

  if (rulesEnabled()) {
    for (const sk of placementHits.values())
      mergeSink(sk);
    const route = result.guard ? (rulesStop?.exactEligible ? `exact` : `full`) : result.exact ? `exact` : `fast`;
    // one line of JSON (a CI log prints it as `NM_DELTA_TRIAL RULES $(cat <file>)`; format in rules.ts)
    fs.writeFileSync(process.env.NM_DELTA_RULES_OUT!, `${JSON.stringify(rulesReport({v: 1, a: result.commits.a, b: result.commits.b, route, stop: rulesStop, ...(result.resolutionCheck ? {resolution: result.resolutionCheck} : {})}))}\n`);
  }

  // Print
  const lines: Array<string> = [];
  const w = (s: string) => lines.push(s);
  w(`install --delta${rev !== undefined ? ` ${rev}` : ``}: A ${result.commits.a.slice(0, 12)} -> B ${result.commits.b.slice(0, 12)}`);
  // counts only: a dependency bump changes hundreds of entries; NM_DELTA_JSON=<file> writes them all
  w(`Source changes: ${result.source.manifests.length} package.json fields, ${result.source.lockfile.length} yarn.lock entries`);
  if (result.guard) {
    w(result.guard);
  } else {
    if (result.exact)
      w(`exact path (Yarn's own resolution, hoist and linker state; the fast path stopped at: ${result.exact})`);
    if (result.applied)
      w(`applied: ${JSON.stringify(result.applied)}`);
    else if (apply)
      w(`nothing to apply`);
    for (const sc of result.scripts)
      w(`workspace scripts ${sc.ran ? `ran` : `to run`}: ${sc.workspace} (${sc.scripts.join(`, `)})${typeof (sc as any).ms === `number` ? ` in ${(sc as any).ms} ms` : ``}`);
  }
  if (result.resolutionCheck) {
    const r = result.resolutionCheck;
    w(`resolution check: ${r.checked} promises checked, ${r.broken} broken (${r.broken - r.fresh - r.self} also in tree A, ${r.self} alias self references), ${r.fresh} new, ${r.ms} ms${r.first.length > 0 ? `; first: ${r.first.join(`; `)}` : ``}${r.treeA ? `; tree A breaks ${r.treeA.broken} of ${r.treeA.uses} (${r.treeA.names} names, ${r.treeA.ms} ms): ${r.treeA.examples.join(`; `)}` : ``}`);
  }
  w(`timings ${JSON.stringify(timings)}`);
  w(`counts ${JSON.stringify(counts)}`);
  const seconds = `${(timings.totalMs / 1000).toFixed(1)}s`;
  if (result.guard)
    w(`Stopped after ${seconds}; nothing was written, the caller runs a full install (exit 3)`);
  else
    w(`Finished in ${seconds} using the ${result.exact ? `exact` : `fast`} path${apply ? `` : ` (dry run)`}`);
  stdout.write(`${lines.join(`\n`)}\n`);
  if (jsonOut)
    fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
