import {CompactOption, deriveResolution, parseCompactMetadata, structUtils} from '@yarnpkg/core';

import {Guard}                                                              from './common';
import {unquote}                                                            from './lockfile';

const isShapeLine = (line: string) => line.startsWith(`  compactLockfile:`) || line.startsWith(`  instanceGraph:`);

/** Whether fullFormatView returns the lockfile as it is (no compactLockfile or instanceGraph line in its metadata) */
export function isFullFormat(buf: Buffer): boolean {
  const metaAt = buf.indexOf(`\n__metadata:\n`);
  if (metaAt < 0)
    return true;
  let metaEnd = buf.indexOf(`\n\n`, metaAt + 1);
  if (metaEnd < 0)
    metaEnd = buf.length;
  return !buf.toString(`utf8`, metaAt + 1, metaEnd).split(`\n`).some(isShapeLine);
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
export function fullFormatView(buf: Buffer): Buffer {
  const metaAt = buf.indexOf(`\n__metadata:\n`);
  if (metaAt < 0)
    return buf;
  let metaEnd = buf.indexOf(`\n\n`, metaAt + 1);
  if (metaEnd < 0)
    metaEnd = buf.length;
  const metaLines = buf.toString(`utf8`, metaAt + 1, metaEnd).split(`\n`);
  const compactLine = metaLines.find(line => line.startsWith(`  compactLockfile:`));
  if (!metaLines.some(isShapeLine))
    return buf;

  const compact = parseCompactMetadata(typeof compactLine === `undefined` ? undefined : unquote(compactLine.slice(`  compactLockfile:`.length)));
  // a workspace's `workspace:` dependencies come from its manifest then, which this text view does not read
  if (compact.has(CompactOption.WorkspaceEdges))
    throw new Guard(`yarn.lock leaves out workspace edges (compactLockfile: ${CompactOption.WorkspaceEdges}), which install --delta does not put back`);

  const text = buf.toString(`utf8`);
  const blocks = text.slice(metaEnd + 2).split(`\n\n`);
  const out = [text.slice(0, metaAt + 1), metaLines.filter(line => !isShapeLine(line)).join(`\n`)];
  for (const block of blocks)
    out.push(`\n\n`, block.length === 0 ? block : fullEntry(block, compact));
  return Buffer.from(out.join(``));
}

function fullEntry(block: string, compact: ReadonlySet<CompactOption>) {
  const lines = block.split(`\n`);
  const kept: Array<string> = [];
  let skipping = false;
  let version: string | null = null;
  let versionAt = -1;
  let hasResolution = false;
  for (const [k, line] of lines.entries()) {
    // a field's own lines are indented deeper than the field
    if (k > 0 && line.startsWith(`  `) && !line.startsWith(`   `)) {
      const field = line.slice(2, line.indexOf(`:`));
      skipping = INSTANCE_GRAPH_FIELDS.has(field);
      if (field === `version`) {
        version = unquote(line.slice(`  version:`.length));
        versionAt = kept.length;
      } else if (field === `resolution`) {
        hasResolution = true;
      }
    } else if (k > 0 && !line.startsWith(`   `)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  if (!hasResolution && versionAt >= 0) {
    // a long key list is written as a YAML complex key: `? "a, b, ..."`, then a line holding `:`
    const header = lines[0].startsWith(`? `) ? lines[0].slice(2) : lines[0].replace(/:$/, ``);
    const keys = unquote(header).split(`, `).map((key: string) => structUtils.parseDescriptor(key.trim()));
    const resolution = deriveResolution(keys, version, compact);
    if (resolution === null)
      throw new Guard(`yarn.lock entry ${header} has no resolution, and compactLockfile does not derive one`);
    kept.splice(versionAt + 1, 0, `  resolution: ${JSON.stringify(resolution)}`);
  }
  return kept.join(`\n`);
}
