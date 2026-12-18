# `install --delta` rules: why each one exists

Every hand-written rule in [rules.ts](./rules.ts) (`RULES`) and every stop (`STOPS`), with the reason it was added
and an A -> B pair of AFM master commits that shows it. Add an entry here with every new rule or stop.

## How to read an entry

- **Added for:** what the rule protects.
  - *byte diff*: without it the fast path writes a `node_modules` that differs from a normal install.
  - *avoiding the exact path*: without it the planner stops and the exact path (Yarn's own resolution and hoist
    at B) or a full install runs instead. Slower, never wrong.
- **Without it:** what `--delta` did on the verified pair with the rule turned off.
- **Verified pair:** a pair where turning the rule off breaks the result, checked on the current code (see
  *How the pairs were checked*). Where no such pair was found, the entry says how many pairs were tried, and
  "Added for" and "Without it (expected)" come from the rule's commit instead.
- **Earlier failure:** for a rule without a verified pair, the failing pair its commit named, if any.
- Pairs: A and B are AFM master commits, written `A -> B` (A is what the bake was made at, B what is checked
  out). The case name in brackets only finds the run in the harness results: `MMDD-HH+<offset>` takes A as the
  last first-parent master commit at that UTC time and B a number of hours (`+6h`) or first-parent commits
  (`+c189`) later; `-c<n>` is the number of commits between them; `-rev` runs backwards (B older than A). Other
  names (`1002-0230-rw-6cc422`, `0925-0340-rs-10bac6`, `g1116-12+6h-admi`) are devbox sweep cases; the entry
  gives their commits in full.
- **Sub-cases:** when the planner stops, the `NM_DELTA_JSON` report gives the stop's id as `stop` and a code for
  where or why it stopped as `stopSubcase` (see *Sub-case codes*).
- Commits: `e887863f` squashed 86 earlier commits; hashes before it are from the unsquashed history
  (`afm/install-delta` and the `s2/*` branches).

## How the pairs were checked

On 2026-12-10, with the planner at 0579a2ed (before berry #35 and #36) plus a test-only switch (`NM_DELTA_RULES_OFF=<id>`, branch
`afm/delta-rules-ablation`, never shipped) that skips one rule's decision. Each pair ran twice through the local
layout check (bake A and B, dry-run `install --delta A` in B, compare the planned folders with B's): once as is
and once with the rule off. The first run had to match a normal install; a rule counts as needed when the second
run differs (*byte diff*), stops (*avoiding the exact path*), or plans fewer builds or relinks than the first
(also *byte diff*: a build output or a `.bin` link the layout compare does not see).

- 94 of the 95 rules then had a switch; 42 of those still here have a verified pair (`tooling-inert`, also
  verified, went with #36's `deltaVersion` check). 33 fired on up to six checked pairs and changed nothing there:
  kept, but not shown needed. The other 18 did not fire on a pair that ran clean.
- The 4 rules from #35 (`peer-use-priority-at-b`, the writer and exact path rules) and the 4 workspace `.bin`
  rules from #43 are not checked yet on AFM pairs (`ws-own-bin-shadow-left` only on the bin scenario harness).
- `ws-anonymous` has no switch: there is no generic path for a workspace without a name.
- Commits before AFM 592973 run with that commit's `.yarnrc.yml` change (native focus-recursive), as the
  harness does for every older pair.
- The check ran on macOS: darwin-only packages make a few pairs differ or stop before any rule is turned off;
  those were left out. Stops were not checked this way.

## Rules

### Inputs: Yarn's own files

#### `pkgext-change-followed`
- Why: a `.yarnrc.yml` `packageExtensions` edit changes the dependencies of the packages its selectors pick, while
  their lockfile entries stay the same. Those entries are treated as changed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (the picked packages keep their old dependencies).
- Verified pair: none. Turned off on 2 pairs where it fires, the tree and plan came out the same each time
  (`ef8635c4a599 -> 4ed1f0eb88ae` (1125-00+1h, whole repo); `ef8635c4a599 -> 26f41f430bf3` (1125-00+3h, whole
  repo)).
- Added in: a614f8021 (W11).

#### `pkgext-applied` (yarn-input)
- Why: Yarn applies `packageExtensions` to every package it resolves. A new or changed lockfile entry has to get
  the same extra dependencies, peers and peer meta before it is placed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Added in: 2b63129ad (W20).

### Inputs: packages

#### `local-file-rehash`
- Why: a `file:` package whose files changed resolves to a new hash at B. Yarn writes it again from the new
  archive.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (old files stay).
- Verified pair: none. No checked pair fires it.
- Added in: 10bb69e15 (W5b).

#### `portal-bins-relink`
- Why: a `portal:` whose `bin` entries changed gets its `.bin` links written again, as Yarn does.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (stale `.bin` links).
- Verified pair: none. No checked pair fires it.
- Added in: 10bb69e15 (W5b).

#### `node-version-changed`
- Why: Yarn's build hash includes the Node version, so another Node than the bake's rebuilds every built package
  and runs every workspace's install scripts again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (native builds for the old Node).
- Verified pair: none. No checked pair fires it.
- Added in: cf35d4e97 (W28b).

#### `platform-package-skipped` (yarn-input)
- Why: a package (or a dependency edge) whose `os`, `cpu` or `libc` excludes this machine is never installed by
  Yarn.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: new or changed package @atlaspack/apvm-linux-amd64@npm:0.0.10
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 87cf50135.

### Descriptors

#### `root-resolution-rewrite` (yarn-input)
- Why: a root `resolutions` entry rewrites a dependency's range before the lockfile lookup, in Yarn's
  `reduceDependency` order.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: semver@npm:^7.5.4 is not in the lockfile at HEAD
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: df581674a, 4574afe5f.

#### `singleton-workspace-range` (yarn-input)
- Why: AFM's focus-recursive singleton resolution turns a range for a singleton workspace into `workspace:^`.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/@atlassiansox/frontend-feature-encoding/node_modules/@atlaskit/atlassian-context` extra)
- Verified pair: `003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`).
- Added in: cb1bbff81.

#### `compat-patch-builtin` (yarn-input)
- Why: Yarn's plugin-compat wraps `typescript`, `resolve` and `fsevents` in a built-in `patch:` descriptor.
- Added for: byte diff
- Without it: wrong tree: 24 folders differ from a normal install (for example
  `jira/dev-tooling/packages/refactoring/node_modules/@typescript-eslint/eslint-plugin` extra)
- Verified pair: `4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`).
- Added in: 4574afe5f.

#### `root-protocol-range` (yarn-input)
- Why: AFM's `root:` protocol reads the range from the product manifest, then the root manifest.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: react-sweet-state@root:* is not in the lockfile at HEAD
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 4574afe5f.

#### `patch-bound-to-workspace`
- Why: a relative `patch:` range is keyed `::locator=<workspace that lists it>` in the lockfile.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-not-in-lockfile`).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `fedddcd214e1 ->
  3af0eabd33c0` (0816-1558+36h-c1120-conf, `afm install confluence --delta`)).
- Added in: f911a5888 (W13).

### Manifests and workspaces

#### `singleton-flip-reresolve`
- Why: when a workspace becomes or stops being a singleton, every use of its name resolves somewhere else.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (`de8ec3dfe624 -> d7c21f65442f` (0921-0615+8h-c275-plat, `afm install platform --delta`); `79d7671ba817 ->
  bd0373a80910` (0917-0856+72h-c1602-kits, `afm install kitsune --delta`)).
- Added in: cb1bbff81.

#### `root-resolutions-reresolve`
- Why: a changed root `resolutions` entry changes every use of that name, also where the lockfile diff does not
  show it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @parcel/source-map@npm:@atlaspack/source-map@3.3.9 no longer resolves
  but @parcel/transformer-sass@npm:2.0.0-canary.1718 still uses it
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: cb1bbff81, 76740b835 (W7).

#### `product-resolutions-reresolve`
- Why: a product manifest's `resolutions` entry decides what its `root:` users get.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. No checked pair fires it.
- Added in: f73b88a89.

#### `root-range-follow`
- Why: a workspace that uses a name through `root:` follows the root or product manifest's range. A change there
  changes the workspace's dependency without touching its manifest. This is the daily afm-i18n bump case.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @atlaskit/afm-i18n-platform-ai-mate-rovo-agent-components@npm:2.305.0
  no longer resolves but @atlaskit/rovo-agent-components$wsroot$@workspace:platform/packages/ai-mate/r
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: cb1bbff81.

#### `ws-scripts-edited`
- Why: an added, edited or removed install script (`preinstall`, `install`, `postinstall`) runs as a normal install
  would run it. Before this, any script edit fell back.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back.
- Verified pair: none. No checked pair fires it.
- Added in: f911a5888 (W13).

#### `ws-bin-changed`
- Why: a workspace's `bin` field changed, or a bin target file appeared or went in git. Its links and `.bin`
  entries are written again.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out the relink of
  `node_modules/@atlassian/adoption-scanner`, so its `.bin` links stay as at A
- Verified pair: `de8ec3dfe624 -> d7c21f65442f` (0921-0615+8h-c275-plat, `afm install platform --delta`).
- Added in: 2a543b12e (W6b).

#### `bin-clash-subtree-changed`
- Why: when two packages provide the same `.bin` name, Yarn links the one whose folder it creates last. Folders new
  below one provider change that order.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`de8ec3dfe624 -> d7c21f65442f` (0921-0615+8h-c275-plat, `afm install platform --delta`); `de8ec3dfe624 ->
  d7c21f65442f` (0921-0615+8h-c275-plat, `afm install platform --delta`)).
- Earlier failure (not checked on current code): `fa8e8d1cb5a0 -> f63eb705825c` (townsquare, 1104-12+12h-c465).
  Folders new below `node_modules/oas-resolver` made Yarn link root `.bin/resolve` to `resolve`; `--delta` kept
  tree A's `oas-resolver` link.
- Added in: 2613c457.

#### `dependencies-meta-built-changed`
- Why: a root `dependenciesMeta` `built` or `unplugged` flag changed. Packages that become built are built in every
  folder, as Yarn does. Before this, any such edit fell back.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back.
- Verified pair: none. Turned off on 3 pairs where it fires, the tree and plan came out the same each time
  (`88be44309bff -> d4dfffb41706` (1002-0848+120h-c2550-town, `afm install townsquare --delta`); `88be44309bff ->
  d4dfffb41706` (1002-0848+120h-c2550-town, `afm install townsquare --delta`)).
- Added in: 666c657c1, f911a5888 (W13).

#### `ws-removed`
- Why: a workspace removed, moved away or renamed takes its dependency uses with it.
- Added for: byte diff
- Without it: wrong tree: 2 folders differ from a normal install (for example
  `node_modules/@adminhub/aviator-instance-health-optimisation-page` extra)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: cb1bbff81.

#### `ws-added`
- Why: an added, moved-in or renamed workspace gets a container under its parent workspace and a use per
  dependency.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/@adminhub/aviator-instance-health-optimisation` missing)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: cb1bbff81.

#### `ws-moved-keeps-name`
- Why: a moved workspace that keeps its name makes every use of it resolve to the new folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches $wsroot$ as
  $wsroot$@workspace:adminhub/packages/pages/aviator/pages/instance-health-page, which neither tree A nor the
  lockfile changes describe
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: cb1bbff81.

#### `ws-added-peer-order` (yarn-input)
- Why: Yarn resolves a dependency's peer from the workspace's own dependency of that name, wherever the manifest
  lists it. The added-workspace loop decided each dependency's peers as it added it, so a peer listed later came
  out as not listed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Earlier failure (not checked on current code): `d40fb025fa5d -> 72ad89d3e4b6` (1119-12+c474).
  `confluence-frontend-server` moves to `confluence/next/packages`; its `connected-react-router` rose to the root
  past its peer `history` 4.7.2, where Yarn keeps it in `confluence`.
- Added in: c9d30289.

#### `ws-anonymous`
- Why: Yarn makes no link for a workspace without a `name`.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (an extra link).
- Verified pair: none. It has no rule-off switch: there is no generic path for a workspace without a name.
- Added in: ff9df39a8 (W25).

#### `peer-follows-rewrite`
- Why: a root `resolutions` edit that changes the lockfile key (`@types/react-dom` `~18.3.7` to a `patch:`) left
  the peer uses of the old descriptor at the old ident. At the root that ident outranked the real one, so every
  package peering on it skipped its first candidate.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @visx/react-spring: tie at platform between
  @visx/react-spring@npm:2.10.0 and @visx/react-spring@npm:1.7.0: the root's folder of @visx/react-spring,
  @visx/xychart-next, r
- Verified pair: `f34a85ff449e -> f691cae09685` (0919-1200+72h-c1820-plat, `afm install platform --delta`).
- Added in: a535d9edd.

#### `peer-self-held` (yarn-input)
- Why: the bake counts a package's own node as holding its name (`webpack` under the `webpack-5` alias). A peer
  re-decided at B looked only at folders.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): `e68daf4f22df -> d6700746113e` (0814-00+c428).
  `terser-webpack-plugin` 5 under studio's `webpack-5` saw webpack 4, lost its peer block and won studio's tie
  against 1.4.5.
- Added in: 1327b596.

#### `peer-unprovided-not-passed`
- Why: a declared peer that nobody provides to the user is not passed on. `peerSpecFor` treated every declared peer
  as passed on.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Earlier failure (not checked on current code): `5debfdb6f17b -> 631efc3b2702` (0922-00+6h). An unchanged
  `@storybook/core` 6.5 in adminhub got its `builder-webpack5` peer decided at adminhub, and `core-server` 6.5 plus
  about 65 folders were nested in adminhub.
- Added in: 5ae9a79c8.

#### `retarget-peer-use`
- Why: when a descriptor resolves somewhere else, the peer uses of it must take what their provider now resolves.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `de8ec3dfe624 ->
  d7c21f65442f` (0921-0615+8h-c275-plat, `afm install platform --delta`)).
- Added in: e876d109b.

#### `portal-place`
- Why: a `portal:` inside the project is placed like a workspace, its dependencies in its own folder.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back.
- Verified pair: none. No checked pair fires it.
- Added in: 10bb69e15 (W5b).

#### `portal-drop`
- Why: when a `portal:` inside the project goes or changes, its old dependency uses go.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 3 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Added in: 10bb69e15 (W5b).

#### `implicit-types-peers` (yarn-input)
- Why: Yarn adds an optional `@types/<peer>` peer for every peer a package declares. A new package needs them in
  the walk at B.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out 2 builds a normal install runs
  (`@sentry/cli`, `lmdb`)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 25f3bb0d4 (W18).

