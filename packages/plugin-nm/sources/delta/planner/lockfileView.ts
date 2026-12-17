import {CompactOption, deriveResolution, parseCompactMetadata, semverUtils, structUtils} from '@yarnpkg/core';

import {Guard}                                                                           from './common';
import {unquote}                                                                         from './lockfile';

const isShapeLine = (line: string) => line.startsWith(`  compactLockfile:`) || line.startsWith(`  instanceGraph:`);

/** Where a lockfile not in the full format has its metadata (null: in the full format, or no metadata) */
function shapeOf(buf: Buffer): {metaAt: number, metaEnd: number, metaLines: Array<string>} | null {
  const metaAt = buf.indexOf(`\n__metadata:\n`);
  if (metaAt < 0)
    return null;
  let metaEnd = buf.indexOf(`\n\n`, metaAt + 1);
  if (metaEnd < 0)
    metaEnd = buf.length;
  const metaLines = buf.toString(`utf8`, metaAt + 1, metaEnd).split(`\n`);
  return metaLines.some(isShapeLine) ? {metaAt, metaEnd, metaLines} : null;
}

function compactOf(metaLines: Array<string>): ReadonlySet<CompactOption> {
  const compactLine = metaLines.find(line => line.startsWith(`  compactLockfile:`));
  return parseCompactMetadata(typeof compactLine === `undefined` ? undefined : unquote(compactLine.slice(`  compactLockfile:`.length)));
}

/** Whether fullFormatView returns the lockfile as it is (no compactLockfile or instanceGraph line in its metadata) */
export function isFullFormat(buf: Buffer): boolean {
  return shapeOf(buf) === null;
}

/** Whether the lockfile leaves out its workspaces' manifest `workspace:` dependencies (compactLockfile
 * `workspaceEdges`): fullFormatView then needs them from the manifests of the same commit */
export function leavesOutWorkspaceEdges(buf: Buffer): boolean {
  const shape = shapeOf(buf);
  return shape !== null && compactOf(shape.metaLines).has(CompactOption.WorkspaceEdges);
}

/**
 * What compactLockfile `workspaceEdges` leaves out of a workspace's entry (lockfileShape.ts
 * getPersistedDependencies), from the manifest's bytes: the dependencies WorkspaceResolver reads (Manifest.load:
 * `dependencies`, then `optionalDependencies` over them, then `devDependencies` over both) whose range is a
 * `workspace:` one (an optional one too: the lockfile lists it under `dependencies:`, its meta apart)
 */
export function workspaceEdgesOf(body: Buffer, wsPath: string): Map<string, string> {
  let manifest: any;
  try {
    manifest = JSON.parse(body.toString(`utf8`).replace(/^\uFEFF/, ``) || `{}`);
  } catch (error) {
    throw new Guard(`${wsPath || `.`}/package.json does not parse (${error.message}): its workspace edges are not known`, `package-json-does-not-parse`);
  }
  const merged = new Map<string, string>();
  for (const field of [`dependencies`, `optionalDependencies`, `devDependencies`]) {
    const deps = manifest?.[field];
    if (typeof deps !== `object` || deps === null)
      continue;
    for (const [name, range] of Object.entries(deps)) {
      if (typeof range === `string`) {
        merged.set(name, range);
      }
    }
  }
  const edges = new Map<string, string>();
  for (const [name, range] of merged)
    if (range.startsWith(WORKSPACE))
      edges.set(name, range);
  return edges;
}

// What enableInstanceGraph adds to an entry (Project.ts LockfileInstanceGraphFields): Yarn's peer pass computes
// the same from the full format, which is what the planner models
const INSTANCE_GRAPH_FIELDS = new Set([`originalDescriptors`, `dependencyOverrides`, `virtuals`]);

