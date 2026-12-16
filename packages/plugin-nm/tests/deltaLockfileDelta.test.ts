import {lockfileDelta} from '../sources/delta/planner/lockDelta';

const saxes = `"saxes@npm:^6.0.0":
  resolution: "saxes@npm:6.0.0"`;
const scheduler = `"scheduler@npm:^0.28.0":
  resolution: "scheduler@npm:0.28.0"`;
const next = `"z@npm:1":
  resolution: "z@npm:1.0.0"`;

async function changedKeys(a: string, b: string, hunk: string) {
  const {changedEntriesA, changedEntriesB} = await lockfileDelta({
    lockAP: async () => Buffer.from(a),
    lockBP: Promise.resolve(Buffer.from(b)),
    lockDiff: async () => Buffer.from(hunk),
    fileChangedP: Promise.resolve(true),
  });
  return [[...changedEntriesA.keys()].sort(), [...changedEntriesB.keys()].sort()];
}

describe(`lockfile diff boundaries`, () => {
  const before = `${saxes}\n\n${next}\n`;
  const after = `${saxes}\n\n${scheduler}\n\n${next}\n`;

  it(`only reports the inserted entry when the hunk starts with a blank line`, async () => {
    await expect(changedKeys(before, after, `@@ -2,0 +3,3 @@`)).resolves.toEqual([[], [`scheduler@npm:^0.28.0`]]);
  });

  it(`only reports the deleted entry for the reverse hunk`, async () => {
    await expect(changedKeys(after, before, `@@ -3,3 +2,0 @@`)).resolves.toEqual([[`scheduler@npm:^0.28.0`], []]);
  });

  it(`keeps both versions of an entry when a field is added or removed`, async () => {
    const withChecksum = `${saxes}\n  checksum: 10/abc\n\n${next}\n`;
    const expected = [[`saxes@npm:^6.0.0`], [`saxes@npm:^6.0.0`]];
    await expect(changedKeys(before, withChecksum, `@@ -2,0 +3 @@`)).resolves.toEqual(expected);
    await expect(changedKeys(withChecksum, before, `@@ -3 +2,0 @@`)).resolves.toEqual(expected);
  });

  it(`keeps the old entry when an insertion moves its trailing field into the new entry`, async () => {
    const trailing = `\n  linkType: hard\n`;
    await expect(changedKeys(saxes + trailing, `${saxes}\n\n${scheduler}${trailing}`, `@@ -2,0 +3,3 @@`)).resolves.toEqual([
      [`saxes@npm:^6.0.0`],
      [`saxes@npm:^6.0.0`, `scheduler@npm:^0.28.0`],
    ]);
  });
});