### Walk order and ties

#### `root-walk-at-b`
- Why: when two versions tie for the root, Yarn takes the one its first-round walk meets first. A change to the
  walk's inputs can change that order, so the walk is simulated at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: fetch-mock: tie at  between
  fetch-mock@patch:fetch-mock@npm%3A8.3.2#~/.yarn/patches/fetch-mock-npm-8.3.2-685b3a2081.patch::version=8.3.2&hash=e850b3
  and fetch-mock@npm:9.
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: baff0a4c5 (W17).

#### `root-tie-flip-reseed`
- Why: a root tie of a name nothing else touches can flip in the walk at B. The name has to be placed again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `ccb90fdb23b4 ->
  54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`)).
- Added in: baff0a4c5 (W17).

#### `tie-window-new-ident`
- Why: a version new at B has no place in tree A's walk record. It takes the window its first user's walk gives it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: undici-types: tie at townsquare between undici-types@npm:6.21.0 and
  undici-types@npm:8.9.0: rule tie-window-new-ident off
- Verified pair: `88be44309bff -> d4dfffb41706` (1002-0848+120h-c2550-town, `afm install townsquare --delta`).
- Added in: 87cf50135. A later fix for a dependency Yarn had hoisted above the workspace: 3c76a1fd3 (reverse pair
  `334ed6e8b677 -> fe88ca00fbf6`, 1116-00+6h-rev, `human-signals` took the adminhub tie).

#### `root-walk-prefix-kept`
- Why: with the bake's walk record not usable, every root tie kept tree A's order although workspace edges changed.
  Yarn's walk at B equals tree A's up to the first changed key, so only ties after it can flip.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Its earlier failing pair no longer fires it on current code.
- Earlier failure (not checked on current code): `e5b88ce593aa -> 3aac295dc891` (0804-00+c475-pkgonly, a
  package-only B). `human-signals` 2.1.0 kept the root where Yarn's walk at B puts 8.0.0 first.
- Added in: 0e5a4b0f8 (with `stop-walk-record-unusable`).

#### `nested-walk-at-b`
- Why: a tie below the root that tree A's recorded walk cannot order is ordered by a simulated walk at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @graphql-tools/schema: tie at jira/node_modules/@atlassian/mpac-utils
  between @graphql-tools/schema@npm:10.1.0 and @graphql-tools/schema@npm:7.1.5 without Yarn's walk ord
- Verified pair: `b0a21a78107a -> d00157433c1a` (1117-00+c129, whole repo).
- Added in: cb05eeade.

#### `nested-walk-changed-keeps`
- Why: a folder that holds another package at B makes its recorded walk unreliable, but only for keys the change
  can reach. The rest of the record still orders ties.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @atlassian/io-ts-helpers: tie at
  node_modules/@post-office/shared-contracts between @atlassian/io-ts-helpers@npm:0.4.0 and
  @atlassian/io-ts-helpers@npm:0.3.4: rule nested
- Verified pair: `e1bf4a2f59a4 -> fed1d92de9fa` (1008-00+6h, whole repo).
- Added in: 5c6ebf37f (W16), f831319e3 (W16b).

### Hoisting history (tree A's later rounds)

#### `recorded-refusal`
- Why: Yarn's last hoisting round refuses some moves (a dependency would resolve to another version). The final
  tree does not show them, so the bake records them and the placer refuses them again.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `node_modules/posthtml-insert-at/node_modules/dom-serializer/node_modules/domelementtype` missing)
- Verified pair: `003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`).
- Added in: 9bfcf1b5c. A later fix for retargets: b6b206853 (`@whatwg-node/fetch` 0.10.8 -> 0.10.13, 1007-00).

#### `rename-keeps-refusal`
- Why: a version bump that renames an ident everywhere (same dependencies and peers, new ident new to the tree)
  dropped the use's refusals with the old ident.
- Added for: byte diff
- Without it: wrong tree: 3 folders differ from a normal install (for example `platform/node_modules/acorn`
  missing)
- Verified pair: `4b84f648abd9 -> 0aec99f062a0` (`afm install post-office --delta`).
- Added in: ac8296f5.

#### `stale-shadow-refusal-dropped`
- Why: a recorded shadow refusal whose shadowing folder is gone at B no longer holds. The name is placed again.
- Added for: byte diff
- Without it: wrong tree: 3 folders differ from a normal install (for example
  `node_modules/@post-office/policy-client/node_modules/@atlassian/vindicated/node_modules/@oxc-resolver/binding-darwin-arm64`
  extra)
- Verified pair: `4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`).
- Added in: fb4f42359 (W10).

#### `round-one-move`
- Why: a refusal at a container that came from a later round's shadow does not hold in Yarn's first round. The use
  moves there, as in round one.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `post-office/integrated-teams/admin-hub/common/node_modules/uuid` missing)
- Verified pair: `853c31e9396f -> 54d180047b53` (0902-1334-wsx-54d180-town, `afm install townsquare --delta`).
- Added in: before the rule register (squashed into e887863f).

#### `round-one-shut`
- Why: `round-one-move` read tree A's final chain only. In round one the user still hangs below the packages it was
  later hoisted out of, so a root refusal holds when every first-round path inside the host is shadowed.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `node_modules/react-svg-core/node_modules/css-tree` missing)
- Verified pair: `62f0b5460b8a -> 51b55d41ca6c` (1102-12+12h, whole repo).
- Added in: 391b16469.

#### `round-one-route-to-root`
- Why: a new path inside a host can take a held-back dependency to the root in Yarn's first round. Its root refusal
  goes.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: ansi-escapes: jest-watcher@npm:30.5.1 at jira/node_modules/jest-watcher
  was refused <root> in tree A's last round, and the users of jest-watcher@npm:30.5.1 below jira cha
- Verified pair: `b5f4d8d8c4d0 -> ff950728f799` (1012-12+12h, whole repo).
- Added in: da5654e83 (hc-jest5).

#### `round-one-reseed`
- Why: when a folder comes or goes inside a host under the root, its packages' root-refused dependencies are placed
  again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 2 pairs where it fires, the tree and plan came out the same each time
  (`e1bf4a2f59a4 -> fed1d92de9fa` (1008-00+6h, whole repo); `e1bf4a2f59a4 -> a21139e56125` (1008-00+9h, whole
  repo)).
- Added in: da5654e83 (hc-jest5).

#### `peer-record-kept-on-move`
- Why: when a peer name's folders move, every use below a moved folder lost its peer-check record. It stands when
  every folder the check compares resolves the peer from the same folder at A and at B.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `5bf8dddcfe6d ->
  841755875bca` (0929-2156+36h-c1987-plat, `afm install platform --delta`)).
- Earlier failure (not checked on current code): `0207230614b6 -> 831c47dd3a1c` (0915-12+9h, CI build 28436999 step
  29; also +12h and 0930-00+3h). Root's `@typescript-eslint/parser` 8.67.0 -> 8.69.0 dropped it for
  `eslint-module-utils` under studio's `eslint-plugin-import`.
- Added in: 8b092a72e.

#### `peer-record-other-ident`
- Why: a compared folder that changes ident, but holds another ident than the peer's source at A and at B, is
  another node on both sides. The comparison comes out as at A.
- Added for: byte diff
- Without it: wrong tree: 8 folders differ from a normal install (for example
  `confluence/node_modules/ajv-keywords` extra)
- Verified pair: `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189, whole repo).
- Added in: f9f9f107.

#### `peer-record-kept-on-retarget`
- Why: a retargeted use (same descriptor, new version) lost its peer-check record even when its peer names and
  decisions did not change. The check never reads the target's version.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Earlier failure (not checked on current code): `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189).
  `@babel/plugin-transform-optional-chaining` 7.28.6 -> 7.29.7 nested under confluence's and volt's `jscodeshift`.
- Added in: f9f9f107.

#### `peer-decider-above-move`
- Why: a package with a peer on a moved name was decided again only when its own folder sat below the moved folder.
  One hoisted above it still has users below it that decide the peer through it.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 2 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Earlier failure (not checked on current code): `67b5099ebb69 -> 9ed3c929b3ed` (0929-00+3h, CI build 28437059 step
  62). `@atlassian/logging-opentracing` and `zipkin-transport-http` went to the root; Yarn keeps them under
  `@atlassian/koa-logging-opentracing`.
- Added in: ee127fe4c.

#### `workspace-walk-stale`
- Why: Yarn walks a workspace after the root's pass. When the root's folder of a name changes, the workspace's
  recorded walk can meet a subtree at another point.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): `34e2836e64b6 -> 288f86989fd1` (0928-00+1h, CI build 28437059 step
  51). Root `@formatjs/intl` 2.10.15 -> 3.1.8; `@formatjs/icu-skeleton-parser` landed under `@formatjs/intl`, Yarn
  puts it under `@formatjs/icu-messageformat-parser`.
- Added in: f3288a106.

#### `use-back-after-gap`
- Why: an unchanged package can leave its only folder for one round and come back. Its dependencies placed in that
  round dropped its uses and never got them back.
- Added for: byte diff
- Without it: wrong tree: 22 folders differ from a normal install (for example
  `node_modules/@atlassian/emcee/node_modules/@formatjs/ecma402-abstract` missing)
- Verified pair: `d80dc29026fd -> e4f2c6deadf2` (0818-1421+18h-c621-conf, `afm install confluence --delta`).
- Added in: 763ccd75.

#### `use-back-in-folder`
- Why: an unchanged user that left a folder in an earlier round (its parent was not placed yet) and is placed there
  again had its uses rebuilt from a template, without tree A's refusals.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `ccb90fdb23b4 ->
  54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`)).
- Earlier failure (not checked on current code): `cc197543816b -> 249b111b656c` (0908-00+9h, CI build 28436928 step
  54; also +12h). `optimism` under `@post-office/message-template-contracts` lost its root refusal for `@wry/trie`
  0.4.3.
- Added in: e91f01680.

#### `derived-shadow-refusal-root`
- Why: a subtree whose every folder is new at B has no tree A refusals. Yarn's first round refuses the root when
  every user path is shadowed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Earlier failure (not checked on current code): `0c7ce768d4f6 -> be3447b09fe8` (0821-00+c53).
  `@post-office/graphql-client` moves from a workspace to the registry; Yarn keeps `@wry/trie` 0.4.3 below
  `optimism` and puts 0.5.0 in the package's folder.
- Added in: 15a3cbc9; narrowed in 6157fdbb (a path through a folder at the root is open: `6a46b6bd7180 ->
  022cc327bde0`, 0902-12+c189, `schema-utils` and `ajv`).

#### `derived-shadow-refusal`
- Why: a package new below an existing folder whose container holds another ident gets refusals derived for every
  folder above.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: db46cd523 (W29).

#### `derived-shadow-refusal-open-container`
- Why: `derivedShadows` refused nothing when the container held no folder of the name before placement (its subtree
  moved there at B).
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `5bf8dddcfe6d ->
  841755875bca` (0929-2156+36h-c1987-plat, `afm install platform --delta`)).
- Earlier failure (not checked on current code): `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189). `latest-version`
  5.1.0 under `update-notifier`.
- Added in: f9f9f107.

#### `history-changed-unsure`
- Why: when the users of a folder with recorded refusals change at B, those refusals may no longer hold. They are
  marked unsure instead of trusted.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: da5654e83.

#### `unsure-refusals-agree`
- Why: unsure refusals are tried both ways. When every combination places the name alike, the answer stands.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-refusal-unsure`).
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: da5654e83.

#### `ghost-uses`
- Why: Yarn merges some nodes away during hoisting. The names those nodes had hoisted out still count as taken,
  though the final tree does not show them. The bake records them and they are placed with the name.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `dev-agents/node_modules/@storybook/addon-docs/node_modules/@storybook/react-dom-shim` missing)
- Verified pair: `c08b2d12e5de -> 97905e763423` (1014-12+6h, whole repo).
- Added in: 079820982 (hc-history).

#### `history-region-kept`
- Why: below a history region (where Yarn's hoisting history decides the layout), tree A's folders stay as they are
  while nothing there changes.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-history-region`).
- Verified pair: none. On the 5 pairs checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Added in: 079820982 (hc-history).

### Priorities and peers

#### `peer-use-priority-at-b`
- Why: a peer use kept tree A's hoist priority when it moved to another ident, so its target could outrank the
  root's ident. It takes its target's priority at B, as regular uses do.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree.
- Verified pair: none. Added after the check (#35).
- Earlier failure (not checked on current code): `4ba05567b841 -> 10bac6f68654` (`afm install townsquare --delta`;
  B is AFM #483047, a Loom Record SDK upgrade; case 0925-0340-rs-10bac6). `@types/node` 26.6.2 got 24.12.4's
  workspace priority 1 from a peer use; Yarn keeps 24.12.4 at the root.
- Added in: 8572dc2a5.

#### `virtual-prio-set`
- Why: a package with peers has a virtual instance per peer set, and its hoist priority depends on whether a
  workspace shares that instance.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (ties broken with the wrong priority).
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: a185425d3 (W23-27).

#### `virtual-prio-unknown`
- Why: when a virtual instance's priority is not known, the placer must win whatever it is, or stop.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: e8f3e6197 (W24b-26b).

#### `peer-provider-pass-changed`
- Why: Yarn tries the k-th candidate of every name in pass k, and a package with peers rises only once its peer
  has. A placed name that changes its pass above a package peering on it stops the planner.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): `ed85f8441151 -> 48e66347018d` (0923-00+3h, CI build 28437059
  steps 2-5, also +6h, +9h, +12h). Removing a workspace (adfa8d19d4c1) made `@yarnpkg/cli` 3.8.0 rise one pass
  later; `--delta` kept the plugins that peer on it at the root.
- Added in: 877502578 (with `stop-peer-provider-pass`).

#### `peer-pass-wait`
- Why: a candidate whose peer reaches the container only in a later hoisting pass is skipped, as hoist.ts does.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Added in: a185425d3 (W23-27).
- None recorded on a matching tree: it fired on `5debfdb6f17b -> 631efc3b2702` (0922-00+6h), which differed for the
  reason `peer-follows-rewrite` fixed.

#### `peer-check-tree-a`
- Why: hoist.ts lets a package rise past the folder that decides its peer only where the peer resolves the same.
  The bake records where that check passed, so a use can rise as in tree A.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @babel/core: 12 peer uses whose ident is not known
- Verified pair: `c08b2d12e5de -> 97905e763423` (1014-12+6h, whole repo).
- Added in: 9bfcf1b5c.

#### `peer-provider-hoisted`
- Why: a passed-on peer hoisted out of its provider is decided where it now sits.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `adminhub/node_modules/@storybook/core-client` missing)
- Verified pair: `c08b2d12e5de -> 97905e763423` (1014-12+6h, whole repo).
- Added in: 079820982 (hc-history).