/**
 * yarn.lock as the planner reads it, in the full format: every scan here reads `resolution:` lines and leaves the
 * instance graph to Yarn's peer pass. A lockfile already in that format is returned as it is (the same buffer).
 * One written with enableInstanceGraph or compactLockfile is written back as Yarn writes it with both off: the
 * resolutions readers derive (lockfileShape.ts deriveResolution) are put back and the instance-graph fields and
 * metadata are left out, so the planner sees the same bytes for the same install whichever format a side uses.
 * With `workspaceEdges` the view leaves the workspace edges out as the file does: entries parsed out of it get them
 * back from the manifests (lockfile.ts lendWorkspaceEdges), and stripWorkspaceEdges cuts the other side's view to
 * match when only one side's file leaves them out.
 */
export function fullFormatView(buf: Buffer): Buffer {
  const shape = shapeOf(buf);
  if (shape === null)
    return buf;
  const {metaAt, metaEnd, metaLines} = shape;
  const compact = compactOf(metaLines);

  // the entries after the metadata, one `\n\n`-separated block at a time
  const out = [buf.subarray(0, metaAt + 1), Buffer.from(metaLines.filter(line => !isShapeLine(line)).join(`\n`))];
  const separator = Buffer.from(`\n\n`);
  for (let at = metaEnd; ;) {
    const start = Math.min(at + 2, buf.length);
    let end = buf.indexOf(separator, start);
    if (end < 0)
      end = buf.length;
    const block = buf.toString(`utf8`, start, end);
    out.push(separator, block.length === 0 ? Buffer.alloc(0) : Buffer.from(fullEntry(block, compact)));
    if (end >= buf.length)
      break;
    at = end;
  }
  return Buffer.concat(out);
}

/**
 * The resolutions fullFormatView puts back on the entries whose keys name a workspace (compactLockfile
 * `workspaceResolutions`), read off the file as it is: with the `resolution:` lines the file has, these are the
 * view's workspace and local resolutions (the others it derives are `npm:` ones), without converting the rest.
 * `memo` keeps what was derived, by compact options, key line and version, for the other side's lockfile
 */
export function derivedWorkspaceResolutions(buf: Buffer, memo: Map<string, string> = new Map()): Array<string> {
  const shape = shapeOf(buf);
  if (shape === null)
    return [];
  const compact = compactOf(shape.metaLines);
  if (!compact.has(CompactOption.WorkspaceResolutions))
    return [];
  const shapeKey = [...compact].sort().join(`,`);
  const out: Array<string> = [];
  const needle = Buffer.from(`@workspace:`);
  // fieldsOf's fields, found in the bytes: a field line is indented by exactly two spaces
  const resolutionField = Buffer.from(`\n  resolution:`);
  const versionField = Buffer.from(`\n  version:`);
  let blockEnd = -1;
  for (let at = buf.indexOf(needle, shape.metaEnd); at >= 0; at = buf.indexOf(needle, at + 1)) {
    if (at < blockEnd)
      continue;
    const lineStart = buf.lastIndexOf(10, at) + 1;
    // an entry's key line (a field's lines are indented)
    if (buf[lineStart] === 32)
      continue;
    let end = buf.indexOf(`\n\n`, lineStart);
    if (end < 0)
      end = buf.length;
    blockEnd = end;
    const block = buf.subarray(lineStart, end);
    // (fullEntry derives a resolution only for an entry with none and a version)
    const versionAt = block.indexOf(versionField);
    if (versionAt < 0 || block.indexOf(resolutionField) >= 0)
      continue;
    let versionEnd = block.indexOf(10, versionAt + 1);
    if (versionEnd < 0)
      versionEnd = block.length;
    let keyEnd = block.indexOf(10);
    if (keyEnd < 0)
      keyEnd = block.length;
    const version = unquote(block.toString(`utf8`, versionAt + versionField.length, versionEnd));
    const keyLine = block.toString(`utf8`, 0, keyEnd);
    // (the other side's lockfile holds most of the same entries)
    const memoKey = `${shapeKey}\n${version}\n${keyLine}`;
    let derived = memo.get(memoKey);
    if (derived === undefined)
      memo.set(memoKey, derived = derive(keyLine, version, compact));
    out.push(derived);
  }
  return out;
}

