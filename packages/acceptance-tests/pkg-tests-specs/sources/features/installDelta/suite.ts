// One test per `install --delta` scenario in scenarios/*.jsonl, split over the scenarios.<n>.test.ts shards. DELTA_SCENARIOS=<regex> runs the ones whose id or
// targets match, DELTA_SCENARIOS_FILE=<regex> the ones in matching files; DELTA_SCENARIOS_OUT=<file> appends one JSON line per run (outcome, tree diff) for triage.
// The same scenarios run without jest from the standalone bundle (cli.ts, scripts/build-delta-scenarios.js).
import {npath, xfs}                 from '@yarnpkg/fslib';
import crypto                       from 'crypto';

import {checkScenario, passed}      from './check';
import {unsupported}                from './runner';
import {loadScenarios}              from './scenarioFiles';

const scenarios = loadScenarios();
const filter = process.env.DELTA_SCENARIOS ? new RegExp(process.env.DELTA_SCENARIOS) : null;
const fileFilter = process.env.DELTA_SCENARIOS_FILE ? new RegExp(process.env.DELTA_SCENARIOS_FILE) : null;

export function defineScenarios(shard: number, shards: number) {
 describe(`install --delta scenarios (${shard + 1}/${shards})`, () => {
  for (const {file, s} of scenarios) {
    // by the id, so a scenario keeps its shard while other files change
    if (crypto.createHash(`sha1`).update(s.id).digest().readUInt32LE(0) % shards !== shard)
      continue;
    if (filter && !filter.test(s.id) && !s.targets.some(t => filter.test(t)))
      continue;
    if (fileFilter && !fileFilter.test(file))
      continue;
    const name = `${s.id} [${s.targets.join(`, `)}] (${file})`;
    const why = unsupported(s);
    if (why) {
      test.skip(`${name}: ${why}`, () => {});
      continue;
    }
    // a known --delta bug: the test passes while the scenario fails, and fails once it is fixed
    const define = s.known ? test.failing : test;
    define(s.known ? `${name} (known: ${s.known})` : name, makeTemporaryMonorepoEnv({}, {}, async ({path: p, run}) => {
      const r = await checkScenario(file, s, p, run);
      if (process.env.DELTA_SCENARIOS_OUT)
        await xfs.appendFilePromise(npath.toPortablePath(process.env.DELTA_SCENARIOS_OUT), `${JSON.stringify(r)}\n`);
      if (!passed(r))
        expect({mismatches: r.mismatches, diff: r.diff}).toEqual({mismatches: [], diff: []});
    }));
  }
});
}
