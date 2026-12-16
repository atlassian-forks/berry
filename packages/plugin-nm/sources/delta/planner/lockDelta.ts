import {Guard, LockEntry}                           from './common';
import {LockIndex, Lines, entryStartAt, parseEntry} from './lockfile';

// Compare whole entries only when both lockfiles have unambiguous keys in the same relative order.
function compareBlocks(a: Buffer, b: Buffer, counts: Record<string, number>) {
  const sep = Buffer.from(`\n\n`);
  const simple = Buffer.from(`\n"`);
  const complex = Buffer.from(`\n? `);
  const scan = (buf: Buffer) => {
    const map = new Map<string, [number, number]>();
    let preamble = 0;
    for (let start = 0; start < buf.length;) {
      let end = buf.indexOf(sep, start);
      if (end < 0)
        end = buf.length;
      if (buf[start] === 34 || (buf[start] === 63 && buf[start + 1] === 32)) {
        const nl = buf.indexOf(10, start);
        if (nl < 0 || nl >= end)
          return null;
        const body = buf.subarray(nl, end);
        if (body.includes(simple) || body.includes(complex))
          return null;
        const header = buf.toString(`latin1`, start, nl);
        if (map.has(header))
          return null;
        map.set(header, [start, end]);
      } else if (map.size === 0 && (buf[start] === 35 || buf[start] === 95)) {
        preamble = end + 2;
      } else {
        return null;
      }
      start = end + 2;
    }
    return map.size === 0 || preamble === 0 ? null : {map, preamble};
  };
  const left = scan(a);
  const right = scan(b);
  if (!left || !right || a.compare(b, 0, right.preamble, 0, left.preamble) !== 0)
    return null;
  counts.orderedScannedA = left.map.size;
  counts.orderedScannedB = right.map.size;
  const startsA = new Set<number>();
  const startsB = new Set<number>();
  let previous = -1;
  for (const [key, [start, end]] of left.map) {
    const other = right.map.get(key);
    if (other) {
      if (other[0] <= previous)
        return null;
      previous = other[0];
      if (a.compare(b, other[0], other[1], start, end) === 0)
        continue;
      startsB.add(other[0]);
    }
    startsA.add(start);
  }
  for (const [key, [start]] of right.map)
    if (!left.map.has(key))
      startsB.add(start);
  return {startsA, startsB: new Set([...startsB].sort((x, y) => x - y))};
}

/**
 * The lockfile side of the source delta (readSourceDelta): both lockfiles as the planner reads them (one buffer
 * when they read the same), their key indexes, and the changed entries on each side. Started by
 * readChanges as soon as its inputs are read, so it is worked out while the manifest walk goes on
 */
export async function lockfileDelta({lockAP, lockBP, lockDiff, fileChangedP, counts}: {counts: Record<string, number>, lockAP: () => Promise<Buffer>, lockBP: Promise<Buffer>, lockDiff: () => Promise<Buffer>, fileChangedP: Promise<boolean>}) {
  const lockB = await lockBP;
  const lockAView = await fileChangedP ? await lockAP() : lockB;
  // a lockfile whose file changed only its format (fullFormatView) reads the same at A and B
  const lockA = lockAView.equals(lockB) ? lockB : lockAView;
  const lockChanged = lockA !== lockB;
  const indexB = new LockIndex(lockB);
  // A's keys, indexed on first use (a dependency of a package a changed extension picks that B no longer lists)
  const indexA = lockA === lockB ? indexB : new LockIndex(lockA);
  const changedEntriesA = new Map<string, LockEntry>();
  const changedEntriesB = new Map<string, LockEntry>();
  if (lockChanged) {
    const started = performance.now();
    const blocks = compareBlocks(lockA, lockB, counts);
    counts.orderedFallback = Number(!blocks);
    counts.orderedUsed = Number(!!blocks);
    const {startsA, startsB} = blocks ?? await (async () => {
      const diff = (await lockDiff()).toString(`utf8`);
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
          if (s >= 0) {
            startsA.add(s);
          }
        }
        for (let l = ob; l < ob + cb; l++) {
          const s = entryStartAt(lockB, linesB.offsetOf(l));
          if (s >= 0) {
            startsB.add(s);
          }
        }
        // a pure insertion or deletion also touches the entry it lands in
        if (ca === 0) {
          const s = entryStartAt(lockA, linesA.offsetOf(Math.max(1, oa)));
          if (s >= 0) {
            startsA.add(s);
          }
        }
        if (cb === 0) {
          const s = entryStartAt(lockB, linesB.offsetOf(Math.max(1, ob)));
          if (s >= 0) {
            startsB.add(s);
          }
        }
      }
      return {startsA, startsB};
    })();
    counts.lockCompareUs = Math.round((performance.now() - started) * 1000);
    counts.lockTouchedA = startsA.size;
    counts.lockTouchedB = startsB.size;
    for (const s of startsA) {
      const {entry} = parseEntry(lockA, s);
      if (entry.resolution) {
        changedEntriesA.set(entry.keys.join(`, `), entry);
      }
    }
    for (const s of startsB) {
      const {entry} = parseEntry(lockB, s);
      if (entry.resolution) {
        changedEntriesB.set(entry.keys.join(`, `), entry);
      }
    }
  }
  return {lockA, lockB, indexA, indexB, changedEntriesA, changedEntriesB};
}