#### `peer-user-node-rises`
- Why: when the user lists the peer itself and its own node of it sits higher, the target may rise that far.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 1 pair where it fires, the tree and plan came out the same each time
  (`78cd4ec5a986 -> 27ef6bd6225d` (1105-1856+12h-c848-plat, `afm install platform --delta`)).
- Added in: 079820982 (a23d95922).

#### `peer-from-old-version`
- Why: a changed package keeps the peer uses its old version had in a folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @atlassian/mpac-installation@npm:0.81.47
- Verified pair: `b0a21a78107a -> d00157433c1a` (1117-00+c129, whole repo).
- Added in: 25f3bb0d4 (W18).

#### `peer-new-folder-from-tree-a`
- Why: an unchanged user in a folder new at B takes the peer that tree A or the resolving uses agree on.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: e876d109b.

#### `peer-follows-provider`
- Why: a workspace that drops or changes its own dependency on a name gives each of its dependencies peering on
  that name another peer. Those packages are unchanged, so their peer decisions stayed as in tree A.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Earlier failure (not checked on current code): `53db16781907 -> 0a3c049adfd7` (0723-00+c2; also `ee4aed0c054b ->
  6eb8432f295e`, 0804-12+c309). confluence's `terser-webpack-plugin` kept a peer use of `@swc/core` 1.15.32, which
  then tied 1.11.22 at the root; 62 folders differed.
- Added in: 38d85227 (registered in 39bda768).

#### `peer-uses-rebuilt`
- Why: the second half of the same fix. An unchanged user whose peer provider changed gets its peer uses rebuilt in
  every folder holding it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @tanstack/react-virtual@npm:3.0.0-beta.60 in
  node_modules/@tanstack/react-virtual: its peer uses of @types/react did not settle (none, want
  @types/react@npm:18.3.27)
- Verified pair: `003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`).
- Added in: 38d85227.

#### `peer-use-follows-merge`
- Why: the third half of the same fix. When a folder of an unchanged user goes and its instances merge into another
  of its folders, the peer use moves there.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): `53db16781907 -> 0a3c049adfd7` (0723-00+c2), as
  `peer-follows-provider`.
- Added in: 38d85227.

#### `peer-alternatives-agree`
- Why: a peer use whose ident is not known (two instances may land in its new folder) is placed once per
  combination. When every combination places the name alike, the answer stands.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: graphql: peer uses whose ident is not known (rule
  peer-alternatives-agree off)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 135703368 (W8).

### Aliases, self references, locators

#### `alias-self-sync`
- Why: Yarn writes a copy of the package inside an npm alias folder (`<alias>/node_modules/<name>`) when the folder
  merged other references than its self node holds. Self references are kept in line with what the folder holds.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Added in: b22448911 (W14).

#### `alias-self-kept`
- Why: the instance count is wrong where the self node is the folder of the package's own name beside the alias
  folder, merging the same instances. Tree A's choice stands while those instances are tree A's.
- Added for: byte diff
- Without it: wrong tree: 2 folders differ from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: `4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`).
- Added in: b0d016f8; narrowed in cc99fbb7 (`a22d10f36a0e -> 60f2b5f5fd9c`, 0602-00+c144, stopped where the count
  was right).

#### `alias-self-beside-moved`
- Why: when the instances merged into the folder beside an alias folder are not tree A's, the alias name is placed
  again so its self copy is decided again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `ccb90fdb23b4 ->
  54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`)).
- Earlier failure (not checked on current code): `2957aeb99d3d -> d53bb49491da` (townsquare, 0918-00+3h-c182). An
  added workspace gives `react-intl-next` a third peer context; Yarn drops
  `react-intl-next/node_modules/react-intl`, `--delta` kept it.
- Added in: 323ce14d.

#### `alias-self-beside`
- Why: with the package's own folder of the same ident beside the alias folder, Yarn writes the self copy exactly
  when the two folders' instance sets differ. Used only when every alias user also uses the package by its own name
  with the same peers.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: `79d7671ba817 -> bd0373a80910` (0917-0856+72h-c1602-kits, `afm install kitsune --delta`).
- Added in: f83292a9.

#### `alias-self-copy-locator`
- Why: an alias folder's self copy is the same locator as the alias folder for the same-locator rule.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. No checked pair fires it.
- Added in: b22448911 (W14).

#### `workspace-path-alias` (yarn-input)
- Why: Yarn resolves `workspace:<path>` by folder, whatever the dependency is called. `lookupB` looked it up by
  name, so a workspace alias was "not in the lockfile at HEAD".
- Added for: avoiding the exact path
- Without it: falls back to the exact path:
  @jira/platform__react-resource-router-legacy@workspace:jira/src/packages/platform/react-resource-router is not in
  the lockfile at HEAD
- Verified pair: `e9d45e888543 -> ff92a1cc9d95` (whole repo).
- Added in: f6410093.

#### `ws-own-link-kept`
- Why: a workspace's own link stays at the workspace and makes no folder.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (an extra folder).
- Verified pair: none. No checked pair fires it.
- Added in: ff9df39a8 (W25).

