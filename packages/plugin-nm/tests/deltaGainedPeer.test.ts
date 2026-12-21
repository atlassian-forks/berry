import {followExtensions, FollowExtensionsInput} from '../sources/delta/planner/extensions';
import {lockfileDelta}                           from '../sources/delta/planner/lockDelta';

const consumer = `"consumer@npm:1":
  resolution: "consumer@npm:1.0.0"
  peerDependencies:
    provider: "*"`;

const legacy = `"parent@npm:9":
  resolution: "parent@npm:9.0.0"
  dependencies:
    consumer: "npm:1"`;

const parent = (keys: string, version: string, provides: boolean) => `"${keys}":
  resolution: "parent@npm:${version}"
  dependencies:
    consumer: "npm:1"${provides ? `\n    provider: "npm:1"` : ``}`;

async function plan({provides = true, legacyAt = `absent`}: {provides?: boolean, legacyAt?: `absent` | `use` | `folder`} = {}) {
  const old = parent(`parent@npm:40.0.0, parent@npm:^40`, `40.0.0`, provides);
  const next = parent(`parent@npm:41.0.0, parent@npm:^41`, `41.0.0`, true);
  const kept = parent(`parent@npm:^40`, `40.0.0`, provides);
  const a = [old, legacy, consumer].join(`\n\n`);
  const b = [next, legacy, kept, consumer].join(`\n\n`);
  // Git aligns the body of version 40 and reports version 9 on both sides.
  const added = next.split(`\n`).length + legacy.split(`\n`).length + 3;
  const removed = legacy.split(`\n`).length + 1;
  const first = old.split(`\n`).length + 2;
  const delta = await lockfileDelta({
    lockAP: async () => Buffer.from(a),
    lockBP: Promise.resolve(Buffer.from(b)),
    lockDiff: async () => Buffer.from(`@@ -1 +1,${added} @@\n@@ -${first},${removed} +${first + added - 2},0 @@`),
    fileChangedP: Promise.resolve(true),
  });
  const workspace = {u: `parent$wsroot$@workspace:pkg`, i: `parent@workspace:pkg`, c: `pkg`, p: 1, soft: 1};
  const i = `parent@npm:9.0.0`;
  const records = new Map<string, unknown>([
    [`\u0000extensions`, []],
    [`parent`, {
      uses: legacyAt === `use` ? [workspace, {i, r: `parent@npm:9`, u: `other@npm:1`, c: ``, p: 0}] : [workspace],
      folders: legacyAt === `folder` ? [{i, f: `node_modules/parent`, loc: i}] : [],
    }],
  ]);
  const state = {get: (key: string) => records.get(key) ?? null} as FollowExtensionsInput['state'];
  return followExtensions({
    ...delta, state, counts: {}, focusA: null, focusRaw: new Map(), manifests: new Map(),
    packageExtensionsChanged: false, rcA: null, rcB: null,
  });
}

describe(`gained peer providers`, () => {
  it(`ignores a moved, unchanged version absent from the baked tree`, async () => {
    await expect(plan()).resolves.toBeDefined();
  });

  it(`still stops when the previous version lacked the provider`, async () => {
    await expect(plan({provides: false})).rejects.toMatchObject({subcase: `gained-other-version-at-a`});
  });

  it.each([`use`, `folder`] as const)(`keeps an ambiguous version with a baked %s`, async legacyAt => {
    await expect(plan({legacyAt})).rejects.toMatchObject({subcase: `gained-other-version-at-a`});
  });
});