/** An entry's fields as fullEntry reads them: where its version is, and whether it has a resolution */
function fieldsOf(lines: Array<string>, onLine?: (line: string, skipped: boolean) => void) {
  let skipping = false;
  let version: string | null = null;
  let versionAt = -1;
  let kept = 0;
  let hasResolution = false;
  for (const [k, line] of lines.entries()) {
    // a field's own lines are indented deeper than the field
    if (k > 0 && line.startsWith(`  `) && !line.startsWith(`   `)) {
      const field = line.slice(2, line.indexOf(`:`));
      skipping = INSTANCE_GRAPH_FIELDS.has(field);
      if (field === `version`) {
        version = unquote(line.slice(`  version:`.length));
        versionAt = kept;
      } else if (field === `resolution`) {
        hasResolution = true;
      }
    } else if (k > 0 && !line.startsWith(`   `)) {
      skipping = false;
    }
    onLine?.(line, skipping);
    if (!skipping) {
      kept++;
    }
  }
  return {version, versionAt, hasResolution};
}

// structUtils.parseDescriptor's pattern (DESCRIPTOR_REGEX_LOOSE): scope, name, range
const DESCRIPTOR = /^(?:@([^/]+?)\/)?([^@/]+?)(?:@(.+))?$/;
const WORKSPACE = `workspace:`;

/**
 * lockfileShape.ts deriveResolution on the keys as text: the same string, without hashing a descriptor per key
 * or semver-parsing every workspace path (that costs most of a first view of a large lockfile). `undefined`
 * for a key parseDescriptor would not take as it is, which derive leaves to Yarn's
 */
function deriveFromKeys(keys: Array<string>, version: string | null, compact: ReadonlySet<CompactOption>): string | null | undefined {
  const parsed: Array<{ident: string, range: string}> = [];
  for (const key of keys) {
    const match = DESCRIPTOR.exec(key);
    // (parseDescriptor throws on a range `unknown`, its placeholder for none)
    if (match === null || match[3] === undefined || match[3] === `unknown`)
      return undefined;
    const [, scope, name, range] = match;
    parsed.push({ident: scope !== undefined ? `@${scope}/${name}` : name, range});
  }

  if (parsed.some(({range}) => range.startsWith(WORKSPACE))) {
    if (!compact.has(CompactOption.WorkspaceResolutions))
      return null;
    // findWorkspacePathDescriptor: the first workspace range that is not `^`, `~` or a semver range
    const path = parsed.find(({range}) => {
      if (!range.startsWith(WORKSPACE))
        return false;
      const rest = range.slice(WORKSPACE.length);
      // (semver keeps a `/` in the comparator it is part of, and no comparator has one: validRange is null)
      return rest !== `^` && rest !== `~` && (rest.includes(`/`) || semverUtils.validRange(rest) === null);
    });
    return path !== undefined ? `${path.ident}@${path.range}` : null;
  }

  if (!compact.has(CompactOption.NpmResolutions) || version === null)
    return null;
  return `${parsed[0].ident}@npm:${version}`;
}

function derive(keyLine: string, version: string | null, compact: ReadonlySet<CompactOption>): string {
  // a long key list is written as a YAML complex key: `? "a, b, ..."`, then a line holding `:`
  const header = keyLine.startsWith(`? `) ? keyLine.slice(2) : keyLine.replace(/:$/, ``);
  const keys: Array<string> = unquote(header).split(`, `).map((key: string) => key.trim());
  let resolution = deriveFromKeys(keys, version, compact);
  if (resolution === undefined) {
    try {
      resolution = deriveResolution(keys.map(key => structUtils.parseDescriptor(key)), version, compact);
    } catch (error) {
      // a key the planner's split does not read as Yarn's (a hand-edited file): a normal install reads it
      throw new Guard(`yarn.lock entry ${header}: ${error.message}`, `yarn-lock-entry`);
    }
  }
  if (resolution === null)
    throw new Guard(`yarn.lock entry ${header} has no resolution, and compactLockfile does not derive one`, `yarn-lock-entry-no-resolution`);
  return resolution;
}

