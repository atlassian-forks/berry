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
 * The `workspace:` dependencies of the workspace at a path ('' for the root), by name, as its manifest declares
 * them (workspaceEdgesOf); null when the commit has no manifest there
 */
export type WorkspaceEdges = (wsPath: string) => ReadonlyMap<string, string> | null;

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
    throw new Guard(`${wsPath || `.`}/package.json does not parse (${error.message}): its workspace edges are not known`);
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
 */
export function fullFormatView(buf: Buffer, edgesOf?: WorkspaceEdges): Buffer {
  const shape = shapeOf(buf);
  if (shape === null)
    return buf;
  const {metaAt, metaEnd, metaLines} = shape;
  const compact = compactOf(metaLines);
  // a workspace's `workspace:` dependencies come from its manifest then
  if (compact.has(CompactOption.WorkspaceEdges) && typeof edgesOf === `undefined`)
    throw new Guard(`yarn.lock leaves out workspace edges (compactLockfile: ${CompactOption.WorkspaceEdges}), and no manifests were given to put them back`);

  // the entries after the metadata, one `\n\n`-separated block at a time
  const out = [buf.subarray(0, metaAt + 1), Buffer.from(metaLines.filter(line => !isShapeLine(line)).join(`\n`))];
  const separator = Buffer.from(`\n\n`);
  for (let at = metaEnd; ;) {
    const start = Math.min(at + 2, buf.length);
    let end = buf.indexOf(separator, start);
    if (end < 0)
      end = buf.length;
    const block = buf.toString(`utf8`, start, end);
    out.push(separator, block.length === 0 ? Buffer.alloc(0) : Buffer.from(fullEntry(block, compact, edgesOf)));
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
      throw new Guard(`yarn.lock entry ${header}: ${error.message}`);
    }
  }
  if (resolution === null)
    throw new Guard(`yarn.lock entry ${header} has no resolution, and compactLockfile does not derive one`);
  return resolution;
}

function fullEntry(block: string, compact: ReadonlySet<CompactOption>, edgesOf?: WorkspaceEdges) {
  const lines = block.split(`\n`);
  const kept: Array<string> = [];
  const {version, versionAt, hasResolution} = fieldsOf(lines, (line, skipped) => {
    if (!skipped) {
      kept.push(line);
    }
  });
  if (!hasResolution && versionAt >= 0)
    kept.splice(versionAt + 1, 0, `  resolution: ${JSON.stringify(derive(lines[0], version, compact))}`);
  if (edgesOf && compact.has(CompactOption.WorkspaceEdges))
    putEdgesBack(kept, edgesOf);
  return kept.join(`\n`);
}

// syml.ts: the keys stringifySyml writes first, in this order, and the strings it writes unquoted
const SPECIAL_KEYS = [`__metadata`, `version`, `resolution`, `dependencies`, `peerDependencies`, `dependenciesMeta`, `peerDependenciesMeta`, `binaries`];
const SIMPLE_STRING = /^(?![-?:,\][{}#&*!|>'"%@` \t\r\n]).([ \t]*(?![,\][{}:# \t\r\n]).)*$/;
const symlString = (value: string) => SIMPLE_STRING.test(value) ? value : JSON.stringify(value);
const symlKeyOrder = (a: string, b: string) => {
  const ai = SPECIAL_KEYS.indexOf(a);
  const bi = SPECIAL_KEYS.indexOf(b);
  if (ai === -1 && bi === -1)
    return a < b ? -1 : a > b ? 1 : 0;
  return ai === -1 ? 1 : bi === -1 ? -1 : ai - bi;
};

/**
 * A workspace entry's `dependencies:` as the full format writes it: the manifest's `workspace:` dependencies the
 * entry left out are added back. One the entry lists kept another range than the manifest's (a reduced one:
 * getPersistedDependencies writes those), and Yarn asserts none of the manifest's is missing from the package
 */
function putEdgesBack(kept: Array<string>, edgesOf: WorkspaceEdges) {
  const resolutionAt = kept.findIndex(line => line.startsWith(`  resolution: `));
  if (resolutionAt < 0)
    return;
  const resolution = unquote(kept[resolutionAt].slice(`  resolution:`.length));
  const ws = resolution.indexOf(`@workspace:`, 1);
  if (ws < 0)
    return;
  const raw = resolution.slice(ws + `@workspace:`.length);
  const edges = edgesOf(raw === `.` ? `` : raw);
  if (edges === null)
    throw new Guard(`yarn.lock lists the workspace ${raw}, which has no manifest: its workspace edges are not known`);
  if (edges.size === 0)
    return;
  const depsAt = kept.indexOf(`  dependencies:`);
  let end = depsAt + 1;
  const deps = new Map<string, string>();
  if (depsAt >= 0) {
    for (; end < kept.length && kept[end].startsWith(`    `); end++) {
      const line = kept[end].slice(4);
      const sep = line.startsWith(`"`) ? line.indexOf(`": `) + 1 : line.indexOf(`: `);
      if (sep <= 0)
        throw new Guard(`yarn.lock entry ${resolution}: a dependency line the planner does not read (${JSON.stringify(kept[end])})`);
      deps.set(unquote(line.slice(0, sep)), kept[end]);
    }
  }
  let added = false;
  for (const [name, range] of edges) {
    if (!deps.has(name)) {
      deps.set(name, `    ${symlString(name)}: ${symlString(range)}`);
      added = true;
    }
  }
  if (!added)
    return;
  const block = [`  dependencies:`, ...[...deps.keys()].sort(symlKeyOrder).map(name => deps.get(name)!)];
  if (depsAt >= 0) {
    kept.splice(depsAt, end - depsAt, ...block);
  } else {
    kept.splice(resolutionAt + 1, 0, ...block);
  }
}
