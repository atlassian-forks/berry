# Scenario catalogue: one scenario per line

Goal: for every stop sub-case code, replay-path code and rule in the release `install --delta` source, a minimal
fixture scenario: a tiny project at A, one known change to B, and the outcome `--delta` must give. A future harness
(berry acceptance tests, mock npm registry, as in `example-installDeltaIntegrity.test.ts`) runs each one: install A,
`nm-delta bake`, apply the change, commit B, `install --delta`, then compares the tree with a normal install of B and
checks route / stop / sub-case / rules fired.

Each line of `scenarios-<n>.jsonl` is one JSON object:

```json
{
  "id": "sc-merged-other-peers-1",
  "targets": ["stop-merged-instance-peers/merged-other-peers"],
  "trigger": "one sentence: the change, in package-graph terms, that makes the planner take this branch",
  "registry": [
    {"name": "lib", "version": "1.0.0", "dependencies": {"dep": "^1.0.0"}, "peerDependencies": {"react": "*"}}
  ],
  "a": {
    "root": {"workspaces": ["packages/*"], "dependencies": {}},
    "workspaces": {"packages/app": {"name": "app", "dependencies": {"lib": "1.0.0"}}},
    "rc": {},
    "files": {}
  },
  "change": [
    {"op": "set", "file": "packages/app/package.json", "at": "dependencies.lib", "value": "2.0.0"}
  ],
  "focus": null,
  "env": {},
  "needs": [],
  "expect": {"route": "replay", "stop": "stop-merged-instance-peers", "subcase": "merged-other-peers",
             "replaySubcase": null, "rules": []},
  "feasible": true,
  "confidence": "medium",
  "why": "how the fixture reaches the branch, citing file:line in the release source",
  "evidence": "AFM pair label or RULES.md line it is modelled on"
}
```

Field rules:

- `registry`: packages the mock registry serves (fixed for the whole test). Reuse names from
  `registry-fixtures.txt` when one fits, else define new ones (any name; versions are folders the harness
  generates). A scenario that needs a new version published between A and B uses the op `publish` below.
  A package's `dist-tags` is passed to the registry as is; `files` maps paths to contents (bins and `index.js` are written when missing), `modes` maps paths
  to octal modes (`"755"`).
- `a`: the project at A. Root manifest is always `private: true`; `.yarnrc.yml` always has `nodeLinker:
  node-modules`, `deltaVersion: 1`, `nmDirClone: false`, `enableMirror: false`; `rc` adds to it.
- `change` ops (applied in order, then Yarn resolves B with a normal `yarn install` unless the op list ends with
  `{"op": "noInstall"}`):
  - `{"op": "set", "file", "at": "<dot path>", "value"}`, `{"op": "delete", "file", "at"}` on any JSON file
  - `{"op": "addWorkspace", "path", "manifest"}`, `{"op": "removeWorkspace", "path"}`, `{"op": "moveWorkspace", "from", "to"}`
  - `{"op": "rc", "set": {...}}` / `{"op": "rc", "delete": ["key"]}` on `.yarnrc.yml`
  - `{"op": "write", "path", "content"}`, `{"op": "rm", "path"}` for other files (bins, `.env.yarn`, patches)
  - `{"op": "publish", "package": {...}}`: the registry gains a version before B resolves
  - `{"op": "run", "args": ["up", "-R", "x"]}`: a Yarn command in the project
  - `{"op": "lockfileReplace", "find": "<regex>", "replace": "...", "flags": "g"}`: hand edit of B's yarn.lock
    (phase `afterInstall` by default)
  - `{"op": "shell", "cmd": "...", "env": {...}}`: a sh command in the project
  - `{"op": "stateEdit", ...}` (phase `beforeDelta` by default, the --delta project only) on
    `node_modules/.yarn-delta-state` (or `file`):
    - `header: {key: value | null}` sets or deletes header keys
    - `patch: {key: {...}}` merges into a JSON record, `set: {key: value}` replaces or adds one, `drop: [key]` hides one
    - `names: {"<package>": "<JS body>"}` edits a binary name record: the body gets `r`, the record as the reader
      decodes it (`r.uses` plain use objects, `r.containers` `{path: [parent, locs, workspace]}`), e.g.
      `"delete r.containers['node_modules/lib'];"`
    - `containers: "<JS body>"` edits the container table: `t` is `[{path, parent, locs, workspace}]`
    - `bytes: [{at, hex}]` overwrites raw bytes, `truncate: <length>` cuts the file (applied last)
  - `{"op": "shim", "name": "git", "script": "<sh>"}`: a tool on PATH for the --delta run only; the script finds the
    real one as `$REAL_GIT` (`REAL_<NAME>`)
  - Any op takes `"phase"`: `change` (before B's install, the default), `afterInstall`, `beforeCommit` or
    `beforeDelta` (after tree A is restored, on both projects except `stateEdit` and `shim`).
  - An op with only `describe` is a first-pass placeholder and makes the scenario skip.
- `known`: a known --delta bug the scenario shows, with where it is tracked; it is reported, not failed, until it
  passes (then it fails until `known` is removed).
- `afmPlugins`: AFM Yarn plugins the project loads (`["root-protocol.js"]`), copied from an AFM checkout's
  `.yarn/plugins/platform/` (`--afm-root`, `DELTA_AFM_ROOT`); skipped without one. Never paste AFM code into a
  scenario (this repository is public); scenarios mined from AFM pairs (package names, commits) go in AFM's
  `platform/build/ci/yarn-delta-scenarios/scenarios/` (`--extra-scenarios`).
- `deltaArgs`: more arguments for the `install --delta` run (`["HEAD~1"]`, say).
- `focus`: null for a whole-repo install, else the product name for a focused (`afm install <product>`) install.
- `needs`: what beyond berry's plain harness the scenario requires, from: `afm-focus` (AFM's focus-recursive and
  product layout), `afm-root-protocol` (`root:` ranges), `afm-global-lockfile`, `afm-ap-yarn-state`, `macos`,
  `other-platform-package`, `git-state`, `hand-edited-lockfile`, `state-edit`, `build-scripts`, `many-instances`
  (needs more than ~10 packages or ~5 workspaces to reach), `replay-run` (the replay path must really run).
- `expect.route`: `fast` (planner's own plan), `replay` (planner stopped, the replay path stands in), `full` (normal
  install). `expect.rules`: rule ids that must be in `NM_DELTA_RULES_OUT` (only the ones the scenario is for).
  The byte check (tree equals a normal install of B) always applies.
- `feasible`: false when no small fixture can reach the branch (say why in `why`); still give the closest scenario.
- `kills`: the source mutations (names in the mutation log) this scenario catches; keep it when reshaping.
- `unreached`: the fixture does not reach its target (why, what was tried). Its `expect` then pins the outcome it
  does give (the target's expect moves to `wanted`), so it still checks that outcome and the tree.
- `confidence`: high = traced the code path step by step; medium = plausible from the code; low = guess.
- One target may need several scenarios (e.g. the branch and its near miss that must stay fast); add a near-miss
  scenario (`expect.route` fast, same id with `-near`) when a small edit to the fixture should NOT stop.
