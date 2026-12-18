# `install --delta` scenario suite

Each scenario is a tiny project at A, one known change to B, and the outcome `yarn install --delta` must give for
it. The runner installs A, bakes it (`nm-delta bake`), applies the change, then compares two projects that start
from tree A:

- Yarn's own install of B, and
- `yarn install --delta` (plus the normal install the caller runs after a full stop, exit code 3).

A scenario fails when:

- **the node_modules trees differ** (every path, mode, content hash and link target): always a `--delta` bug;
- **the route, stop, sub-case or rules differ** from `expect`: a behaviour change. If it is intended, update the
  scenario in the same change.

Scenarios live in `scenarios/*.jsonl`, one JSON object per line (format: `scenarios/SCHEMA.md`). `generic.jsonl`
covers everyday changes; the others target one stop, sub-case or rule of `plugin-nm/sources/delta/RULES.md` each
(file names say where they came from: catalogue passes, mutation kills, hard-to-reach branches).

Scenarios mined from a private project's real installs (AFM's) live in that project, not here: AFM keeps them in
`platform/build/ci/yarn-delta-scenarios/scenarios/`. Add such a folder with `--extra-scenarios <folder>` or
`DELTA_SCENARIOS_EXTRA=<folder>` (jest too); scenarios that load AFM's Yarn plugins also need `--afm-root` or
`DELTA_AFM_ROOT`.

## Run

With jest, against `packages/yarnpkg-cli/bundles/yarn.js` (build it first with `yarn build:cli`) or `TEST_BINARY`:

```sh
cd packages/acceptance-tests
yarn test:integration installDelta/scenarios --maxWorkers=6
DELTA_SCENARIOS='^gen-' DELTA_SCENARIOS_FILE='^generic' DELTA_SCENARIOS_OUT=/tmp/out.jsonl yarn test:integration installDelta/scenarios
```

Standalone, without jest or this repository: `scripts/build-delta-scenarios.js` builds one file with the runner,
the mock registry, its fixture packages, the scenarios and RULES.md (AFM's `yarn-rc-integrity` pipeline runs it):

```sh
yarn node scripts/build-delta-scenarios.js
node packages/acceptance-tests/bundles/delta-scenarios.cjs --yarn packages/yarnpkg-cli/bundles/yarn.js --coverage
node packages/acceptance-tests/bundles/delta-scenarios.cjs --help
```

It ends with the coverage of RULES.md: the rules, stop sub-cases and replay-path codes some passing scenario
reached (`--coverage` lists the ones none did).

## Add a scenario

- A new stop, sub-case or rule gets a scenario that reaches it and, where a small edit should not stop, a `-near`
  one that stays on the fast path.
- Use the registry fixtures (`pkg-tests-fixtures/packages`) or define packages in `registry` (bins and modes
  included); state-file edits (`stateEdit` with `header`, `names`, `containers`, ...) and PATH shims reach the
  branches a plain project cannot.
- A scenario that shows a `--delta` bug not fixed yet gets `known` (the reason and where it is tracked): it is
  reported but does not fail, and fails once it passes so the `known` goes with the fix.
- The standalone runner runs a scenario that errors (a command failed, a timeout) once more and lists it as retried;
  a wrong outcome or tree is never retried. Errors include the build logs of failed scripts.
- A scenario that does not reach its target gets `unreached`; its `expect` pins what it does give and the target's
  expect moves to `wanted`. Coverage counts only what really fired.

## Files

- `runner.ts`: builds and runs one scenario (ops, state-file edits, tree snapshot).
- `check.ts`: the verdict of one scenario; `suite.ts` and `scenarios.<n>.test.ts`: the jest suite.
- `cli.ts`, `scenarioFiles.ts`, `coverage.ts`: the standalone runner.
- `fuzz/gen.js`: random scenarios over a small peer-heavy registry, not part of the suite. Per seed:
  `node fuzz/gen.js --seed <n> --count 100 --out /tmp/fuzz`, then the standalone runner with `--scenarios /tmp/fuzz`.
  Any tree diff it lists is a `--delta` bug (route and rule mismatches are expected): minimise it into
  `scenarios/fixes.jsonl`.
