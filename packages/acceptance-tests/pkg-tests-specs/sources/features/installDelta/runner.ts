// `install --delta` scenario runner: a scenario is a tiny project at A, one known change to B and the outcome
// --delta must give (format: scenarios/SCHEMA.md). Each run checks the route, stop, sub-case and rules against the
// scenario, and the node_modules tree against Yarn's own install of B on tree A.
import {Filename, PortablePath, npath, ppath, xfs} from '@yarnpkg/fslib';
import crypto                                      from 'crypto';
import {exec, tests}                               from 'pkg-tests-core';

const {execFile} = exec;

export type Op = {op: string, [key: string]: any};
export type Scenario = {
  id: string;
  targets: Array<string>;
  trigger?: string;
  registry?: Array<Record<string, any>>;
  a: {root?: Record<string, any>, workspaces?: Record<string, Record<string, any>>, rc?: Record<string, any>, files?: Record<string, string>};
  change: Array<Op>;
  focus?: string | null;
  env?: Record<string, string>;
  /** more arguments for the `install --delta` run (`["<rev>"]`, say) */
  deltaArgs?: Array<string>;
  /** AFM Yarn plugins the project loads, by file name under an AFM checkout's .yarn/plugins/platform (DELTA_AFM_ROOT) */
  afmPlugins?: Array<string>;
  needs?: Array<string>;
  expect: {route: `fast` | `replay` | `full`, stop?: string | null, subcase?: string | null, replaySubcase?: string | null, rules?: Array<string>};
  feasible?: boolean;
  kind?: string;
  /** a known --delta bug this scenario shows (it fails until fixed); the reason, with where it is tracked */
  known?: string;
};

export type Outcome = {route: string, stop: string | null, subcase: string | null, replaySubcase: string | null, rules: Array<string>, exitCode: number, stdout: string, trace?: Array<string>};

const RC = {
  nodeLinker: `node-modules`,
  deltaVersion: `1`,
  nmDirClone: false,
  enableMirror: false,
};
const CI = {CI: `true`};

type Run = (...args: Array<any>) => Promise<any>;

/** what the plain harness can run today; anything else is skipped with the reason */
const SUPPORTED_NEEDS = new Set([`build-scripts`, `replay-run`, `many-instances`, `state-edit`, `git-state`, `hand-edited-lockfile`, `afm-focus`, ...(process.platform === `darwin` ? [`macos`] : [])]);
const RUNNABLE_OPS = new Set([`shim`, `set`, `delete`, `addWorkspace`, `removeWorkspace`, `moveWorkspace`, `rc`, `write`, `rm`, `publish`, `noInstall`, `run`, `lockfileReplace`, `stateEdit`, `shell`]);
/** an op that only describes what to do (first-pass catalogue) cannot run */
const describeOnly = (o: Op) => typeof o.describe === `string` && Object.keys(o).every(k => k === `op` || k === `describe` || k === `phase`);

export function unsupported(s: Scenario): string | null {
  if (s.feasible === false)
    return `marked infeasible`;
  if (s.kind === `unit`)
    return `unit scenario (no runner yet)`;
  if (s.afmPlugins?.length && !process.env.DELTA_AFM_ROOT)
    return `needs AFM's Yarn plugins (DELTA_AFM_ROOT, --afm-root)`;
  const needs = (s.needs ?? []).filter(n => !SUPPORTED_NEEDS.has(n));
  if (needs.length > 0)
    return `needs ${needs.join(`, `)}`;
  const ops = s.change.filter(o => !RUNNABLE_OPS.has(o.op) || describeOnly(o)).map(o => o.op);
  if (ops.length > 0)
    return `ops not runnable yet: ${[...new Set(ops)].join(`, `)}`;
  return null;
}

// ---- state file (format: plugin-nm/sources/delta/state.ts)