function fullEntry(block: string, compact: ReadonlySet<CompactOption>) {
  const lines = block.split(`\n`);
  const kept: Array<string> = [];
  const {version, versionAt, hasResolution} = fieldsOf(lines, (line, skipped) => {
    if (!skipped) {
      kept.push(line);
    }
  });
  if (!hasResolution && versionAt >= 0)
    kept.splice(versionAt + 1, 0, `  resolution: ${JSON.stringify(derive(lines[0], version, compact))}`);
  return kept.join(`\n`);
}

const DEPENDENCY_LINE = /^ {4}("(?:[^"\\]|\\.)*"|[^:]+):\s*(.*)$/;

/** A workspace entry's dependencies, by key line, in a view (null: the block is not a workspace's) */
function workspaceDepsOf(block: string): {keyLine: string, wsPath: string, lines: Array<string>, deps: Array<[string, string, number]>} | null {
  if (!block.includes(`@workspace:`))
    return null;
  const lines = block.split(`\n`);
  const resolution = lines.find(line => line.startsWith(`  resolution: `));
  const raw = resolution === undefined ? `` : unquote(resolution.slice(`  resolution:`.length));
  const wsAt = raw.indexOf(`@workspace:`, 1);
  if (wsAt < 0)
    return null;
  const ref = raw.slice(wsAt + `@workspace:`.length);
  const deps: Array<[string, string, number]> = [];
  const at = lines.indexOf(`  dependencies:`);
  if (at >= 0) {
    for (let k = at + 1; k < lines.length && lines[k].startsWith(`    `); k++) {
      const m = lines[k].match(DEPENDENCY_LINE);
      if (m === null)
        throw new Guard(`yarn.lock entry ${lines[0]}: a dependency line the planner does not read (${JSON.stringify(lines[k])})`, `yarn-lock-entry-dependency-line`);
      deps.push([unquote(m[1]), unquote(m[2]), k]);
    }
  }
  return {keyLine: lines[0], wsPath: ref === `.` ? `` : ref, lines, deps};
}

/**
 * A full-format view cut to the shape of `edgeless`, the other side's view of a file that leaves workspace edges out
 * (the one run where a side's file switches to `workspaceEdges`): a workspace entry drops each `workspace:`
 * dependency the other side's entry of the same keys does not list. What a file leaves out is what equals the
 * manifest, and the entries parsed out of the result get the manifest's back (lendWorkspaceEdges), so they read as
 * in the full format; what differs between the sides is then what differs between the files, without the manifests
 * being read. An entry whose keys the other side does not have is kept as it is. `removed` holds what was cut, by
 * workspace path: the full view's edges, for its entries to get back
 */
export function stripWorkspaceEdges(full: Buffer, edgeless: Buffer): {view: Buffer, removed: Map<string, Map<string, string>>} {
  const removed = new Map<string, Map<string, string>>();
  const listed = new Map<string, Set<string>>();
  for (const block of edgeless.toString(`utf8`).split(`\n\n`)) {
    const ws = workspaceDepsOf(block);
    if (ws !== null) {
      listed.set(ws.keyLine, new Set(ws.deps.map(([name]) => name)));
    }
  }
  const blocks = full.toString(`utf8`).split(`\n\n`);
  for (const [b, block] of blocks.entries()) {
    const ws = workspaceDepsOf(block);
    const names = ws && listed.get(ws.keyLine);
    if (!ws || !names)
      continue;
    const cut = ws.deps.filter(([name, range]) => range.startsWith(WORKSPACE) && !names.has(name));
    if (cut.length === 0)
      continue;
    removed.set(ws.wsPath, new Map(cut.map(([name, range]) => [name, range])));
    const drop = new Set(cut.map(([, , k]) => k));
    // (no `dependencies:` line once none is left, as the file writes it)
    if (drop.size === ws.deps.length)
      drop.add(ws.deps[0][2] - 1);
    blocks[b] = ws.lines.filter((_, k) => !drop.has(k)).join(`\n`);
  }
  return {view: Buffer.from(blocks.join(`\n\n`)), removed};
}