#### `new-folder-locator-by-ident`
- Why: a folder new at B has no recorded locator. For the same-locator rule it is matched by ident (its package has
  no peers).
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-same-locator`).
- Verified pair: none. No checked pair fires it.
- Added in: e8f3e6197 (W24b-26b).

### Builds

#### `build-rename-rebuild`
- Why: a built package whose virtual instance may get another name gets another build hash, so it builds again.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out 2 builds a normal install runs
  (`@sentry/cli`, `lmdb`)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: d73cdfdff (W28).

#### `build-tree-rebuild` (yarn-input)
- Why: Yarn's build hash covers a package's dependency tree. When that tree changes, the package builds again in
  every folder.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out 1 build a normal install runs (`lmdb`)
- Verified pair: `88be44309bff -> d4dfffb41706` (1002-0848+120h-c2550-town, `afm install townsquare --delta`).
- Added in: d73cdfdff (W28).

### Focused installs (`afm install <product> --delta`)

#### `focus-class-changed`
- Why: a workspace that stays but changes focus class at B (cleared, runtime or full: a closure change, or the
  product's patterns or children changed) has a different focused manifest. Its focused view at A and at B is
  compared as a manifest change.
- Added for: byte diff
- Without it: wrong tree: 40 folders differ from a normal install (for example
  `adminhub/node_modules/cjs-module-lexer` missing)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 8f7e8860d.

#### `focus-ws-installed-unrecorded`
- Why: the rules plan a dependency change only for a workspace tree A holds a folder of. A cleared workspace tree A
  holds nothing of (no folder, no link) that gets installed at B is, to tree A, a workspace added at B, and is
  planned as one.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: focus: platform/packages/avp/chart-settings becomes runtime at B, and
  tree A has no record of it
- Verified pair: `4cd7b21d282f -> 5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`).
- Added in: 7d075ff52.

#### `focus-ws-self-reference-gained`
- Why: a cleared workspace that becomes runtime or full at B loses focus-recursive's `selfReferences: false`, its
  only `installConfig` change. Yarn then links it to itself and gives its own bins to its `node_modules/.bin`.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (no self link, no own bins).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: 7d075ff52.

#### `focus-ws-added-cleared`
- Why: a workspace added at B that focus-recursive clears gets no link of its own name (`selfReferences: false`),
  as `populateNodeModulesTree` skips it.
- Added for: byte diff
- Without it: wrong tree: 131 folders differ from a normal install (for example
  `node_modules/@af/volt-example-client` extra)
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 8f7e8860d.

#### `focus-ws-cleared-no-own-bins`
- Why: an added workspace that is cleared at B has no link of its own, so its own bins get no `.bin` entries.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (extra `.bin` links).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (`003d4451c7e4 -> 4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`); `79d7671ba817 ->
  bd0373a80910` (0917-0856+72h-c1602-kits, `afm install kitsune --delta`)).
- Added in: 8f7e8860d.

#### `focus-singleton-reresolve`
- Why: focus-recursive's singleton resolutions depend on the focused product. Every singleton's resolution at B is
  worked out again and compared with A's; a changed one is resolved again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `003d4451c7e4 ->
  4f0112f5406c` (0929-0226+72h-c3364-volt, `afm install volt --delta`)).
- Added in: 8f7e8860d.

#### `singleton-product-range` (yarn-input)
- Why: in a focused install focus-recursive gives a singleton the range the bake recorded (the product's own
  workspaces `workspace:^`, others the product's range), not `workspace:^` as in a global install.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`fedddcd214e1 -> 3af0eabd33c0` (0816-1558+36h-c1120-conf, `afm install confluence --delta`); `e2b2529812de ->
  464cd1d794f8` (1127-1439+24h-c898-litm, `afm install litmus --delta`)).
- Added in: 8f7e8860d.

#### `singleton-product-range-over-workspace` (yarn-input)
- Why: the same as `singleton-product-range` for a dependency already on a `workspace:` range: CorePlugin matches a
  name-only pattern on any range, so the product's range wins there too.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. No checked pair fires it.
- Added in: 7d075ff52.

#### `focus-root-follow-written`
- Why: AFM's `root:` plugin reads a product's `package.json` as written, whatever the product's class (a cleared
  product's dependencies are empty in the focused view). A `root:` user follows that file's change.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @atlaskit/afm-i18n-platform-ai-mate-rovo-agent-components@npm:2.305.0
  no longer resolves but @atlaskit/rovo-agent-components$wsroot$@workspace:platform/packages/ai-mate/r
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 8f7e8860d.

#### `focus-new-to-tree`
- Why: a focused tree A holds only what the focused install used. A dependency whose lockfile entry is unchanged
  can still be new to it (only cleared workspaces used it at A); it joins as a new package.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches @opentelemetry/semantic-conventions as
  @opentelemetry/semantic-conventions@npm:1.43.0, which neither tree A nor the lockfile changes describe
- Verified pair: `ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`).
- Added in: 7d075ff52.

#### `focus-new-alias`
- Why: a package new to a focused tree through an alias whose lockfile entry did not change (charlie-table's
  `@tanstack/react-table-v9: root:*`) had its alias folder placed but no host for its dependency templates, so none
  of its dependencies were placed. Its alias keys count as new to the tree.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: `79d7671ba817 -> bd0373a80910` (0917-0856+72h-c1602-kits, `afm install kitsune --delta`).
- Added in: e492fe252.

#### `focus-peer-use-back`
- Why: a peer decision that read whether a user in a folder has a peer use of a name is made again when that
  changes during the plan, and the deciding name is placed again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 1 pair where it fires, the tree and plan came out the same each time
  (`811c52d707ae -> 4a72207a2517` (1028-0137+48h-c2878-litm, `afm install litmus --delta`)).
- Added in: 7d075ff52.

#### `copy-from-alias-folder`
- Why: a package placed in a new folder is copied from a tree A folder that holds it under one of its lockfile
  alias names, instead of being unpacked from its archive again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree or slower (the package unpacked again).
- Verified pair: none. No checked pair fires it.
- Added in: 7d075ff52.

### Writer

#### `relinked-folder-not-followed`
- Why: a folder that held a package at A is a workspace, `link:` or `portal:` at B. The writer plans no `.bin`
  and cleans no `node_modules` below it, which after the writes would be the linked folder's.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (the linked folder's `.bin` and `node_modules` changed).
- Verified pair: none. Added after the check (#35); found by reading the code, no history pair reaches it yet.
- Added in: 58b163612.

#### `old-link-bin-not-read`
- Why: a folder that was a link at A holds a package at B. The `.bin` below it is not read as tree A's, since
  before the writes it is the linked folder's.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (`.bin` links planned from the wrong folder).
- Verified pair: none. Added after the check (#35); found by reading the code, no history pair reaches it yet.
- Added in: 58b163612.

#### `ws-bins-at-a`
- Why: a `.bin` link into a workspace's folder counts as Yarn's when tree A's manifest of the workspace lists it.
  The folder links to the workspace, whose `package.json` on disk is already B's, so the bake's record of the
  workspace's bins is read instead. Before, a bin the workspace dropped at B looked like a stray link and stayed.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (a stale `.bin` link kept where Yarn removes it).
- Verified pair: none. Added after the check (#43).
- Earlier failure (not checked on current code): `26658293f8b1 -> cc1892c576d8` (AFM #596268,
  `afm install platform --delta`, also help-center and adminhub). `facts-map-dry-run` dropped its
  `get-resolved-facts` bin: the delta kept `node_modules/.bin/get-resolved-facts` and removed the workspace's own
  `platform/packages/monorepo-tooling/facts-map-dry-run/node_modules/.bin/get-resolved-facts`; Yarn does the
  opposite.
- Added in: #43.

#### `ws-folder-not-rewritten`
- Why: a workspace's folder relisted at B for its bins keeps its locator, so Yarn does not write it again and
  its prior state removes a link whose name nothing provides at B. The writer no longer counts such a folder as
  rewritten, which left that link behind.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (a stale `.bin` link kept where Yarn removes it).
- Verified pair: none. Added after the check (#43).
- Earlier failure (not checked on current code): `26658293f8b1 -> cc1892c576d8` (AFM #596268,
  `afm install platform --delta`, also help-center and adminhub). `facts-map-dry-run` dropped its
  `get-resolved-facts` bin: the delta kept `node_modules/.bin/get-resolved-facts` and removed the workspace's own
  `platform/packages/monorepo-tooling/facts-map-dry-run/node_modules/.bin/get-resolved-facts`; Yarn does the
  opposite.
- Added in: #43.

#### `ws-own-bin-left`
- Why: Yarn keys a workspace's own bins by its folder with a trailing slash, which `syncPreinstallStateWithDisk`
  never reads back, so they are not in its prior state and a bin the workspace's manifest drops at B stays on
  disk. A non-root workspace's own link is left in place and untracked (unless a package in its `node_modules`
  shared the name at A); the root workspace's key reads back, so its bins are handled as before.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (the workspace's own `.bin` link removed where Yarn keeps it).
- Verified pair: none. Added after the check (#43).
- Earlier failure (not checked on current code): `26658293f8b1 -> cc1892c576d8` (AFM #596268,
  `afm install platform --delta`, also help-center and adminhub). `facts-map-dry-run` dropped its
  `get-resolved-facts` bin: the delta kept `node_modules/.bin/get-resolved-facts` and removed the workspace's own
  `platform/packages/monorepo-tooling/facts-map-dry-run/node_modules/.bin/get-resolved-facts`; Yarn does the
  opposite.
- Added in: #43.

#### `ws-own-bin-shadow-left`
- Why: a workspace's own bin shared its name with a bin of the one package in its `node_modules` that had it, and
  the own link won at A (`createBinSymlinkMap` merges the own bins last). When the workspace drops the name, Yarn's
  prior state for the location holds the package's link, not the own one (that is keyed with the trailing slash
  `syncPreinstallStateWithDisk` never reads back). If B writes the package's folder again, `invalidateBinSymlinks`
  forgets the record and a name nothing provides at B is left as it is; if the folder is not written again, the
  record stays and `persistBinSymlinks` skips the name where B links the same target. Either way the stale own link
  stays. Where B links another target, or the package goes, the planner does as before (relink, remove). With two or
  more such packages, tree A's record is Yarn's pick among them at A, which the bake does not keep: the planner stops
  (`stop-apply`). Where the record stays and the `.bin` has no other link left, it stops too
  (`stop-apply` `bin-workspace-drops-own-kept`).
- Added for: byte diff
- Without it: wrong tree. The delta relinked the name to the package (unchanged package) or removed the link
  (package written again without the name); Yarn keeps the own link.
- Verified pair: none on AFM history. Bin scenario harness (small AFM-shaped project, whole repo and focused
  `@product/platform`), against #43 at `2e2f8fff6`: s10b (`nested-user` drops own bin `node-which`, its nested
  `which` 2.0.2 unchanged: the delta relinked `.bin/node-which` to `which`) and s10i (the same, and `which` moves to
  2.0.1, which has no `node-which`: the delta removed the link) differ without the rule and match Yarn with it.
- Added in: #43.

### Exact path

#### `exact-relinked-folder-kept`
- Why: a folder that held a package with its own `node_modules` at A is a link at B. The writer removes tree A's
  folder whole, so the outdated-folder walk, which runs after the writes, does not follow the new link into the
  linked folder.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (the linked workspace's own `node_modules` removed).
- Verified pair: none. Added after the check (#35).
- Earlier failure (not checked on current code): `40ac68d74cc3 -> c9c9af8eef62` (`afm install confluence --delta`;
  AFM master 2026-08-27 12:00 to 24:00 UTC, 318 commits; case 0827-12+12h-c318).
  `node_modules/@post-office/shared-contracts` is an npm package at A and a workspace at B; the exact path's
  clean-up removed the workspace's own `node_modules` (its `uuid` and `.bin/uuid`).
- Added in: 55f86f489.

## Stops

A stop ends the planner where it cannot tell what Yarn would write. The exact path (Yarn's own resolution and hoist
at B) stands in where it can, otherwise the caller runs a full install. Slower, never wrong: without a stop the
fast path would guess, and a wrong guess is a byte diff (or, for the first few, no plan at all).

- **Why:** what the planner cannot tell.
- **Without it:** what the fast path would do instead.
- **Failing pair:** a pair that went wrong before the stop existed, where one was recorded. Most stops were
  added with the code they guard, for an input the delta does not model, so no failure was ever recorded.
- **Hit on:** a saved run where it stopped, and the exact path or full install came out identical.
- **Added in:** the commit that added it (hashes before `e887863f` are on the unsquashed history, still on the
  fork by hash). Stops were not checked by turning them off.

### Inputs and environment

#### `stop-lockfile-shape`
- Why: the planner reads yarn.lock in the full format (`planner/lockfileView.ts`). A lockfile written with
  `enableInstanceGraph` or `compactLockfile` is read as Yarn writes it with both off: the resolutions
  `deriveResolution` gives back are put in and the instance-graph fields left out. It stops where that view cannot
  be built: an entry with no resolution that `compactLockfile` does not derive, an entry whose keys Yarn's
  `parseDescriptor` refuses (a hand-edited file; the exact path or a normal install reads it as Yarn does), or, with
  `compactLockfile: workspaceEdges`, a workspace whose manifest at that side's commit cannot be read or parsed, or
  a lockfile that leaves workspace edges out at A only. The views leave the edges out as the file does; an entry
  parsed out of one gets its workspace's manifest `workspace:` dependencies back (`lendWorkspaceEdges`: B's manifest
  from the checkout, A's the same unless the manifest walk found it changed), so only the workspaces a plan reads have
  their manifests read. In the run where the file starts leaving them out, A's view is cut to B's shape
  (`stripWorkspaceEdges`).
- Without it: byte diff: the planner skips the entries it cannot read. Without the view, every compact entry was
  dropped and a C4 -> C4 change ran "nothing to apply" on the fast path (`cada9707aa08 -> 3ebd2d811627`: 92
  changed entries seen as none).
- Failing pair: none recorded. Before jhuang7/delta-wsedges-rebuild it stopped on every workspaceEdges lockfile
  (AFM wave-2 test build 30157176: exact path, 25.8 s).
- Added in: jhuang7/delta-c4-derive-resolution; workspaceEdges in jhuang7/delta-wsedges-rebuild, read lazily in
  jhuang7/delta-wsedges-lazy

#### `stop-delta-version`
- Why: `deltaVersion` in B's `.yarnrc.yml` differs from the bake's. A Yarn, plugin or settings change that changes
  what an install writes bumps it, and only the bump says so.
- Without it: the fast path would write B with tree A's Yarn behaviour: a byte diff wherever the new Yarn writes
  something else. Runs a normal install, never the exact path.
- Failing pair: none recorded.
- Added in: 3de6e7351 (#36, replaces the bundle, plugin and settings compare)

#### `stop-core-yarn-change`
- Why: a `.yarnrc.yml` change the delta cannot follow: the file does not parse, or a `packageExtensions` change it
  cannot apply.
- Without it: byte diff: packages keep the dependencies tree A's settings gave them.
- Failing pair: none recorded.
- Hit on: none since #36 (earlier hits were bundle or plugin changes, now `stop-delta-version`'s)
- Added in: e76edd070

#### `stop-env-yarn`
- Why: a `.env.yarn` file changes Yarn's environment (and so settings) in ways the bake does not record.
- Without it: byte diff wherever those settings change resolution, layout or builds.
- Failing pair: none recorded.
- Added in: d17088e14

#### `stop-dir-clone`
- Why: on macOS with `nmDirClone`, Yarn clones each package folder from one extracted copy; the writer hardlinks
  files instead.
- Without it: a tree with the same bytes but other file identities than Yarn's (hardlinks where Yarn clones), so a
  later edit in one folder shows in every other.
- Failing pair: none recorded.
- Hit on: none (CI is Linux)
- Added in: 56202077a (the nmDirClone change)

#### `stop-clone-missing-rev`
- Why: a or B is not in the git clone and A could not be fetched, so nothing can be diffed.
- Without it: no plan at all: the delta cannot read what changed.
- Failing pair: none recorded.
- Added in: f911a5888 (W13)

#### `stop-state-file`
- Why: the state file is missing, of another format, without its bake commit, or not tree A's (its lockfile or
  header disagrees).
- Without it: the plan would start from a record of another tree: a byte diff wherever the two differ.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype), extended since


#### `stop-working-tree-dirty`
- Why: the working tree's `yarn.lock` or a manifest differs from HEAD's. The delta reads B from HEAD's commit, so a
  local edit would be left out; a normal install runs.
- Without it: the plan follows HEAD's files, not the ones on disk.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026, 1,462 installs; until this entry it was reported as `stop-other`.
- Added in: 6b9377de

#### `stop-ap-yarn-state`
- Why: the bake sorted workspaces the way AFM's `ap-yarn-state` plugin does, but `AFM_AP_YARN_STATE_DISABLE` is
  set, so Yarn's workspace order differs from the record.
- Without it: byte diff in root ties that follow the workspace order.
- Failing pair: none recorded.
- Added in: baff0a4c5 (W17)

#### `stop-exact-forced`
- Why: testing only: `NM_DELTA_EXACT_FORCE` sends every run to the exact path.
- Without it: n/a.
- Failing pair: none recorded.
- Hit on: n/a
- Added in: 4f20d0739 (X1)

### Packages and sources

#### `stop-unsupported-source`
- Why: a new or changed package comes from git, a tarball URL, `exec:` or another source the delta does not fetch.
- Without it: the delta has no files to write for it.
- Failing pair: none recorded.
- Added in: c48ea960c (names the source; the stop is from 2afad29ad, W5)

#### `stop-local-package`
- Why: a `file:` or `portal:` package Yarn would resolve differently at B: listed by a package that is not a
  workspace, its manifest's dependencies changed without a lockfile update, or it cannot be resolved again.
- Without it: byte diff: the package keeps tree A's files or dependencies.
- Failing pair: none recorded.
- Added in: 10bb69e15 (W5b)

#### `stop-link-outside`
- Why: a new `link:` or `portal:` package outside the workspaces, or one linking out of the project with
  dependencies.
- Without it: byte diff: the link's dependencies are not in the bake's records.
- Failing pair: none recorded.
- Added in: 10bb69e15 (W5b)

#### `stop-portal`
- Why: a portal with peer dependencies, a portal to a workspace's folder, or a portal without a record for the
  folder above it.
- Without it: byte diff: Yarn places a portal's peers and dependencies in ways the records do not hold.
- Failing pair: none recorded.
- Added in: 10bb69e15 (W5b)

#### `stop-other-platform-used`
- Why: a new package for another platform is used where it cannot be dropped (a dependency edge Yarn keeps).
- Without it: byte diff: the delta cannot tell whether Yarn writes the edge.
- Failing pair: none recorded.
- Added in: 87cf50135

#### `stop-pkgext-peers`
- Why: a `packageExtensions` change adds or changes peers, or the bake does not hold what the extension changes.
- Without it: byte diff: peer contexts and virtual instances change in ways the records do not show.
- Failing pair: none recorded.
- Hit on: `ef8635c4a599 -> 4ed1f0eb88ae` (1125-00+1h)
- Added in: a614f8021 (W11)

#### `stop-peers-changed-same-resolution`
- Why: a lockfile entry keeps its resolution while its peer dependencies change.
- Without it: byte diff: its virtual instances change while the delta sees no changed package.
- Failing pair: none recorded.
- Added in: 3fe2c5c56 (W5c)

#### `stop-gained-peer-provider`
- Why: a changed package gains a dependency that another of its dependencies peers on (or that dependency is not in
  B's lockfile). "Gains" is against the same resolution at A when A has it, else against every version of the
  name at A: another version's dependencies made `@atlassian/viz-platform-embed@1020.1.0` "gain" `react-intl`
  from its 755.0.0 when every entry changed (`2696b7053bea -> cada9707aa08`, master format to C4).
- Without it: byte diff: the peer dependency's virtual instance and folder change.
- Failing pair: `d9d624b2b91e -> bf1716dc2c74` (1125-12+12h-rev, `@post-office/shared-contracts` gains `graphql`)
- Added in: a614f8021 (W11)
- Sub-cases (`stopSubcase`): `gained-dependency-not-in-lockfile-b`, `gained-name-not-in-tree-a` (tree A holds no package of the name), `gained-name-unknown` (tree A's record of the name could not be read), `gained-same-version-at-a`, `gained-other-version-at-a` (compared against another version of the name).

### Descriptors and manifests

#### `stop-root-range`
- Why: a `root:` range does not resolve: no root resolution, or a `root:` dependency outside a workspace.
- Without it: no descriptor to look up: the delta cannot resolve the dependency.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype), 4574afe5f

#### `stop-patch-range`
- Why: a `patch:` range that is not over an npm package, or is relative to a package that is not a workspace.
- Without it: the delta cannot fetch or place the patched package.
- Failing pair: none recorded.
- Added in: 2afad29ad (W5), f911a5888 (W13)

#### `stop-resolution-range`
- Why: a root `resolutions` entry is not a range Yarn takes.
- Without it: the delta cannot rewrite the descriptor as Yarn would.
- Failing pair: none recorded.
- Added in: 2afad29ad (W5)

#### `stop-not-in-lockfile`
- Why: a descriptor the delta works out is not in B's lockfile.
- Without it: the delta and Yarn disagree on resolution; anything it writes from here is a guess.
- Failing pair: none recorded.
- Hit on: `b8b3e572c4c2 -> f1b7cda32764` (0921-00+9h, `@compiled/parcel-transformer` patch)
- Added in: 8be0437b3 (prototype)

#### `stop-descriptor-gone`
- Why: a descriptor no longer resolves at B, but an unchanged user still uses it.
- Without it: the delta and Yarn disagree on resolution: a byte diff if it guessed.
- Failing pair: none recorded.
- Hit on: `8c7ccee9f453 -> b646670c04e0` (1005-12+6h, `@atlassian/afm-i18n-adminhub-translations`)
- Added in: 8be0437b3 (prototype)
- Sub-cases (`stopSubcase`): `descriptor-in-lockfile-b` (B's lockfile still resolves the descriptor: the lockfile view misread it), `descriptor-not-in-lockfile-b`.

#### `stop-no-range`
- Why: a dependency has no range in its user's lockfile entry.
- Without it: no descriptor to resolve.
- Failing pair: none recorded.
- Added in: cb1bbff81

#### `stop-manifest-config`
- Why: a workspace's `installConfig`, `os`, `cpu`, `libc` or `dependenciesMeta` (beyond `built`) changed, or an
  added workspace has `installConfig`.
- Without it: byte diff: these change hoisting limits, which packages install, or builds.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype), extended since

#### `stop-ws-bin-target-moved`
- Why: a workspace's bin target file appears or goes in git (prebuilt output) while its manifest and lockfile entry
  stay. Yarn links a workspace bin only when its target exists; `ws-bin-changed` relinks only the workspaces whose
  manifest or lockfile entry changed (`wsAtB`), so this one is not modelled. Reads only the bin targets git saw move.
- Without it: wrong tree: the workspace's new bin links (or the removal of its old ones) are left out.
- Verified: turned off, scenario `sc-ws-bin-changed-2` differs (Yarn links `node_modules/.bin/tool` and
  `packages/tool/node_modules/.bin/tool`, `--delta` links nothing); with it the exact path matches.
- Scenarios: `sc-ws-bin-changed-2`.
- Added in: the byte-diff fixes after the #70/#81 revert.

### State records

#### `stop-singleton-record`
- Why: the state file has no record of focus-recursive's singleton resolutions.
- Without it: descriptors resolve without the singleton rules: a byte diff for every singleton.
- Failing pair: none recorded.
- Added in: cb1bbff81

#### `stop-ws-record`
- Why: a workspace or its parent has no state record, or a removed or added workspace has no manifest to compare.
- Without it: the plan has nothing to start from for that workspace.
- Failing pair: none recorded.
- Hit on: `6fb391f622ab -> 53cff8ca00e7` (1009-00+6h, `jira/dev-tooling/packages/bucketing`)
- Added in: 8be0437b3 (prototype), cb1bbff81


#### `stop-focus-class-unrecorded`
- Why: in a focused install, a workspace's focus class (cleared, installed, runtime) changes at B and tree A has no
  record of it, so the plan has no tree A folder or uses to start from.
- Without it: the plan has nothing to start from for that workspace.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`platform/packages/growth/home-growth-module` becomes cleared, and four other
  platform workspaces), 8,091 installs; until this entry it was reported as `stop-other`.
- Added in: 8f7e8860

#### `stop-focus-workspace-pattern`
- Why: a product's `workspaces` field uses a pattern the focused install does not model (a negation, or a segment
  other than a plain name or `*`: `**`, `pkg-*`, braces, `..`), so which folders are workspaces at B cannot be told.
- Without it: workspaces the pattern matches would be missed or added wrongly.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`avp` and `store`, `packages/**/*`), 72 installs; until this entry it was reported
  as `stop-other`.
- Added in: 8f7e8860

#### `stop-no-container-record`
- Why: a container (folder) the plan touches has no state record.
- Without it: the plan has nothing to start from for that folder.
- Failing pair: none recorded.
- Hit on: `5af46c36acbb -> 41bc907dd427` (1102-00+6h)
- Added in: 8be0437b3 (prototype)

#### `stop-bake-unsupported`
- Why: the plan touches a name the bake's self-check could not reproduce from the records.
- Without it: the records do not explain tree A for that name: a byte diff if it relied on them.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype)

### Walk order and ties

#### `stop-walk-record-unusable`
- Why: tree A's walk record is not usable (workspace discovery differs), and Yarn's walk at B may order a root tie
  otherwise.
- Without it: byte diff: the tie keeps tree A's order where Yarn's walk at B flips it.
- Failing pair: `e5b88ce593aa -> 3aac295dc891` (0804-00+c475-pkgonly): `human-signals` 2.1.0 kept the root where
  Yarn puts 8.0.0 first
- Added in: 0e5a4b0f8

#### `stop-walk`
- Why: yarn's walk at B cannot be simulated: the workspace order at B is beyond walk.ts, or the walk reaches
  something neither tree A nor the lockfile changes describe.
- Without it: byte diff in the ties the walk orders.
- Failing pair: none recorded.
- Added in: baff0a4c5 (W17)
- Sub-cases (`stopSubcase`, "reaches" only): `walk-name-not-in-tree-a` (tree A holds no package of the name), `walk-name-unknown` (tree A's record of the name could not be read), `walk-other-version-in-tree-a`.

#### `stop-peer-dependent-moves`
- Why: buildPreferenceMap counts a package whose peer resolves to `name@ident` as one of its users (a set of
  idents). A user whose ident stays and moves its dependency from or to a package with peers (w1's jqx 1.1.0, which
  peers on pvx, to 1.0.0) takes that package from, or gives it to, what its folder resolves the peer to. Nothing
  places the peer's name again for that, so tree A's root pick stands, though the counts can now pick another
  version.
- Without it: wrong tree (`sc-peer-dependent-edge-reseed-1`: pvx 1.0.0 and 2.0.0 tie 3:3 at A, 1.0.0 drops to 2 at
  B and Yarn's root takes 2.0.0; --delta kept 1.0.0 at the root).
- Verified: mutation the stop never throws: the scenario takes the fast path with that node_modules diff (10 paths);
  with the check in, it stops.
- Scenarios: `sc-peer-dependent-edge-reseed-1`.
- When: the peer's name is not placed again, the moved packages' peer decisions name the ident they take from or
  give to (`*`, any, when a decision is not known; none when the folder gives no peer), and with every such move
  counted against tree A's pick (`pref`) another version at the same hoist priority gets more users, or as many and
  is met first. It does not stop where the root workspace depends on the name itself (getHoistIdentMap gives it
  the root whatever the counts), and a package tree A already has as a peer dependent of that version adds none.
- Cost: in the edge-change pass of firstB, which already reads the uses of every name placed again: for a name with
  an edge change of a user whose ident stays, one more read of its uses (by user, those of targets with peers);
  then the root counts of each peer name met, and one read of that name's tree A uses only when a version comes
  close.
- Not covered: picks below the root.
- Added in: this commit.
- Sub-cases (`stopSubcase`): `peer-dependent-moves`.

#### `stop-walk-peer-entry`
- Why: tree A's walk record keeps, per key, only the peers some instance of it resolved. A package every instance of
  which had a peer unprovided has no entry for it, so when a changed package gives it that peer at B, walkFirst
  counts no peer dependent there, and a root tie between the peer's versions can go the other way.
- Without it: wrong tree (`sc-walk-peer-entry-at-b-1`, `-2`: the root keeps pvw 1.0.0, Yarn takes 2.0.0, and the
  nested copies swap).
- Verified: mutation the stop never throws: both scenarios take the fast path with that node_modules diff (15 paths
  each); with the check in, they stop.
  `sc-walk-peer-entry-at-b-1-near` and `sc-walk-peer-entry-at-b-3` (a workspace edit gives the peer, which this stop
  does not look at) stay fast.
- Scenarios: `sc-walk-peer-entry-at-b-1`, `-2` (stop), `sc-walk-peer-entry-at-b-1-near`, `-3` (fast).
- Cost: only when the walk at B runs; one look at the walk entries of each dependency with peers of each changed
  package (depTemplates, already built), no lookup.
- Added in: this commit.
- Sub-cases (`stopSubcase`): `walk-peer-entry-missing`.

#### `stop-nested-walk-changed`
- Why: the walk at B that ordered a tie below the root changes once placement settles.
- Without it: byte diff: the tie was ordered by a walk Yarn does not take.
- Failing pair: none recorded.
- Added in: cb05eeade (hc-newfolder)

#### `stop-tie-no-walk-order`
- Why: a tie at a container where neither tree A's record nor the walk at B gives Yarn's walk order.
- Without it: byte diff if the guess picks the other ident.
- Failing pair: none recorded.
- Hit on: `a8d86fe6554c -> 2212f766acbb` (0916-00+1h, `wsl-utils`)
- Added in: cc2846fe7


#### `stop-first-instance-order`
- Why: hoist.ts keeps the first instance of a package that lands in a workspace's folder and merges the later ones
  into it, dropping what is still nested in them. The pass above keeps a dependency nested in an instance whose
  parent workspace lists the dependency's peer with an ident the folders above hold otherwise. The first instance
  follows the inner workspaces' order (buildWorkspaceMap's discovery), which a new workspace or a new edge between
  workspaces can change, so the folder's dependencies change though no use does.
- Without it: byte diff: the dependency the new first instance keeps is missing from the workspace's folder (or the
  one the old first instance kept stays). sc-first-instance-order-1: Yarn writes po/node_modules/gtag, --delta
  does not.
- Check: the discovery at B notes the first index at which it opens a workspace whose edges to workspaces change,
  or an added one, or reaches the first place where the project order differs from tree A's (a workspace goes;
  index 0 when a workspaces pattern changes). Workspaces discovered before it
  keep their order and edges, so a package whose first user in a container is one of them keeps its first
  instance. For each container of a later-discovered workspace, a package landing in its folder from two or more of
  those users (or a removed one), with a dependency that shares one of its peers, stops when the users disagree on
  giving that peer an ident the folders above do not hold.
- Verified: mutation (the check off) gives a node_modules diff on sc-first-instance-order-1 and -2 (3 entries
  each); sc-first-instance-order-1-near (the order changes, no instance keeps one nested) stays on the fast path.
- Scenarios: sc-first-instance-order-1, sc-first-instance-order-2, sc-first-instance-order-removed-1.
- Cost: one set lookup per key the discovery at B opens (it runs anyway); nothing else unless a workspace edge
  changes. Then the direct dependencies of the workspaces discovered after the edit, in their containers; a
  package two or more of them use there gets a lockfile read for its peers, and tree A's folders are read only for
  one with a dependency sharing a peer. Tree A's walk is not rebuilt. Each late workspace's edges are filtered once;
  past 400 late workspaces the check stops (`first-instance-late-cap`) instead of reading them.
- Added in: the byte-diff fixes after reverting #70 and #81 (#81 rebuilt and walked tree A's discovery in full on
  every walk at B, 120-140 ms).

#### `stop-ws-walk-stale-tie`
- Why: a tie inside a workspace that tree A's recorded walk orders, where what the root's pass leaves inside the
  workspace changes at B, and the walk at B does not order it (or misses one of the two).
- Without it: byte diff if the guess picks the other ident.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`isarray` at platform, `@vitest/utils` at platform, `is-unicode-supported` at
  confluence), 1,548 installs; until this entry it was reported as `stop-other`.
- Added in: e887863f (prototype), reported under its own id since berry#77

#### `stop-prio-unknown`
- Why: a tie whose virtual instance's hoist priority is not known.
- Without it: byte diff if the guess picks the other ident.
- Failing pair: none recorded.
- Added in: a185425d3 (W23-27)

#### `stop-same-locator`
- Why: the same-locator rule needs a new folder's virtual instance, which the delta does not know.
- Without it: byte diff if it guessed whether two folders hold the same instance.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype)

### Peers

#### `stop-peer-provider-pass`
- Why: a name that packages peer on changes its hoisting pass above them (or tree A's passes cannot be told).
- Without it: byte diff: the packages that peer on it stay where tree A had them.
- Failing pair: `ed85f8441151 -> 48e66347018d` (0923-00+3h to +12h, CI build 28437059): AFM adfa8d19d4c1 removed a
  workspace using `@yarnpkg/cli` 3.8.0, and its plugins stayed at the root
- Added in: 877502578

#### `stop-alternatives-cap`
- Why: more than 16 combinations of peer uses whose ident is not known.
- Without it: the plan would have to try every combination; capped so it stays fast.
- Failing pair: none recorded.
- Hit on: `0d78211b9903 -> fa9b56a629fd` (1011-12+12h, `@babel/core`)
- Added in: 135703368 (W8)

#### `stop-placement-depends-on-peer`
- Why: the placement depends on which peer an unknown peer use takes.
- Without it: byte diff if the guess picks the other peer.
- Failing pair: none recorded.
- Added in: 135703368 (W8)

#### `stop-two-peer-idents`
- Why: a user takes two idents of a peer in one folder.
- Without it: the delta's model holds one peer ident per user and folder.
- Failing pair: none recorded.
- Added in: 135703368 (W8)

#### `stop-peer-unknown`
- Why: what a changed package's peer resolves to cannot be told (no use resolves to the folder).
- Without it: byte diff if the guess places the peer elsewhere.
- Failing pair: none recorded.
- Added in: 25f3bb0d4 (W18)

#### `stop-peer-uses-not-settled`
- Why: a changed package's peer uses do not match its final folders.
- Without it: byte diff: the peer uses and the folders written disagree.
- Failing pair: none recorded.
- Added in: 25f3bb0d4 (W18)

#### `stop-peer-unprovided-changed-package`
- Why: a changed package has no peer uses from tree A, so the peer it passes on to a dependency is read from the
  first folder up that does not pass it on. Yarn's instance takes the peer from its users instead: a workspace
  hoisted into its product's folder that does not list the peer gives none, whatever that folder holds.
- Without it: wrong tree. The dependency keeps the folder's peer and stays below it where Yarn merges it into the
  root's folder (`sc-peer-unprovided-changed-package-1`: an extra copy of `tu` in the product folder; on a whole-repo pair
  bumping typescript-eslint, an extra `@typescript-eslint/type-utils` copy under a workspace that holds its own
  `@types/eslint`).
- Verified: mutation `stopIfUnprovidedAt` always returns: `sc-peer-unprovided-changed-package-1` takes the fast
  path and writes that copy of `tu` (3 paths), which Yarn does not; with the check in, the planner stops there. Its `-near` (the workspace lists the peer) stays fast.
- Scenarios: `sc-peer-unprovided-changed-package-1` (stops), `sc-peer-unprovided-changed-package-1-near` (fast).
- Cost: only where a peer decision of a changed package is read from a folder below the root that holds the peer;
  then one pass over the uses of that package's name (a changed name, placed again anyway) and their folder chains.
- Added in: this commit.
- Sub-cases (`stopSubcase`): `peer-unprovided-changed-package`.

#### `stop-peer-with-default`
- Why: a package that lists a name both as a dependency and as a peer takes the peer where its parent gives one, and
  its own dependency where none does (Project.ts drops the peer, peer-with-default). The planner models neither
  answer: a changed package gets both, and tree A's uses of an unchanged one record only what its instances took.
- Without it: wrong tree. A changed package nests its own copy of the name beside the peer it is given
  (`sc-peer-default-changed-package-1-near`, `sc-peer-uses-not-settled-1`); an unchanged one keeps tree A's answer
  when the workspace above it gains or loses the name (`sc-peer-default-provider-changed-1`, `-2`: a folder too many,
  or none), or when a new user's instance takes the other answer (`sc-peer-default-new-user-1`: the root's pick of
  the name flips).
- Verified: mutation `peerWithDefault` always returns undefined: the five scenarios above take the fast path and
  give node_modules diffs (4, 4, 3, 10 and 4 paths); with the checks in, each stops and Yarn's tree is written.
- Scenarios: `sc-peer-default-changed-package-1` (and `-near`), `sc-peer-default-provider-changed-1`, `-2`,
  `sc-peer-default-new-user-1`, `sc-peer-uses-not-settled-1`.
- Cost: no new lookup. `peer-default-changed-package` reads each changed lockfile entry once (changedPackages.ts);
  `peer-default-new-user` reads the entry a workspace edit, `root:` follow, re-resolution or descriptor retarget
  already looked up for its new target (workspaceEdits.ts, retargets.ts); `peer-default-provider-changed` reads the
  entries providerChanged already looks up for the dependencies of a workspace that gains the name, and for those
  with a peer use of it in tree A when it loses it.
- Not covered: a package that passes the peer on between the workspace and the one that lists it twice, and an
  unchanged such package below a changed one.
- Added in: this commit.
- Sub-cases (`stopSubcase`): `peer-default-changed-package` (a changed package lists the name twice),
  `peer-default-new-user` (a user whose ident stays newly depends on an unchanged one that does),
  `peer-default-provider-changed` (a workspace gains or loses its own dependency on the name above one).

#### `stop-merged-instance-peers`
- Why: an unchanged user leaves a folder and merges into one it keeps, where its dependency resolves other peers.
  The merged-away instance's dependency is not modelled.
- Without it: byte diff: what the root's pass hoisted out of the merged node is not kept.
- Failing pair: `0be06fa8ca4b -> eed74a64c218` (AFM master 2026-06-09 00:00 to 12:00 UTC, 576 commits; case
  0609-00+12h-c576). At B the root's `@storybook/react` 8.6.14 merges into platform's folder. Yarn keeps the
  peerless 8.6.14 packages the root's copy had hoisted at the root; the delta did not.
- Added in: 94c0dec94 (#35)
- Sub-cases (`stopSubcase`): `merged-folder-kept` (the folder the user leaves is also one it keeps at B), `merged-other-peers` (a kept folder holds the same instance with other peers), `merged-no-use-kept` (no kept folder holds the instance).

#### `stop-peer-check-passed-above`
- Why: a retargeted use's peer decisions change, and tree A's peer check passed above the folder B's decisions
  name. hoist.ts checks a shared node's peers along the first path it walks, not along the folder chain.
- Without it: byte diff: the peer is placed by the folder chain where Yarn's walk decides.
- Failing pair: `cd05f940db73 -> d597a0422f5c` (`afm install adminhub --delta`; AFM master 2026-10-01 20:21 to
  2026-10-02 05:29 UTC; case 1002-0230-rw-6cc422, named after 6cc42226, #490194 "Bump frontend feature encoding to
  9.0.37", between them). post-office's `@apollo/client` instance is also reached through workspaces that list it
  as `root:*` without `graphql`, so Yarn hoists its `graphql-tag` to the root. The delta checked the peer along the
  folder chain instead, and its tree differed from Yarn's.
- Added in: 24992e038 (#35)

#### `stop-peer-check-passed-past-other`
- Why: a peer moves where a use's recorded peer check sees it, and tree A's check passed above the folder that
  decides the peer, which held another ident of it than the folder the target landed in.
- Without it: byte diff: the folder chain cannot explain the pass.
- Failing pair: `ac0c167d4326 -> b8b919b99bcd` (`afm install adminhub --delta`; AFM master 2026-11-16 11:27 to
  17:59 UTC; case g1116-12+6h-admi, five neighbouring pairs the same). post-office's `graphql` moves from 16.12.0
  to 16.15.0. Yarn keeps `graphql-tag` and `@graphql-typed-document-node/core` at the root; the delta wrote both
  under `post-office/node_modules`.
- Added in: #43

### Hoisting history and refusals

#### `stop-ghost-history`
- Why: a merged-away node's hoisting history changes at B.
- Without it: byte diff: the delta keeps tree A's folders below it.
- Failing pair: none recorded for `ghost-history`.
- Added in: 079820982 (hc-history)
- Sub-cases (`stopSubcase`): `ghost-history` (a recorded merged-away node's folder, uses or needs change at B),
  `ghost-nested-merge` and `ghost-nested-merge-gone` (below).
- `ghost-nested-merge`: a package P's dependency M resolves to the same ident in a container K above it that
  another use also resolves to, so hoist.ts keeps M nested in P until K's pass merges it into K's copy. A dependency
  X of M that P holds another ident of stays nested in M meanwhile, and what X hoists out of itself into a container
  above K stays there with no user once the merge drops M. The plan holds none of it in the first container from
  the root that would take it. Without it: byte diff (sc-nested-merge-orphan-1: Yarn keeps po/node_modules/rs
  4.0.0, --delta writes none).
- `ghost-nested-merge-gone`: the same history in tree A left such a copy with no user, which the plan keeps, while
  at B that history is gone (P's folder goes or holds another package), so Yarn drops it. Without it: byte diff
  (sc-nested-merge-orphan-gone-1: --delta keeps po/node_modules/rs 4.0.0).
- Verified (both nested-merge sub-cases): mutation (the check off) gives a node_modules diff on
  sc-nested-merge-orphan-1 and sc-nested-merge-orphan-gone-1 (3 entries each); their `-near` scenarios stay on the
  fast path.
- Scenarios: sc-ghost-history (`ghost-history`), sc-nested-merge-orphan-1, sc-nested-merge-orphan-gone-1.
- Cost (nested-merge sub-cases): read once after placement for P in the folders the plan changes (treeDelta's
  list, new or changed at B for the first, gone or changed for the second), over P's dependencies M and M's X that
  are placed names (P's folder changing places both). The scans of a name's uses (another use of K's copy, a use
  filling the container from above, a user of the copy) run only once the rest of the shape is met.
- Added in: the byte-diff fixes after reverting #70 and #81 for the nested-merge sub-cases (#81 had them over every
  placed name's uses, and the gone one on the bake's `hx` record, which the pre-#70 state does not have: the copy's
  users are read from tree A's uses instead).

#### `stop-history-region`
- Why: something changes inside a name's hoisting history region.
- Without it: byte diff: Yarn's later rounds decide the folders there, and the delta keeps tree A's.
- Failing pair: none recorded.
- Hit on: `b8b3e572c4c2 -> 9acb94dbda6c` (0921-00+1h, `process-warning`)
- Added in: 079820982 (hc-history)

#### `stop-refusal-unsure`
- Why: a refusal recorded in tree A's last round, of unsure standing at B, decides the container.
- Without it: byte diff if the refusal no longer holds (or holds where the delta drops it).
- Failing pair: none recorded.
- Hit on: `37487e4e4a94 -> d397aea04db3` (0916-12+9h, `pino-pretty`)
- Added in: baff0a4c5 (W17)

#### `stop-round-one-root-changes`
- Why: a first-round path takes a dependency to the root, and the root's folder of that name changes.
- Without it: byte diff: which ident the root ends with is decided in a round the delta does not replay.
- Failing pair: none recorded.
- Added in: da5654e83 (hc-jest5)

#### `stop-round-one-path-shut`
- Why: Yarn's first round takes a use to the root only along a parent path inside its host on which no package
  holds another ident of the name (hoist.ts clones a node per parent). Tree A records a root refusal only where
  its last round made one, so a use whose every such path is shadowed at B, and which tree A never had refused,
  kept resolving at the root in the plan. Yarn's host pass decides it instead (another ident there, the use's copy
  nested). Not modelled: the planner stops when the plan resolves such a use at the root.
- Without it: byte diff: the use resolves at the root's folder, where Yarn nests its copy below the host or gives
  the host another ident (sc-round-one-path-closed-1: Yarn writes j/node_modules/d1-esc 7.0.0 and nests d1-watcher's
  esc 4, --delta nests esc 7 under d1-cg and d1-ta instead; sc-root-other-path-shut-1: gc/node_modules/ap/node_modules/tr written where Yarn writes gc/node_modules/tr
  and gc/node_modules/zop/node_modules/tr).
- Sub-cases (`stopSubcase`): `round-one-path-closed` (tree A's first round took the use to the root along such a
  path, and the users of its folder below the host change at B so that none is left), `root-other-path-shut` (the
  root's folder of the name changes to the use's ident while the old ident keeps users: tree A recorded no refusal
  because the root held another ident), `root-freed-path-shut` (the same, with the old ident gone at B) and
  `round-one-walk-cap` (the run's first-round path searches pass 200,000 steps).
- Verified: mutation (the check off) gives a node_modules diff on sc-round-one-path-closed-1 and on the AFM extra
  scenario it was modelled on (15 entries each), sc-root-other-path-shut-1 (11), sc-round-one-path-peer-copy-1 (11;
  the nested tr under a nested peer copy of ap, as a real pair did) and sc-round-one-shut-1 (12). The `-near`
  scenarios keep an open path and stay on the fast path.
- Scenarios: sc-round-one-path-closed-1, sc-root-other-path-shut-1, sc-round-one-path-peer-copy-1,
  sc-round-one-shut-1; also sc-round-one-closed-copy-merges-1, sc-round-one-closed-tie-1,
  sc-root-other-path-shut-host-merges-1 and sc-root-freed-path-shut-host-merges-1, where a later round merges the
  copy (falls back too).
- Cost: `round-one-path-closed` reads only uses with no refusal whose user's name is placed and whose users below
  the host change (`usersBelowChange`, memoised per user and host), then two path searches each. The root sub-cases
  run only when a placement moves the root's folder of the name to another ident, over that name's uses of the new
  ident resolving at the root. Per placement of a name the searches index the uses they read (by ident, the name's
  by user), keep each answer per use shape (peer alternatives reuse it) and share per host and ident the states
  known to reach the host or not, so the uses of one ident cost about one search; these checks watch only the
  packages on a path found (none when the stop fires), and the run stops past 200,000 steps.
- Added in: the byte-diff fixes after reverting #70 and #81 (those modelled these shapes with the rules
  `round-one-path-closed`, `root-other-path-shut`, `root-freed-path-shut` and `round-one-path-peer-copy`).

#### `stop-derived-refusal-took-ident`
- Why: a folder from a derived shadow refusal's container up takes the use's own ident. Whether Yarn's later rounds
  merge that copy depends on its hoisted dependencies, which the placer cannot see for folders new at B.
- Without it: byte diff: a copy Yarn keeps or merges otherwise.
- Failing pair: `13297d918100 -> 63242819f631` (`afm install confluence --delta`; AFM master 2026-09-08 08:03 to
  14:01 UTC; case 0908-0804+6h-c145). `placement-common-v2` moves from a workspace to npm 6.0.3 below
  `cc-ai/placement-v2`, and Yarn keeps an `@atlassian/vindicated` 1.5.1 copy there. The delta placed it, dropped
  the refusal as stale and wrote nothing there: 1281 entries missing.
- The placement still drops the refusals and places again before it stops, and returns those hosts. Until
  afm/delta-derived-refusal-fix it returned the hosts from before the drops; a name placed again later (its uses
  changed) then read the container as holding the use's own ident, derived no refusal and settled on a wrong tree
  with no stop: `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189, whole repo), `lowercase-keys` 1.0.1 nested under
  `update-notifier`'s `got` and `responselike` instead of at `update-notifier`, 2.0.0 not nested under its
  `cacheable-request` (4 folders).