const fnv1a = (s: string) => {
  let h = 0x811c9dc5;
  const b = Buffer.from(s, `utf8`);
  for (let i = 0; i < b.length; i++) {
    h ^= b[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

/**
 * Edits the baked state file: `header` sets (null deletes) header keys; `patch` merges into JSON records; `set`
 * replaces or adds JSON records; `names` / `containers` edit binary name records and the container table
 * (editInterned); `drop` removes records; `bytes` overwrites raw bytes at absolute offsets last.
 * Keys are state keys (`\u0000walk`, `\u0000ws:packages/app`, a package name for JSON records).
 */
export async function editStateFile(file: PortablePath, op: Op) {
  const zlib = require(`zlib`);
  let buf = await xfs.readFilePromise(file);
  const headerLen = buf.readUInt32LE(8);
  const header = JSON.parse(buf.subarray(12, 12 + headerLen).toString(`utf8`));
  const slots = buf.readUInt32LE(12 + headerLen);
  const indexStart = 12 + headerLen + 4;
  const recordsStart = indexStart + slots * 16;
  const index = Buffer.from(buf.subarray(indexStart, recordsStart));
  const appended: Array<Buffer> = [];
  let tail = buf.length - recordsStart;

  const bodyOf = (k: number) => {
    const off = index.readUInt32LE(k * 16 + 4);
    const len = index.readUInt32LE(k * 16 + 8);
    let body = buf.subarray(recordsStart + off, recordsStart + off + len);
    if (index.readUInt32LE(k * 16 + 12) & 1)
      body = zlib.inflateRawSync(body);
    return body;
  };
  const find = (key: string): number => {
    const h = fnv1a(key);
    for (let i = 0, k = h & (slots - 1); i < slots; i++, k = (k + 1) & (slots - 1)) {
      if (index.readUInt32LE(k * 16 + 8) === 0)
        return -1;
      if (index.readUInt32LE(k * 16) !== h)
        continue;
      try {
        const b = bodyOf(k);
        // a binary name record: its JSON part holds the name
        const v = b.toString(`latin1`, 0, 4) === `\u0000NR4`
          ? JSON.parse((b.readUInt32LE(8) & 1 ? zlib.inflateRawSync(b.subarray(12, 12 + b.readUInt32LE(4))) : b.subarray(12, 12 + b.readUInt32LE(4))).toString(`utf8`))
          : JSON.parse(b.toString(`utf8`));
        const vk = typeof v?.name === `string` && !key.startsWith(`\u0000`) ? v.name : key.startsWith(`\u0000ws:`) ? `\u0000ws:${v.path}` : key;
        if (vk === key)
          return k;
      } catch {
        if (key.startsWith(`\u0000`))
          return k;
      }
    }
    return -1;
  };
  const put = (k: number, h: number, value: unknown, raw?: Buffer) => {
    const body = raw ?? Buffer.from(JSON.stringify(value), `utf8`);
    index.writeUInt32LE(h, k * 16);
    index.writeUInt32LE(tail, k * 16 + 4);
    index.writeUInt32LE(body.length, k * 16 + 8);
    index.writeUInt32LE(0, k * 16 + 12);
    appended.push(body);
    tail += body.length;
  };

  for (const [key, value] of Object.entries<any>(op.patch ?? {})) {
    const k = find(key);
    if (k < 0)
      throw new Error(`stateEdit: no record ${JSON.stringify(key)}`);
    put(k, index.readUInt32LE(k * 16), {...JSON.parse(bodyOf(k).toString(`utf8`)), ...value});
  }
  for (const [key, value] of Object.entries<any>(op.set ?? {})) {
    let k = find(key);
    if (k < 0) {
      const h = fnv1a(key);
      k = h & (slots - 1);
      while (index.readUInt32LE(k * 16 + 8) !== 0)
        k = (k + 1) & (slots - 1);
    }
    put(k, fnv1a(key), value);
  }
  for (const key of op.drop ?? []) {
    const k = find(key);
    if (k < 0)
      throw new Error(`stateEdit: no record ${JSON.stringify(key)}`);
    // a tombstone keeps the probe chain: the length stays, the hash no longer matches
    index.writeUInt32LE((index.readUInt32LE(k * 16) ^ 0xffffffff) >>> 0, k * 16);
  }
  if (op.names || op.containers)
    editInterned(op, {find, bodyOf, put, index, slots});
  for (const [key, value] of Object.entries<any>(op.header ?? {})) {
    if (value === null)
      delete header[key];
    else
      header[key] = value;
  }
  const headerBuf = Buffer.from(JSON.stringify(header), `utf8`);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(headerBuf.length);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(slots);
  buf = Buffer.concat([buf.subarray(0, 8), len, headerBuf, count, index, buf.subarray(recordsStart), ...appended]);
  for (const {at, hex} of op.bytes ?? [])
    Buffer.from(hex, `hex`).copy(buf, at);
  if (op.truncate !== undefined)
    buf = buf.subarray(0, op.truncate);
  await xfs.writeFilePromise(file, buf);
}

// Interned name records (state.ts, format 14): a string table, use shapes, use values and a container table shared
// by every binary name record (`\0NR4`, u32 JSON length, u32 flags, the JSON part, padding to 4, then i32s:
// container count and ids, use count and per use its shape id and one id per shape key).
const STRINGS = `\u0000strings`;
const SHAPES = `\u0000useshapes`;
const VALUES = `\u0000usevalues`;
const CONTAINERS = `\u0000containers`;
const NAME_MAGIC = `\u0000NR4`;

type StateAccess = {
  find: (key: string) => number;
  bodyOf: (k: number) => Buffer;
  put: (k: number, h: number, value: unknown, raw?: Buffer) => void;
  index: Buffer;
  slots: number;
};

/**
 * `names: {<package name>: <JS body>}` runs the body with `r`, the record as the reader decodes it (its `uses`
 * and `containers` plain), and writes it back; `containers: <JS body>` runs it with `t`, the container table as
 * `[{path, parent, locs, workspace}]` (parent a path or null). New strings, shapes, values and containers are
 * appended to the tables, so the records not edited keep their ids
 */
function editInterned(op: Op, s: StateAccess) {
  const zlib = require(`zlib`);
  const slotOf = (key: string) => {
    const h = fnv1a(key);
    for (let i = 0, k = h & (s.slots - 1); i < s.slots; i++, k = (k + 1) & (s.slots - 1)) {
      if (s.index.readUInt32LE(k * 16 + 8) === 0)
        break;
      if (s.index.readUInt32LE(k * 16) === h) {
        const body = s.bodyOf(k);
        if (key === STRINGS ? body.toString(`latin1`, 0, 8) === `NMDSTR1\n` : true)
          return k;
      }
    }
    throw new Error(`stateEdit: no record ${JSON.stringify(key)}`);
  };
  const json = (key: string) => JSON.parse(s.bodyOf(slotOf(key)).toString(`utf8`));
  const table = s.bodyOf(slotOf(STRINGS));
  const count = table.readUInt32LE(8);
  const base = 12 + 4 * count;
  const strings: Array<string> = [];
  for (let k = 0; k < count; k++)
    strings.push(table.toString(`utf8`, base + (k === 0 ? 0 : table.readUInt32LE(12 + 4 * (k - 1))), base + table.readUInt32LE(12 + 4 * k)));
  const shapes: Array<Array<[string, 0 | 1]>> = json(SHAPES);
  const values: Array<unknown> = json(VALUES);
  const rows: Array<[number, number, Array<number>, 0 | 1]> = json(CONTAINERS);
  const sids = new Map(strings.map((x, k) => [x, k] as const));
  const sid = (x: string) => {
    let k = sids.get(x);
    if (k === undefined) {
      k = strings.length;
      strings.push(x);
      sids.set(x, k);
    }
    return k;
  };
  const vid = (v: unknown) => {
    const text = JSON.stringify(v);
    let k = values.findIndex(x => JSON.stringify(x) === text);
    if (k < 0) {
      k = values.length;
      values.push(JSON.parse(text));
    }
    return k;
  };
  const plainRow = (id: number) => {
    const row = rows[id];
    return {path: strings[row[0]], parent: row[1] === -1 ? null : strings[rows[row[1]][0]], locs: row[2].map(l => strings[l]), workspace: row[3]};
  };
  const rowOfPath = (p: string | null) => p === null ? -1 : rows.findIndex(r => strings[r[0]] === p);
  const cid = (path: string, [parent, locs, workspace]: [string | null, Array<string>, 0 | 1]) => {
    const want: [number, number, Array<number>, 0 | 1] = [sid(path), rowOfPath(parent), locs.map(sid), workspace];
    let k = rows.findIndex(r => JSON.stringify(r) === JSON.stringify(want));
    if (k < 0) {
      k = rows.length;
      rows.push(want);
    }
    return k;
  };

  if (typeof op.containers === `string`) {
    const t = rows.map((_, id) => plainRow(id));
    // eslint-disable-next-line no-new-func
    new Function(`t`, op.containers)(t);
    rows.length = 0;
    const paths = t.map(c => c.path);
    for (const c of t)
      rows.push([sid(c.path), c.parent === null ? -1 : paths.indexOf(c.parent), c.locs.map(sid), c.workspace]);
  }

  for (const [name, body] of Object.entries<string>(op.names ?? {})) {
    const k = s.find(name);
    const raw = k < 0 ? null : s.bodyOf(k);
    if (raw === null || raw.toString(`latin1`, 0, 4) !== NAME_MAGIC)
      throw new Error(`stateEdit: no binary name record ${JSON.stringify(name)}`);
    const jsonLength = raw.readUInt32LE(4);
    let text = raw.subarray(12, 12 + jsonLength);
    if (raw.readUInt32LE(8) & 1)
      text = zlib.inflateRawSync(text);
    const r = JSON.parse(text.toString(`utf8`));
    let at = 12 + jsonLength + (4 - (12 + jsonLength) % 4) % 4;
    const int = () => {
      const n = raw.readInt32LE(at);
      at += 4;
      return n;
    };
    const ids = Array.from({length: int()}, int);
    r.containers = Object.fromEntries(ids.map(id => {
      const c = plainRow(id);
      return [c.path, [c.parent, c.locs, c.workspace]];
    }));
    r.uses = Array.from({length: int()}, () => {
      const shape = shapes[int()];
      return Object.fromEntries(shape.map(([key, isString]) => {
        const x = int();
        return [key, isString ? strings[x] : values[x]];
      }));
    });
    // eslint-disable-next-line no-new-func
    new Function(`r`, body)(r);
    const ints: Array<number> = [];
    const containerIds = Object.entries<any>(r.containers).map(([p, info]) => cid(p, info));
    ints.push(containerIds.length, ...containerIds, r.uses.length);
    for (const u of r.uses) {
      const shape: Array<[string, 0 | 1]> = [];
      const row: Array<number> = [];
      for (const [key, v] of Object.entries(u)) {
        if (v === undefined)
          continue;
        shape.push([key, typeof v === `string` ? 1 : 0]);
        row.push(typeof v === `string` ? sid(v) : vid(v));
      }
      let sh = shapes.findIndex(x => JSON.stringify(x) === JSON.stringify(shape));
      if (sh < 0) {
        sh = shapes.length;
        shapes.push(shape);
      }
      ints.push(sh, ...row);
    }
    const part = Buffer.from(JSON.stringify({...r, uses: 0, containers: 0}), `utf8`);
    const head = 12 + part.length;
    const pad = (4 - head % 4) % 4;
    const out = Buffer.alloc(head + pad + 4 * ints.length);
    out.write(NAME_MAGIC, 0, `latin1`);
    out.writeUInt32LE(part.length, 4);
    out.writeUInt32LE(0, 8);
    part.copy(out, 12);
    ints.forEach((n, i) => out.writeInt32LE(n, head + pad + 4 * i));
    s.put(k, s.index.readUInt32LE(k * 16), null, out);
  }

  const bodies = strings.map(x => Buffer.from(x, `utf8`));
  const tableHead = Buffer.alloc(12 + 4 * bodies.length);
  tableHead.write(`NMDSTR1\n`, 0, `latin1`);
  tableHead.writeUInt32LE(bodies.length, 8);
  let end = 0;
  bodies.forEach((b, k) => {
    end += b.length;
    tableHead.writeUInt32LE(end, 12 + 4 * k);
  });
  const stringsSlot = slotOf(STRINGS);
  s.put(stringsSlot, s.index.readUInt32LE(stringsSlot * 16), null, Buffer.concat([tableHead, ...bodies]));
  for (const [key, value] of [[SHAPES, shapes], [VALUES, values], [CONTAINERS, rows]] as const) {
    const k = slotOf(key);
    s.put(k, s.index.readUInt32LE(k * 16), value);
  }
}

// ---- registry

async function packageDir(root: PortablePath, pkg: Record<string, any>) {
  const {files = {}, modes = {}, distTags, ...manifest} = pkg;
  const dir = ppath.join(root, `${pkg.name.replace(`/`, `__`)}-${pkg.version}` as PortablePath);
  await xfs.mkdirPromise(dir, {recursive: true});
  await xfs.writeJsonPromise(ppath.join(dir, Filename.manifest), manifest);
  const bins = typeof manifest.bin === `string` ? [manifest.bin] : Object.values(manifest.bin ?? {});
  for (const bin of bins as Array<string>)
    if (!(bin in files))
      files[bin] = `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`${pkg.name}@${pkg.version} ${bin}`)});\n`;
  if (manifest.main && !(manifest.main in files))
    files[manifest.main] = `module.exports = ${JSON.stringify(`${pkg.name}@${pkg.version}`)};\n`;
  if (!(`index.js` in files) && !manifest.main)
    files[`index.js`] = `module.exports = ${JSON.stringify(`${pkg.name}@${pkg.version}`)};\n`;
  for (const [file, content] of Object.entries<string>(files)) {
    const p = ppath.join(dir, file as PortablePath);
    await xfs.mkdirPromise(ppath.dirname(p), {recursive: true});
    await xfs.writeFilePromise(p, content);
    if (bins.includes(file))
      await xfs.chmodPromise(p, 0o755);
    if (typeof modes[file] === `string`)
      await xfs.chmodPromise(p, parseInt(modes[file], 8));
  }
  return {path: npath.fromPortablePath(dir), packageJson: manifest, releaseDate: undefined};
}

async function addToOverlay(overlay: tests.PackageRegistry, root: PortablePath, pkg: Record<string, any>) {
  let entry = overlay.get(pkg.name);
  if (!entry)
    overlay.set(pkg.name, entry = new Map());
  entry.set(pkg.version, await packageDir(root, pkg));
}

// ---- project edits

function splitPath(at: string | Array<string>) {
  if (Array.isArray(at))
    return at;
  // a dot path; a key holding dots or slashes (`@types/x`, `lib/**`) is fine as long as it has no dot
  return at.split(`.`);
}

async function editJson(file: PortablePath, edit: (json: any) => void) {
  const json = await xfs.existsPromise(file) ? await xfs.readJsonPromise(file) : {};
  edit(json);
  await xfs.writeJsonPromise(file, json);
}

async function applyOp(path: PortablePath, run: Run, op: Op, overlay: tests.PackageRegistry, registryRoot: PortablePath) {
  const at = (p: string) => ppath.join(path, p as PortablePath);
  switch (op.op) {
    case `set`:
    case `delete`:
      await editJson(at(op.file), json => {
        const keys = splitPath(op.at);
        let o = json;
        for (const k of keys.slice(0, -1))
          o = o[k] ??= {};
        if (op.op === `set`)
          o[keys[keys.length - 1]] = op.value;
        else
          delete o[keys[keys.length - 1]];
      });
      break;
    case `addWorkspace`:
      await xfs.mkdirPromise(at(op.path), {recursive: true});
      await xfs.writeJsonPromise(ppath.join(at(op.path), Filename.manifest), op.manifest);
      break;
    case `removeWorkspace`:
      await xfs.removePromise(at(op.path));
      break;
    case `moveWorkspace`:
      await xfs.mkdirPromise(ppath.dirname(at(op.to)), {recursive: true});
      await xfs.renamePromise(at(op.from), at(op.to));
      break;
    case `rc`:
      await editJson(ppath.join(path, Filename.rc), json => {
        Object.assign(json, op.set ?? {});
        for (const k of op.delete ?? [])
          delete json[k];
      });
      break;
    case `write`:
      await xfs.mkdirPromise(ppath.dirname(at(op.path)), {recursive: true});
      await xfs.writeFilePromise(at(op.path), op.content);
      break;
    case `rm`:
      await xfs.removePromise(at(op.path));
      break;
    case `publish`:
      await addToOverlay(overlay, registryRoot, op.package);
      break;
    case `run`:
      await run(...op.args);
      break;
    case `lockfileReplace`: {
      const file = ppath.join(path, Filename.lockfile);
      const text = await xfs.readFilePromise(file, `utf8`);
      const next = text.replace(new RegExp(op.find, op.flags ?? `g`), op.replace);
      if (next === text)
        throw new Error(`lockfileReplace: /${op.find}/ matched nothing`);
      await xfs.writeFilePromise(file, next);
    } break;
    case `stateEdit`:
      await editStateFile(at(op.file ?? `node_modules/.yarn-delta-state`), op);
      break;
    case `shell`:
      await execFile(`sh`, [`-c`, op.cmd], {cwd: path, env: {...process.env, ...op.env}});
      break;
    case `shim`: {
      // a tool on PATH for the --delta run only (beforeDelta): `script` is a sh script; REAL_<NAME> is the real tool
      const dir = ppath.join(ppath.dirname(path), `shims` as PortablePath);
      await xfs.mkdirPromise(dir, {recursive: true});
      await xfs.writeFilePromise(ppath.join(dir, op.name), `#!/bin/sh\n${op.script}\n`);
      await xfs.chmodPromise(ppath.join(dir, op.name), 0o755);
    } break;
    case `noInstall`:
      break;
    default:
      throw new Error(`unknown op ${op.op}`);
  }
}

// ---- trees

const STATE_FILES = new Set([`.yarn-state.yml`, `.yarn-delta-state`, `.cache`, `.package-map.json`]);

/** every path under every node_modules folder of the project: type, mode, content hash, link target */
export async function treeOf(root: PortablePath): Promise<Array<string>> {
  const out: Array<string> = [];
  const rootNative = npath.fromPortablePath(root);
  const walk = async (dir: PortablePath, inNm: boolean) => {
    for (const name of (await xfs.readdirPromise(dir)).sort()) {
      if (!inNm && (name === `.git` || name === `.yarn`))
        continue;
      const p = ppath.join(dir, name);
      const rel = ppath.relative(root, p);
      const st = await xfs.lstatPromise(p);
      const nmHere = inNm || name === Filename.nodeModules;
      if (inNm && ppath.basename(dir) === Filename.nodeModules && (STATE_FILES.has(name) || name.startsWith(`.yarn-delta`)))
        continue;
      if (st.isSymbolicLink()) {
        if (inNm)
          out.push(`${rel} -> ${(await xfs.readlinkPromise(p)).replace(rootNative, `<root>`)}`);
      } else if (st.isDirectory()) {
        if (inNm)
          out.push(`${rel}/ ${(st.mode & 0o777).toString(8)}`);
        await walk(p, nmHere);
      } else if (inNm) {
        const hash = crypto.createHash(`sha1`).update(await xfs.readFilePromise(p)).digest(`hex`);
        out.push(`${rel} ${(st.mode & 0o777).toString(8)} ${hash}`);
      }
    }
  };
  await walk(root, false);
  return out;
}

async function nodeModulesDirs(root: PortablePath): Promise<Array<PortablePath>> {
  const out: Array<PortablePath> = [];
  const walk = async (dir: PortablePath) => {
    for (const name of await xfs.readdirPromise(dir)) {
      if (name === `.git` || name === `.yarn`)
        continue;
      const p = ppath.join(dir, name);
      const st = await xfs.lstatPromise(p);
      if (!st.isDirectory())
        continue;
      if (name === Filename.nodeModules)
        out.push(ppath.relative(root, p));
      else
        await walk(p);
    }
  };
  await walk(root);
  return out;
}

const cp = (from: PortablePath, to: PortablePath) => execFile(`cp`, [`-a`, npath.fromPortablePath(from), npath.fromPortablePath(to)], {cwd: ppath.dirname(from)});

/** B's checkout with tree A's node_modules and install state, as a CI step restoring the baked tree has it */
async function restoreTreeA(path: PortablePath, snapshot: PortablePath) {
  for (const nm of await nodeModulesDirs(path))
    await xfs.removePromise(ppath.join(path, nm));
  for (const nm of await nodeModulesDirs(snapshot)) {
    await xfs.mkdirPromise(ppath.dirname(ppath.join(path, nm)), {recursive: true});
    await cp(ppath.join(snapshot, nm), ppath.join(path, nm));
  }
  const state = `.yarn/install-state.gz` as PortablePath;
  await xfs.removePromise(ppath.join(path, state));
  if (await xfs.existsPromise(ppath.join(snapshot, state)))
    await cp(ppath.join(snapshot, state), ppath.join(path, state));
  await xfs.removePromise(ppath.join(path, `.yarn/cache` as PortablePath));
}

// ---- one scenario

const git = (path: PortablePath, ...args: Array<string>) => execFile(`git`, args, {cwd: path});

async function commit(path: PortablePath, message: string) {
  await git(path, `add`, `-A`);
  await git(path, `commit`, `--quiet`, `--no-verify`, `--allow-empty`, `-m`, message);
}

async function readJson(file: string) {
  return await xfs.existsPromise(npath.toPortablePath(file)) ? xfs.readJsonPromise(npath.toPortablePath(file)) : null;
}

/** PATH with the scenario's shims first, and REAL_<NAME> for each shimmed tool */
async function shimEnv(path: PortablePath, ops: Array<Op>): Promise<Record<string, string>> {
  const shims = ops.filter(o => o.op === `shim`);
  if (shims.length === 0)
    return {};
  const env: Record<string, string> = {};
  for (const o of shims)
    env[`REAL_${o.name.toUpperCase().replace(/[^A-Z0-9]/g, `_`)}`] = (await execFile(`sh`, [`-c`, `command -v ${o.name}`], {cwd: path})).stdout.trim();
  const native = npath.fromPortablePath(path);
  env.PATH = `${npath.fromPortablePath(ppath.join(ppath.dirname(path), `shims` as PortablePath))}:${native}/bin:${process.env.PATH}`;
  return env;
}

/** a failed command's error gets the build logs its output points at (they are gone once the fixture is) */
const withBuildLogs = (run: Run): Run => async (...args) => {
  try {
    return await run(...args);
  } catch (err: any) {
    const logs = [...String(err?.stdout ?? err?.message ?? ``).matchAll(/logs can be found here: ([^\s)]+)/g)].map(m => m[1]);
    for (const log of logs) {
      const text = await xfs.readFilePromise(npath.toPortablePath(log), `utf8`).catch(() => `(unreadable)`);
      err.message += `\n===== ${log}:\n${text.slice(-4000)}`;
    }
    throw err;
  }
};

export async function runScenario(s: Scenario, path: PortablePath, baseRun: Run) {
  // AFM plugins check the Yarn version, which the test environment reports as 0.0.0
  const run: Run = withBuildLogs(s.afmPlugins?.length
    ? (...args) => {
      const last = args[args.length - 1];
      const opts = typeof last === `object` && last !== null && !Array.isArray(last) ? args.pop() : {};
      return baseRun(...args, {...opts, env: {YARN_IS_TEST_ENV: ``, ...opts.env}});
    }
    : baseRun);
  const overlay: tests.PackageRegistry = new Map();
  const registryRoot = await xfs.mktempPromise();
  for (const pkg of s.registry ?? [])
    await addToOverlay(overlay, registryRoot, pkg);
  tests.setPackageOverlay(overlay);
  try {
    // A
    await editJson(ppath.join(path, Filename.manifest), json => Object.assign(json, {private: true, fullyEnrolledProducts: []}, s.a.root ?? {}));
    for (const [ws, manifest] of Object.entries(s.a.workspaces ?? {})) {
      await xfs.mkdirPromise(ppath.join(path, ws as PortablePath), {recursive: true});
      await xfs.writeJsonPromise(ppath.join(path, ws as PortablePath, Filename.manifest), manifest);
    }
    for (const [file, content] of Object.entries(s.a.files ?? {})) {
      await xfs.mkdirPromise(ppath.dirname(ppath.join(path, file as PortablePath)), {recursive: true});
      await xfs.writeFilePromise(ppath.join(path, file as PortablePath), content);
    }
    const plugins: Array<{path: string}> = [];
    for (const name of s.afmPlugins ?? []) {
      const to = `.yarn/plugins/afm/${name}`;
      await xfs.mkdirPromise(ppath.dirname(ppath.join(path, to as PortablePath)), {recursive: true});
      await xfs.copyFilePromise(npath.toPortablePath(`${process.env.DELTA_AFM_ROOT}/.yarn/plugins/platform/${name}`), ppath.join(path, to as PortablePath));
      plugins.push({path: to});
    }
    const rc: Record<string, any> = {...RC, ...(s.focus ? {enableTransparentWorkspaces: false} : {}), ...s.a.rc};
    if (plugins.length > 0)
      rc.plugins = [...plugins, ...(rc.plugins ?? [])];
    await xfs.writeJsonPromise(ppath.join(path, Filename.rc), rc);
    await xfs.writeFilePromise(ppath.join(path, `.gitignore` as PortablePath), `node_modules\n.yarn\n`);
    await run(`install`);
    // a focused tree A: the product's focus-recursive install over the full lockfile (afm install <product>)
    const focusEnv = s.focus ? {NM_DELTA_FOCUS: s.focus} : {};
    const installTree = async (cwd: PortablePath, env: Record<string, string> = {}) => s.focus
      ? run(`workspaces`, `focus-recursive`, ...s.focus.split(`,`), {cwd, env})
      : run(`install`, {cwd, env});
    if (s.focus)
      await installTree(path);
    await git(path, `init`, `--quiet`);
    await git(path, `config`, `user.name`, `John Doe`);
    await git(path, `config`, `user.email`, `john.doe@example.org`);
    await git(path, `config`, `commit.gpgSign`, `false`);
    await commit(path, `A`);
    // a focused bake records the product's focus (tree A is its focus-recursive install, above)
    // DELTA_BAKE_YARN=<bundle>: bake with another Yarn build (a bake format check across builds); one scenario per process
    const testBinary = process.env.TEST_BINARY;
    if (process.env.DELTA_BAKE_YARN)
      process.env.TEST_BINARY = process.env.DELTA_BAKE_YARN;
    try {
      await run(`nm-delta`, `bake`, `--out`, `node_modules/.yarn-delta-state`, ...(s.focus ? s.focus.split(`,`) : []), {env: CI});
    } finally {
      if (testBinary === undefined)
        delete process.env.TEST_BINARY;
      else
        process.env.TEST_BINARY = testBinary;
    }
    const snapshot = ppath.join(ppath.dirname(path), `tree-a` as PortablePath);
    await cp(path, snapshot);

    // B: ops run in their phase: `change` (default) before B's install, `afterInstall` after it (lockfile hand
    // edits), `beforeCommit`, then `beforeDelta` once tree A is back (state file edits default there; they touch
    // only the --delta project, other beforeDelta ops both projects)
    const phaseOf = (o: Op) => o.phase ?? (o.op === `stateEdit` || o.op === `shim` ? `beforeDelta` : o.op === `lockfileReplace` ? `afterInstall` : `change`);
    const inPhase = (p: string) => s.change.filter(o => phaseOf(o) === p);
    for (const op of inPhase(`change`))
      await applyOp(path, run, op, overlay, registryRoot);
    if (!s.change.some(o => o.op === `noInstall`))
      await run(`install`);
    for (const op of [...inPhase(`afterInstall`), ...inPhase(`beforeCommit`)])
      await applyOp(path, run, op, overlay, registryRoot);
    await commit(path, `B`);
    const late = inPhase(`beforeDelta`);

    // Yarn's install of B on tree A, beside it
    const ref = ppath.join(ppath.dirname(path), `ref` as PortablePath);
    await cp(path, ref);
    await restoreTreeA(ref, snapshot);
    for (const op of late.filter(o => o.op !== `stateEdit` && o.op !== `shim`))
      await applyOp(ref, run, op, overlay, registryRoot);
    await installTree(ref, s.env);

    // --delta
    await restoreTreeA(path, snapshot);
    for (const op of late)
      await applyOp(path, run, op, overlay, registryRoot);
    const reports = await xfs.mktempPromise();
    const jsonOut = npath.fromPortablePath(ppath.join(reports, `delta.json` as PortablePath));
    const rulesOut = npath.fromPortablePath(ppath.join(reports, `rules.json` as PortablePath));
    let exitCode = 0;
    let stdout = ``;
    let stderr = ``;
    // NM_DELTA_TRACE=<names> (the standalone runner's --trace) keeps the planner's trace lines for those names
    const trace = process.env.NM_DELTA_TRACE ? {NM_DELTA_TRACE: process.env.NM_DELTA_TRACE} : {};
    try {
      ({stdout, stderr} = await run(`install`, `--delta`, ...(s.deltaArgs ?? []), {env: {...CI, ...focusEnv, ...await shimEnv(path, late), NM_DELTA_JSON: jsonOut, NM_DELTA_RULES_OUT: rulesOut, ...trace, ...s.env}}));
    } catch (error: any) {
      exitCode = error.code ?? 1;
      stdout = error.stdout ?? String(error);
      stderr = error.stderr ?? ``;
      if (exitCode !== 3)
        throw error;
      // the caller's normal install after a stop
      await installTree(path, s.env);
    }
    const delta = await readJson(jsonOut);
    const rules = await readJson(rulesOut);
    const outcome: Outcome = {
      route: rules?.route ?? `?`,
      stop: rules?.stop?.id ?? null,
      subcase: delta?.stopSubcase ?? null,
      replaySubcase: delta?.replayStopSubcase ?? null,
      rules: Object.keys(rules?.rules ?? {}).sort(),
      exitCode,
      stdout,
      trace: stderr.split(`\n`).filter(l => l.startsWith(`[nm-delta trace`)).slice(0, 300),
    };
    const treeDelta = await treeOf(path);
    const treeYarn = await treeOf(ref);
    return {outcome, treeDelta, treeYarn};
  } finally {
    tests.setPackageOverlay(null);
  }
}

/** differences between the expected and the actual outcome, empty when they agree */
export function outcomeMismatches(s: Scenario, o: Outcome): Array<string> {
  const out: Array<string> = [];
  const e = s.expect;
  if (o.route !== e.route)
    out.push(`route: expected ${e.route}, got ${o.route}`);
  if ((e.stop ?? null) !== o.stop)
    out.push(`stop: expected ${e.stop ?? `none`}, got ${o.stop ?? `none`}`);
  if (e.stop && (e.subcase ?? null) !== o.subcase)
    out.push(`subcase: expected ${e.subcase ?? `none`}, got ${o.subcase ?? `none`}`);
  if (e.replaySubcase && e.replaySubcase !== o.replaySubcase)
    out.push(`replaySubcase: expected ${e.replaySubcase}, got ${o.replaySubcase ?? `none`}`);
  const missing = (e.rules ?? []).filter(r => !o.rules.includes(r));
  if (missing.length > 0)
    out.push(`rules not fired: ${missing.join(`, `)} (fired: ${o.rules.join(`, `) || `none`})`);
  return out;
}
