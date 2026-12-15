import {Guard, LockEntry}                           from './common';
import {LockIndex, Lines, entryStartAt, parseEntry} from './lockfile';

/**
 * The lockfile side of the source delta (readSourceDelta): both lockfiles as the planner reads them (one buffer
 * when they read the same), their key indexes, and the entries git's hunks touch on each side. Started by
 * readChanges as soon as its inputs are read, so it is worked out while the manifest walk goes on
 */
export async function lockfileDelta({lockAP, lockBP, lockDiff, fileChangedP}: {lockAP: () => Promise<Buffer>, lockBP: Promise<Buffer>, lockDiff: () => Promise<Buffer>, fileChangedP: Promise<boolean>}) {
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