- Added in: 2dcff94f4 (#35); hosts on stop fixed in afm/delta-derived-refusal-fix.

#### `stop-not-settled`
- Why: placement did not settle (the rounds keep changing).
- Without it: the plan has no stable answer to write.
- Failing pair: none recorded.
- Hit on: `fa8e8d1cb5a0 -> f63eb705825c` (1104-12+12h)
- Added in: 8be0437b3 (prototype)

#### `stop-placer-other`
- Why: another placer limit: a container uses two idents of a name, a use is left unresolved, or a merged node
  keeps the name.
- Without it: the plan cannot place the name.
- Failing pair: none recorded.
- Added in: 8be0437b3 (prototype), 079820982

### Aliases

#### `stop-alias-self-copy`
- Why: whether Yarn writes an alias folder's self copy cannot be told: the instances merged there change.
- Without it: byte diff: an extra or missing `<alias>/node_modules/<name>` copy.
- Failing pair: `7a3841e163fc -> f0c06fbb1a49` (0507-00+c19): `react-intl-next` got a self copy with 3 nested
  `@formatjs` folders Yarn does not write (all 560 May DIFF checks of layout90p)
- Hit on: `a22d10f36a0e -> 60f2b5f5fd9c` (0602-00+c144, `react-intl-next`)
- Added in: b0d016f81

#### `stop-alias-own-package`
- Why: a name would go into a folder of the same package under another name.
- Without it: byte diff: the delta's placement and Yarn's disagree on which alias holds it.
- Failing pair: none recorded.
- Added in: a185425d3 (W23-27)

#### `stop-self-reference-retarget`
- Why: a package that depends on its own name (sf 1.0.0 -> sf ^1.0.0) holds no folder for it while the range
  resolves to itself, and tree A records no use for it (hoist.ts drops the self edge). When the descriptor
  retargets to another version Yarn nests that version in the package's folder; the planner has no use to retarget,
  so it stops.
- Without it: wrong tree: the nested copy is left out.
- Verified: turned off, scenario `kill-self-ref-retarget-1` differs (Yarn nests
  `packages/w/node_modules/sf/node_modules/sf` 1.1.0, `--delta` writes no folder); with it the exact path matches.
- Scenarios: `kill-self-ref-retarget-1`.
- Cost: per retargeted descriptor, two field reads (tree A's entry and B's changed entry of the package, the changed
  entries indexed by resolution once per run); B's lockfile is read only for a package that lists its own name.
- Added in: the byte-diff fixes after the #70/#81 revert.

### Writer

#### `stop-apply`
- Why: the writer refused: a package to fetch it cannot get, or a `.bin` order it cannot tell.
- Without it: byte diff in that folder or `.bin` link. A fetch failure runs a normal install, not the exact path:
  Yarn keeps a failed download for its URL for the rest of the process, so the exact path would fail on it too.
- Failing pair: none recorded.
- Hit on: `a068a735f8c7 -> 9ec6a3f0608c` (1019-12+3h, `.bin/npm-run-all`)
- Added in: 02b00a54a (iteration 2)
- Sub-cases (`stopSubcase`, `.bin` order only): `bin-provider-changed` (a provider folder is new or changed at B), `bin-providers-unchanged`.

#### `stop-apply` `bin-workspace-drops-own-kept`
- Why: a workspace drops its own bin, and the one package that shared the name at A links it at B with tree A's
  record (`ws-own-bin-shadow-left`, same record): `persistBinSymlinks` skips the name and keeps the location, so the
  stale own link and its `.bin` stay. The writer removes a `.bin` whole when only left and stray links remain, so it
  stops there instead. Checked once per `.bin` plan, on the names the plan already keeps.
- Without it: wrong tree: `--delta` removes the workspace's `.bin` (its own link with it) where Yarn keeps both.
- Verified: turned off, scenarios `sc-ws-own-bin-shadow-left-1` and `sc-apply-bin-workspace-drops-own-1-near`
  differ (`packages/<ws>/node_modules/.bin/` and the own link are Yarn only); with it the exact path matches.
- Scenarios: `sc-ws-own-bin-shadow-left-1`, `sc-apply-bin-workspace-drops-own-1-near`.
- Added in: the byte-diff fixes after the #70/#81 revert.

#### `stop-other`
- Why: any other stop (a guard message no pattern above matches).
- Without it: n/a (a catch-all for the report).
- Failing pair: none recorded.
- Hit on: `b265428658d2 -> 094a343aa36a` (1002-00+6h, a core Yarn change before `stop-core-yarn-change` matched it)
- Added in: n/a

## Sub-case codes

Every stop reports a `stopSubcase` code in the `NM_DELTA_JSON` report: one per place the planner raises it, or, for
the stops whose entry lists sub-cases, one per branch of the check. Messages show values as `x`. A placer limit
(`placer-*`) is the branch of `placer.ts` that set it. For the bake self-check stop the code is the one the bake
recorded for the name: `self-check-differ-history` (tree A's folders differ and no limit explains it),
`self-check-differ-placer-*` (they differ, under that limit), `self-check-matched-placer-*` (they match, but under
that limit), or `self-check-unrecorded` (a bake from before the code was recorded).
Stops that match no `STOPS` entry report `stop-other`, and their code tells them apart. A run the planner does not
stop reports `stop` and `stopSubcase` as null.

| Stop | Code | Where | Message or meaning |
|---|---|---|---|
| `stop-alias-own-package` | `placer-alias-own-package` | placer.ts | `x: x -> x would go into x, a folder of the same package under another name` |
| `stop-alias-self-copy` | `self-copy-count-disagrees` | planner/aliases.ts | `x: whether Yarn writes its self copy in x cannot be told (the instance count and the folder of x beside it disagree)` |
| `stop-alias-self-copy` | `self-copy-instances-change` | planner/aliases.ts | `x: whether Yarn writes its self copy in x cannot be told (the instances merged into x or beside it change at B)` |
| `stop-alternatives-cap` | `alternatives-cap` | planner/placement.ts | `x: x peer uses whose ident is not known` |
| `stop-ap-yarn-state` | `ap-yarn-state-disabled` | planner/walkAtB.ts | `the bake sorted workspaces (AFM's ap-yarn-state plugin) but AFM_AP_YARN_STATE_DISABLE is set` |
| `stop-apply` | `archive-integrity-mismatch` | apply.ts | `cannot apply: the archive of x doesn't match the integrity in the lockfile (expected x, got x)` |
| `stop-apply` | `archive-own-node-modules` | apply.ts | `cannot apply: x has its own node_modules or .bin folder and goes to x folders: which one Yarn writes its archive into is not known here` |
| `stop-apply` | `bin-dir-becomes-link` | apply.ts | `cannot apply: x/node_modules/.bin: x becomes a link to x, whose .bin Yarn removes through it and writes back only in part` |
| `stop-apply` | `bin-provider-changed` | planner/applyPlan.ts | .bin order: a provider folder is new or changed at B |
| `stop-apply` | `bin-providers-unchanged` | planner/applyPlan.ts | .bin order: every provider folder is unchanged |
| `stop-apply` | `bin-two-providers-changed` | apply.ts | `cannot apply: two packages in x/node_modules provide the bin x` |
| `stop-apply` | `bin-two-providers-kept` | apply.ts | `cannot apply: two packages in x/node_modules provide the bin x` |
| `stop-apply` | `bin-workspace-drops-own` | apply.ts | `cannot apply: x/node_modules/.bin/x: the workspace drops its own bin, which shadowed x packages' at A: which one tree A's record holds is not known` |
| `stop-apply` | `bin-workspace-drops-own-kept` | apply.ts | `cannot apply: x/node_modules/.bin/x: the workspace drops its own bin, and the one package that shared the name at A links it at B with tree A's record: Yarn keeps the .bin, which has no other link left` |
| `stop-apply` | `fetch-direct-download` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `fetch-soft-package` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `fetch-zip-route` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `no-lockfile-entry` | apply.ts | `cannot apply: no lockfile entry for x` |
| `stop-clone-missing-rev` | `missing-bake-commit` | planner/changedFiles.ts | `cannot read x (A, the state file's bake commit) in this clone, and fetching it from origin failed (x)` |
| `stop-clone-missing-rev` | `missing-blob` | planner/sourceDelta.ts | `cannot read blob x that git diff reported (partial clone?)` |
| `stop-clone-missing-rev` | `missing-commit` | planner/changedFiles.ts | `cannot read x in this clone (x)` |
| `stop-clone-missing-rev` | `missing-manifest-at-a` | planner/changedFiles.ts | `cannot read x at A (x): its workspace edges are not known` |
| `stop-clone-missing-rev` | `missing-tree` | planner/manifests.ts | `cannot read tree x (partial clone?)` |
| `stop-core-yarn-change` | `extensions-change-peers` | planner/extensions.ts | `core Yarn change: .yarnrc.yml (packageExtensions change the peer dependencies of x)` |
| `stop-core-yarn-change` | `extensions-dependency-not-in-lockfile` | planner/extensions.ts | `core Yarn change: .yarnrc.yml (packageExtensions change x, and its dependency x@x is not in the lockfile)` |
| `stop-core-yarn-change` | `extensions-give-peer` | planner/extensions.ts | `core Yarn change: .yarnrc.yml (packageExtensions give x x, which its dependency x peers on)` |
| `stop-core-yarn-change` | `extensions-not-in-bake` | planner/extensions.ts | `core Yarn change: .yarnrc.yml (packageExtensions changed, and the bake's extensions do not hold A's x@x)` |
| `stop-core-yarn-change` | `yarnrc-unparsable` | planner/changedFiles.ts | `core Yarn change: .yarnrc.yml (does not parse at x: x)` |
| `stop-delta-version` | `delta-version-changed` | planner/changedFiles.ts | `deltaVersion changed: the state file was baked with x, .yarnrc.yml at x has x` |
| `stop-derived-refusal-took-ident` | `placer-derived-refusal-took-ident` | placer.ts | `x: derived shadow refusal of x's x at x: x takes x in its own pass, and whether a later round merges it depends on what it hoisted` |
| `stop-descriptor-gone` | `descriptor-in-lockfile-b` | planner/retargets.ts | B's lockfile still resolves the descriptor (the lockfile view misread it) |
| `stop-descriptor-gone` | `descriptor-not-in-lockfile-b` | planner/retargets.ts | B's lockfile no longer resolves the descriptor |
| `stop-dir-clone` | `nm-dir-clone` | planner/changedFiles.ts | `nmDirClone: Yarn clones package folders on macOS, and --delta writes hardlinks` |
| `stop-env-yarn` | `env-yarn-exists` | planner/changedFiles.ts | `.env.yarn exists (Yarn reads it into script environments)` |
| `stop-exact-forced` | `exact-forced` | planner/changedFiles.ts | `exact path forced (NM_DELTA_EXACT_FORCE)` |
| `stop-first-instance-order` | `first-instance-changes` | planner/walkAtB.ts | `x: the first instance to land in x's folder may change with its inner workspaces' order at B (x), and only x give x's peer x an ident the folders above do not hold: what hoist.ts drops with the merged instances is not modelled` |
| `stop-first-instance-order` | `first-instance-late-cap` | planner/walkAtB.ts | `the first instance to land in a workspace's folder may change with the inner workspaces' order for x workspaces discovered after the first edit to a workspace edge (over x, not checked)` |
| `stop-focus-class-unrecorded` | `focus-class-unrecorded` | planner/manifestChanges.ts | `focus: x becomes x at B, and tree A has no record of it` |
| `stop-focus-workspace-pattern` | `focus-pattern-negated` | focus.ts | `focus: x has a negated workspaces pattern (not modelled)` |
| `stop-focus-workspace-pattern` | `focus-pattern-not-plain` | focus.ts | `focus: x has the workspaces pattern x (only plain and '*' segments are modelled)` |
| `stop-gained-peer-provider` | `gained-dependency-not-in-lockfile-b` | planner/extensions.ts | `x gains x, and its dependency x@x is not in the lockfile at HEAD` |
| `stop-gained-peer-provider` | `gained-name-not-in-tree-a` | planner/extensions.ts | tree A holds no package of the name |
| `stop-gained-peer-provider` | `gained-name-unknown` | planner/extensions.ts | tree A's record of the name could not be read |
| `stop-gained-peer-provider` | `gained-other-version-at-a` | planner/extensions.ts | compared against another version of the name |
| `stop-gained-peer-provider` | `gained-same-version-at-a` | planner/extensions.ts | compared against the same version at A |
| `stop-ghost-history` | `ghost-history` | planner/placement.ts | `x: Yarn's hoisting history (x merged into x) x` |
| `stop-ghost-history` | `ghost-nested-merge` | planner/treeDelta.ts | `x: Yarn's hoisting history (x nested in x merged into x) leaves x in x, where the delta holds none (its x x stays nested while x holds x; not modelled)` |
| `stop-ghost-history` | `ghost-nested-merge-gone` | planner/treeDelta.ts | `x: Yarn's hoisting history (x nested in x merged into x) left x in x with no user in tree A, which the delta keeps though that history does not repeat at B (not modelled)` |
| `stop-history-region` | `history-region-folders-change` | planner/placement.ts | `x: Yarn's hoisting history decides it below x, where x's folders change (x: x -> x)` |
| `stop-history-region` | `history-region-uses-change` | planner/placement.ts | `x: Yarn's hoisting history decides it below x, where x's uses change (x)` |
| `stop-link-outside` | `linked-from-non-workspace` | planner/entryChecks.ts | `new or changed package x is linked from a package that is not a workspace (not modelled)` |
| `stop-link-outside` | `links-outside-with-deps` | planner/entryChecks.ts | `new or changed package x links outside the project and has dependencies, which Yarn installs inside it (not modelled)` |
| `stop-local-package` | `local-deps-changed-no-lockfile` | planner/sourceDelta.ts | `x: its manifest's dependencies changed without a lockfile update (Yarn would resolve them again)` |
| `stop-local-package` | `local-from-non-workspace` | planner/sourceDelta.ts | `x: a local package listed by a package that is not a workspace (not modelled)` |
| `stop-local-package` | `local-resolve-failed` | planner/sourceDelta.ts | `could not resolve a local package again: x` |
| `stop-lockfile-shape` | `lock-entry-dependency-line` | planner/lockfileView.ts | `yarn.lock entry x: a dependency line the planner does not read (x)` |
| `stop-lockfile-shape` | `lock-entry-no-resolution` | planner/lockfileView.ts | `yarn.lock entry x has no resolution, and compactLockfile does not derive one` |
| `stop-lockfile-shape` | `lock-entry-unparsable` | planner/lockfileView.ts | `yarn.lock entry x: x` |
| `stop-lockfile-shape` | `lock-no-workspace-edges-at-a` | planner/changedFiles.ts | `yarn.lock leaves out workspace edges at A only (compactLockfile: workspaceEdges was turned off)` |
| `stop-lockfile-shape` | `lock-workspace-no-manifest` | planner/lockfile.ts | `yarn.lock lists the workspace x, which has no manifest: its workspace edges are not known` |
| `stop-lockfile-shape` | `manifest-unparsable` | planner/lockfileView.ts | `x/package.json does not parse (x): its workspace edges are not known` |
| `stop-manifest-config` | `added-workspace-config` | planner/workspaceEdits.ts | `x: added workspace has installConfig, dependenciesMeta optional or conditions` |
| `stop-manifest-config` | `dependencies-meta-changed` | planner/manifestChanges.ts | `x: dependenciesMeta x changed beyond built and unplugged` |
| `stop-merged-instance-peers` | `merged-folder-kept` | planner/placement.ts | the folder the user leaves is also one it keeps at B |
| `stop-merged-instance-peers` | `merged-no-use-kept` | planner/placement.ts | no kept folder holds the instance |
| `stop-merged-instance-peers` | `merged-other-peers` | planner/placement.ts | a kept folder holds the same instance with other peers |
| `stop-nested-walk-changed` | `nested-walk-changed` | planner/walkAtB.ts | `x: Yarn's walk at B from x, which ordered its tie, changes once placement settles` |
| `stop-no-container-record` | `no-container-record-cached` | planner/uses.ts | `no container record for x` |
| `stop-no-container-record` | `no-container-record-uncached` | planner/uses.ts | `no container record for x` |
| `stop-no-range` | `no-range` | planner/retargets.ts | `x: no range for it in x's lockfile entry` |
| `stop-not-in-lockfile` | `added-workspace-dep-missing` | planner/workspaceEdits.ts | `x (from added workspace x) is not in the lockfile at HEAD` |
| `stop-not-in-lockfile` | `package-dep-missing` | planner/changedPackages.ts | `x (from x) is not in the lockfile at HEAD` |
| `stop-not-in-lockfile` | `re-resolved-missing` | planner/retargets.ts | `x (re-resolved for x) is not in the lockfile at HEAD` |
| `stop-not-in-lockfile` | `workspace-dep-missing` | planner/workspaceEdits.ts | `x is not in the lockfile at HEAD` |
| `stop-not-settled` | `placement-rounds-cap` | planner/placement.ts | `placement did not settle in x rounds` |
| `stop-other-platform-used` | `other-platform-used` | planner/entryChecks.ts | `new or changed package x is for another platform (x) but is used where it cannot be dropped` |
| `stop-patch-range` | `patch-over-non-npm` | planner/manifestChanges.ts | `x: x@x is a patch over a package that is not from npm (not modelled)` |
| `stop-patch-range` | `patch-relative-non-workspace` | planner/manifestChanges.ts | `x: a patch relative to x, which is not a workspace` |
| `stop-peer-check-passed-above` | `peer-check-passed-above` | planner/retargets.ts | `x: peer check of x at x (x): tree A's passed up to x, above x that B's peer decisions name` |
| `stop-peer-check-passed-past-other` | `peer-check-passed-past-other` | planner/peerDecisions.ts | `x: tree A's peer check of x at x (x) passed up to x, past x's x (x there), and x moves` |
| `stop-peer-dependent-moves` | `peer-dependent-moves` | planner/walkAtB.ts | `x: dependency changes of users whose ident stays move peer dependents of it, and the root's pick x (x users at A) can fall behind x (x)` |
| `stop-peer-provider-pass` | `passes-at-a-unknown` | planner/placementInputs.ts | `x: the hoisting passes of tree A cannot be told (x)` |
| `stop-peer-provider-pass` | `provider-pass-changes` | planner/placement.ts | `x: its hoisting pass at x changes (x -> x) above x, a package that peers on it` |
| `stop-peer-unknown` | `peer-ident-unknown-provider-changed` | planner/placement.ts | `x in x: cannot tell what its peer x resolves to after its provider changed` |
| `stop-peer-unknown` | `peer-ident-unknown` | planner/peerIdents.ts | `x in x: cannot tell what its peer x resolves to (x)` |
| `stop-peer-unprovided-changed-package` | `peer-unprovided-changed-package` | planner/peerDecisions.ts | `x in x: passes its peer x on, and x, whose use resolves to that folder, gives none (the folder chain gives x from x)` |
| `stop-peer-uses-not-settled` | `peer-uses-not-settled` | planner/placement.ts | `x in x: its peer uses of x did not settle (x, want x)` |
| `stop-peer-with-default` | `peer-default-changed-package` | planner/changedPackages.ts | `x: lists x as a dependency and a peer, and is new or changed at B (peer-with-default, not modelled)` |
| `stop-peer-with-default` | `peer-default-new-user` | planner/workspaceEdits.ts, planner/retargets.ts | `x: lists x as a dependency and a peer, and x newly depends on it (peer-with-default, not modelled)` |
| `stop-peer-with-default` | `peer-default-provider-changed` | planner/peerDecisions.ts | `x: lists x as a dependency and a peer, and x above it gains or loses its own x (peer-with-default, not modelled)` |
| `stop-peers-changed-same-resolution` | `peers-changed-same-resolution` | planner/extensions.ts | `peer dependencies of x changed without a new resolution (Yarn makes other virtual copies of it; not modelled)` |
| `stop-placement-depends-on-peer` | `placement-depends-on-peer` | planner/placement.ts | `x: the placement depends on which peer x takes` |
| `stop-placer-other` | `placer-container-two-idents` | placer.ts | `x: container uses two idents of the name` |
| `stop-placer-other` | `placer-merged-keeps-name` | placer.ts | `x: a node merged into x (x) keeps x in its own folder` |
| `stop-placer-other` | `placer-use-unresolved` | placer.ts | `x: use left unresolved (x at x needs x)` |
| `stop-portal` | `portal-dep-missing` | planner/changedPackages.ts | `x (from portal x) is not in the lockfile at HEAD` |
| `stop-portal` | `portal-no-workspace-record` | planner/changedPackages.ts | `x: no record for the workspace x above the portal` |
| `stop-portal` | `portal-to-workspace` | planner/changedPackages.ts | `x: a portal to a workspace's folder (Yarn keeps the workspace; not modelled)` |
| `stop-portal` | `portal-with-peers` | planner/entryChecks.ts | `new or changed package x is a portal with peer dependencies (not modelled)` |
| `stop-prio-unknown` | `placer-prio-unknown` | placer.ts | `x: hoist priority at x between x (x..x) and x (x..x) not known` |
| `stop-refusal-unsure` | `placer-refusal-unsure` | placer.ts | `x: x at x was refused x in tree A's last round, and x` |
| `stop-resolution-range` | `resolution-not-range` | planner/manifestChanges.ts | `resolution for x is not a range Yarn takes (x)` |
| `stop-root-range` | `root-compat-patch` | planner/manifestChanges.ts | `x: root: x without a root resolution (compat patch over root:)` |
| `stop-root-range` | `root-dep-missing` | planner/retargets.ts | `x (root: for x) is not in the lockfile at HEAD` |
| `stop-root-range` | `root-no-resolution` | planner/manifestChanges.ts | `root: dependency x of x does not resolve` |
| `stop-root-range` | `root-outside-workspace` | planner/manifestChanges.ts | `x: root: dependency x outside a workspace` |
| `stop-round-one-path-shut` | `root-freed-path-shut` | planner/placement.ts | `x: x at x: the root's folder goes from x to x at B, and every first-round path inside its host is shadowed at B (not modelled)` |
| `stop-round-one-path-shut` | `root-other-path-shut` | planner/placement.ts | `x: x at x: the root's folder goes from x to x at B, and every first-round path inside its host is shadowed at B (not modelled)` |
| `stop-round-one-path-shut` | `round-one-path-closed` | planner/placement.ts | `x: x at x: tree A's first round took x to <root>, and every first-round path inside its host is shadowed at B (not modelled)` |
| `stop-round-one-path-shut` | `round-one-walk-cap` | planner/placement.ts | `x: the first-round path searches take over x steps, so whether every first-round path inside its host is shadowed at B is not known` |
| `stop-round-one-root-changes` | `round-one-root-changes` | planner/placement.ts | `x: a new path inside a host takes x to <root> in Yarn's first round, and the root's folder of the name changes` |
| `stop-same-locator` | `placer-same-locator-below` | placer.ts | `x: same-locator rule below x: the virtual instance of a new folder is not known` |
| `stop-same-locator` | `placer-same-locator-new-pair` | placer.ts | `x: same-locator rule between x and x: the virtual instance of a new folder is not known` |
| `stop-same-locator` | `placer-same-locator-walk-from` | placer.ts | `x: same-locator rule at x: whether hoist.ts walks from it depends on the virtual instance of a new folder above` |
| `stop-self-reference-retarget` | `self-reference-retarget` | planner/retargets.ts | `x: x's dependency on its own name retargets from itself to x` |
| `stop-singleton-record` | `no-singleton-record` | planner/seeds.ts | `state file has no singleton record` |
| `stop-state-file` | `state-bad-magic` | state.ts | `Not an install --delta state file: x` |
| `stop-state-file` | `state-baked-for-other` | planner/changedFiles.ts | `state file was baked for x, and this install is x` |
| `stop-state-file` | `state-changed-while-read` | planner/stateFile.ts | `state file was baked at x, not x (it changed while install --delta read it)` |
| `stop-state-file` | `state-container-out-of-range` | state.ts | `state file record names container x of x` |
| `stop-state-file` | `state-eof-buffer` | state.ts | `Unexpected end of state file` |
| `stop-state-file` | `state-eof-file` | state.ts | `Unexpected end of state file` |
| `stop-state-file` | `state-header-unreadable` | state.ts | `state file header unreadable: x` |
| `stop-state-file` | `state-lockfile-mismatch` | planner/stateFile.ts | `state file lockfile does not match x` |
| `stop-state-file` | `state-name-record-head-truncated` | state.ts | `state file name record is truncated` |
| `stop-state-file` | `state-name-record-ints-truncated` | state.ts | `state file name record x is truncated` |
| `stop-state-file` | `state-name-record-overrun` | state.ts | `state file name record x has x bytes over` |
| `stop-state-file` | `state-name-record-use-truncated` | state.ts | `state file name record x is truncated` |
| `stop-state-file` | `state-no-bake-commit` | planner/changedFiles.ts | `state file has no bake commit in its header (x): bake tree A again with this build` |
| `stop-state-file` | `state-no-extensions-record` | planner/extensions.ts | `state file has no package extensions record: bake tree A again with this build` |
| `stop-state-file` | `state-open-failed` | state.ts | `cannot open the state file x (x)` |
| `stop-state-file` | `state-other-format` | planner/changedFiles.ts | `state file has bake format x (baked by Yarn x), this build reads format xx: bake tree A again with this build` |
| `stop-state-file` | `state-record-container-out-of-range` | state.ts | `state file record names container x of x` |
| `stop-state-file` | `state-record-decode-failed` | state.ts | `state file record unreadable: x` |
| `stop-state-file` | `state-record-unreadable` | state.ts | `state file record unreadable: x` |
| `stop-state-file` | `state-rev-not-a` | planner/changedFiles.ts | `state file was baked at x, not x (x): leave out the revision or give A` |
| `stop-state-file` | `state-root-manifest-mismatch` | planner/stateFile.ts | `state file root manifest does not match x` |
| `stop-state-file` | `state-shape-out-of-range` | state.ts | `state file use of x names a shape out of x` |
| `stop-state-file` | `state-string-out-of-range` | state.ts | `state file record names string x of x` |
| `stop-state-file` | `state-string-table-count-truncated` | state.ts | `state file string table is truncated` |
| `stop-state-file` | `state-string-table-offset-truncated` | state.ts | `state file string table is truncated` |
| `stop-state-file` | `state-tables-missing` | state.ts | `state file has interned records but no string, shape, value or container table` |
| `stop-state-file` | `state-value-out-of-range` | state.ts | `state file use names value x of x` |
| `stop-tie-no-walk-order` | `placer-tie-no-walk-order` | placer.ts | `x: tie at x between x and x without Yarn's walk order there (x and x)` |
| `stop-two-peer-idents` | `two-peer-idents` | planner/placement.ts | `x takes two idents of peer x in one folder` |
| `stop-unsupported-source` | `apply-unsupported-source` | apply.ts | `cannot apply: x comes from an unsupported source (x)` |
| `stop-unsupported-source` | `entry-unsupported-source` | planner/entryChecks.ts | `new or changed package x comes from an unsupported source (x)` |
| `stop-walk-peer-entry` | `walk-peer-entry-missing` | planner/walkAtB.ts | `x in B's walk has no peer entry for x, which x gives it (tree A's walk record keeps only the peers its instances resolved)` |
| `stop-walk-record-unusable` | `root-tie-record-unusable` | planner/walkAtB.ts | `root tie of x between x, which Yarn's walk at B may order otherwise from x on, and tree A's walk record is not usable (x)` |
| `stop-walk-record-unusable` | `walk-not-simulated` | planner/walkAtB.ts | `Yarn's walk at B cannot be simulated and tree A's walk record is not usable (x)` |
| `stop-walk` | `walk-name-not-in-tree-a` | planner/walkAtB.ts | the walk reaches a name tree A holds no package of |
| `stop-walk` | `walk-name-unknown` | planner/walkAtB.ts | tree A's record of the name the walk reaches could not be read |
| `stop-walk` | `walk-other-version-in-tree-a` | planner/walkAtB.ts | the walk reaches another version of a name tree A holds |
| `stop-walk` | `workspace-order-unknown` | planner/walkAtB.ts | `Yarn's workspace order at B is beyond walk.ts (a workspaces pattern it cannot match)` |
| `stop-working-tree-dirty` | `working-tree-dirty` | planner/changedFiles.ts | `the working tree's x differs from HEAD's (B is HEAD's commit)` |
| `stop-ws-bin-target-moved` | `ws-bin-target-moved` | planner/treeDelta.ts | `workspace x: bin target x is added or removed at B, and its manifest and lockfile entry stay` |
| `stop-ws-record` | `added-workspace-without-manifest` | planner/workspaceEdits.ts | `x: added workspace without its manifest at B` |
| `stop-ws-record` | `no-parent-workspace-record` | planner/workspaceEdits.ts | `x: no record for its parent workspace x` |
| `stop-ws-record` | `removed-workspace-without-manifest` | planner/workspaceEdits.ts | `x: removed workspace without its manifest at A` |
| `stop-ws-record` | `ws-record-missing-edit` | planner/workspaceEdits.ts | `workspace x is not in the state file` |
| `stop-ws-record` | `ws-record-missing-self-ref` | planner/workspaceEdits.ts | `workspace x is not in the state file` |
| `stop-ws-walk-stale-tie` | `placer-ws-walk-stale-tie` | placer.ts | `x: tie at x between x and x: the root's folder of x changes, and with it what the root's pass leaves inside the workspace x, a walk tree A never had` |
| `stop-other` | `absolute-workspace-path` | planner/seeds.ts | `x: an absolute workspace path` |
| `stop-other` | `focus-class-at-a-mismatch` | planner/manifestChanges.ts | `focus: tree A's class of x (x) does not follow focus-recursive's selection (x)` |
| `stop-other` | `focus-class-name-taken` | planner/manifestChanges.ts | `focus: x becomes x at B, and tree A holds other packages named x` |
| `stop-other` | `focus-closure-workspace-missing` | planner/manifestChanges.ts | `focus: the root's closure reaches x@x, a workspace not found at B` |
| `stop-other` | `focus-self-link-name-taken` | planner/workspaceEdits.ts | `focus: x links to itself at B, and tree A holds other packages named x` |
| `stop-other` | `focus-singleton-not-npm` | planner/manifestChanges.ts | `focus: singleton x resolves to x from the product (not modelled)` |
| `stop-other` | `layout-settings-differ` | planner/entryChecks.ts | `layout settings differ from the bake's (x at A, x here)` |
| `stop-other` | `lockfile-diff-empty` | planner/lockDelta.ts | `yarn.lock changed between A and B but git diff printed no hunks` |
| `stop-other` | `manifest-field-changed` | planner/manifestChanges.ts | `x: x changed` |
| `stop-other` | `no-plugins` | planner/entryChecks.ts | `no plugins to load the configuration with: cannot compare the layout settings with the bake's` |
| `stop-other` | `peer-passed-on-dep-changes` | planner/peerDecisions.ts | `x under x: its user passes its peer x on, and the user's own dependency on it changes` |
| `stop-other` | `placer-refusals-still-dropping` | placer.ts | `x: stale shadow refusals still dropping after x placements` |
| `stop-other` | `retarget-platform-changes` | planner/retargets.ts | `x retargets from x to x, and only x one is for this platform` |
| `stop-other` | `seed-resolution-mismatch` | planner/seeds.ts | `x resolves to x in the lockfile at HEAD, not x` |
| `stop-other` | `workspace-path-outside-project` | planner/seeds.ts | `x: a workspace path outside the project` |

## Exact-path codes

When the planner stops and the exact path cannot stand in, the report also gives `exactStopSubcase`, the check in
`exact.ts` that stopped it (null otherwise). `stop` and `stopSubcase` still name the planner's stop.

| Code | Message |
|---|---|
| `exact-apply` | `cannot apply: x` (the writer refused, with no code of its own) |
| `exact-apply-<code>` | `cannot apply: x`, where `<code>` is the writer's `stop-apply` code (`exact-apply-fetch-zip-route`, say) |
| `exact-disk-lacks-folders` | `the disk lacks folders .yarn-state.yml lists (Yarn would write them again)` |
| `exact-disk-lacks-folders-at-b-root` | the same, read again against B's project root when it differs from the cwd |
| `exact-nm-mode-changes` | `nmMode changes from x to x (Yarn installs everything again)` |
| `exact-no-cli` | `no command line to run the root install command in` |
| `exact-not-node-modules` | `nodeLinker is x at B` |
| `exact-resolution-stopped` | `the root install command stopped before its resolution step was done (exit code x: x)` |
| `exact-tree-errors` | `Yarn's package tree has errors: x` |
| `exact-yarn-state-unreadable` | `node_modules/.yarn-state.yml is missing or newer than this Yarn reads (Yarn installs everything again)` |
| `exact-yarn-state-unreadable-at-b-root` | the same, read again against B's project root when it differs from the cwd |

## Sources

- Rule-off checks: harness and per-pair results kept beside the AFM checkout (`.afm_local/delta-rules-ablation`),
  pairs picked from the runs below where each rule fired.
- Commit messages of the delta history (they name the failing pairs from 2026-12-02 on).
- CI byte checks: ci30sep (300 pairs, 2026-09-03 to 2026-10-02) and ci60par (600 pairs, October and November),
  with `NM_DELTA_RULES_OUT` on every pair.
- Local layout checks (layout180, compact90, the focused sweeps on the devbox and the investigation pairs).
