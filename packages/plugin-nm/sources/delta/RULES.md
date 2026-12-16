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

#### `peer-unprovided-new-folder`
- Why: `peer-unprovided-not-passed` reads tree A's peer uses, so it only covers a user in a folder tree A had.
  Where the user sits in a folder only B has, Yarn's node there gets the peer as a dependency only from a user that
  gives it one. When every regular use that resolves to the folder neither lists the peer nor passes it on, the
  peer is not passed on.
- Added for: byte diff.
- Without it: wrong tree on `f2450ba7fdbe -> e8ad0ce1a9a5` (kitsune, AFM #600341). storybook 8.6.18 moves to
  `platform/node_modules` for `@atlaskit/storybook-addon-design-system`, which does not list prettier. The planner
  took storybook as passing prettier on to `@storybook/core`, decided at platform (prettier 3.9.10, the root has
  3.6.2), and nested `@storybook/core` in platform. Yarn hoists it to the root.
- Verified pair: `f2450ba7fdbe -> e8ad0ce1a9a5` (`afm install kitsune --delta`).
- Added in: this change.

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
- At a workspace with inner workspaces (confluence, platform), each inner workspace is walked at its own folder
  (hoist.ts never hoists a workspace) and the walk resolves from it through the workspace's own record; a workspace
  link with no folder is a leaf; a dependency with peers inside the container whose ident the nearest holder above
  also has, and whose peers the round above took, was merged there in that round and is not walked (post-office);
  for the name being placed, a holder above with another ident did not take it (ported from berry#23). The bake's
  nested walk check records the workspace folders it got right (`wsRight`), and when it gets any wrong the walk at
  B stays off only at the others. Without this every tie at such a workspace stopped: is-unicode-supported: tie at
  confluence between is-unicode-supported@npm:2.1.0 and is-unicode-supported@npm:1.3.0: the root's folder of
  is-unicode-supported changes, and with it what the root's pass leaves inside the workspace confluence, a walk tree
  A never had. Verified pairs: `89372113d53c -> 78fb1d949e55` (confluence, CI run 29904094) and
  `59a5c29c429f -> f61cf008f842` (whole repo, isarray at platform, CI run 29404753), both fast and SAME.
- Added in: cb05eeade; inner workspaces in the branch afm/delta-placement-tie.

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

#### `peer-record-own-peer-same`
- Why: a user that lists the peer itself (an `n` decision) is its target's first ancestor that does not pass the peer
  on, and getNodeHoistInfo checks the peer there only, against the user's own node of it (DEPENDS while it is still a
  child, through once it has gone up). Folders of the peer between the user and the folder that node lands in are
  never read. When the peer moves, tree A's record (`ph`) of the target stands if the user's own use of the peer is as
  at A (same ident, range, record, peers and decisions, no mismatch) and lands in the same folder, at or above the
  target's record.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: stop-peer-identity-pass on eslint-config-airbnb-base under
  confluence-frontend-server (confluence's own eslint-plugin-import 2.32.0 goes, the server's stays at the root).
- Verified pair: `ce0f70eb72c5 -> 6c9a4abf11ca` (rnd-g1105-08+12h-conf, confluence) with
  `peer-provider-pass-one-ident`.
- Added in: the branch afm/delta70-peerident.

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

#### `peer-provider-pass-below`
- Why: hoist.ts checks a peer only against the first package up the path that does not pass it on, and the placer
  reads a peer's pass only where that decider is the container itself (`peer-pass-wait`). A package whose decider
  sits below the container, with another ident of the peer than the container's (at A and at B) and no tree A check
  passing up to it (`ph`), never rises to the container whatever the pass: its peer node cannot be the container's.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: eslint-plugin-n: its hoisting pass at <root> changes (1 -> 0) above
  node_modules/standard/node_modules/eslint-config-standard. Its decider is standard (`n|0|eslint-plugin-n@npm:15.7.0`),
  the root holds 16.6.2.
- Verified pair: `55f13ca15ba6 -> 8b8d5ec8afe8` (g1031-04+48h-whol); it then stops on `stop-peer-identity-pass`
  (eslint-plugin-jest 28.14.0 in confluence).
- Added in: the branch afm/delta70-peerident.

#### `peer-provider-pass-own`
- Why: at the root, pass -1 (the root lists the name) and pass 0 (its first candidate) read alike for every package
  peering on it when every node of the name rises the first time it is met: one ident under the root, the same on
  both sides, no peers, nothing hoisted out of it, not a workspace and no recorded refusal (a package of another ident
  holding itself shadows only its own folder, which must hold no use). Nothing can shadow or refuse it, so each
  package providing it lets it go to the root in its own batch (hoistNodeDependencies hoists a node's dependencies
  before it descends), before anything below that package is checked; the check then passes alike whether the root
  listed it from the start or got it in pass 0. For the placer, candidate k >= 0 never waits on pass -1 or 0.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: typescript: its hoisting pass at <root> changes (0 -> -1) above
  platform/node_modules/@typescript-eslint/eslint-plugin (the root workspace lists typescript at B).
- Verified pair: `b1e0432e5f00 -> c69db0eb3475` (g0924-04+24h-whol): fast path, layout identical.
- Added in: the branch afm/delta70-peerident.

#### `peer-provider-pass-one-ident`
- Why: a package with one ident under its name is the only candidate everywhere, and hoist.ts tries it in every pass
  (hoistIdentMap shifts only while more than one candidate is left), so the pass its peer rises in does not change
  whether it rises. With its user listing the peer (`n`), the check is against the user's own node of the peer only
  (DEPENDS: both rise in the batch that node does, or it has gone already). At the root nothing has moved the package
  away from its user before (hoistTo starts there), so where it goes follows the peer's own placement.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @typescript-eslint/eslint-plugin: its hoisting pass at <root> changes
  (1 -> 0) above node_modules/eslint-plugin-jest (7.18.0 goes from confluence to the root, which held 8.69.0).
- Verified pair: `ce0f70eb72c5 -> 6c9a4abf11ca` (rnd-g1105-08+12h-conf, confluence) with `peer-record-own-peer-same`.
- Added in: the branch afm/delta70-peerident.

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

#### `peer-from-uses-below`
- Why: Yarn's hoister nests workspaces by folder, so it can lift a nested workspace's copy of a package to a folder
  above one holding the same package with other peers; no use reaches that folder through the folders. The copy
  there is the instance of a use at or below its host, so when every such use agrees on the peer, that is its peer.
  The same holds for the peer uses rebuilt when the provider changed (`peerIdentsByParent`, each use's parent's
  own dependency on the peer).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `eslint-plugin-prettier@npm:5.5.5 in node_modules/eslint-plugin-prettier:
  cannot tell what its peer eslint-config-prettier resolves to (no use resolves to the folder)`
- Verified pair: `2696b7053bea -> 88cbe0c79d5d` (`afm install rovo-extension --delta`, CI build 30050214). AFM
  #602968 removes `eslint-config-prettier` from rovo-extension and its workspaces; the root copy of
  `eslint-plugin-prettier`, lifted from those workspaces past `rovo-extension/node_modules`, loses the peer.
  Rebuilt uses: `55f13ca15ba6 -> 8b8d5ec8afe8` (g1031-04+48h-conf, `afm install confluence --delta`): eslint
  8.57.0 to 8.57.1 under the root copy of `eslint-config-airbnb` 18.2.1 (`did not settle (none, want
  eslint@npm:8.57.1)` with only `peerIdentsAt` changed).
- Only while the folder stands as in tree A (`liftedAsInTreeA`): it held the package, the uses at or below the host
  are the same users with the same peer names resolving through the same folders, and for every peer they do not
  all agree on, the uses that agree and those with none are the same ones. A non-empty answer must also be the peer
  the host sees. Without that check: byte diff on `1500092067f4 -> 1e9d49dc33f3` (whole repo, local --delta run s7):
  a workspace under platform gets platform's `@babel/core` and Yarn moves the root `gatsby-plugin-image` into
  platform's folder; the delta kept the root copy (3 extra folders). The check also stops
  `342309a3cb68 -> 358ad7c29640` (townsquare, `@rspack/plugin-react-refresh`), SAME with the rule unchecked.
- A passed-on decision `t|j|-` does not mean none: it resolves from the first folder at or above `chain[j]` holding
  the peer (`identOfPeerSpec` in planner/common.ts, the reading `peer-new-folder-passed-on` uses), on tree A's
  folders for tree A's uses in `liftedAsInTreeA`. A use below is not known when nothing holds it or a folder holding
  it through its package's self reference comes first. (#65 first read every `t|j|-` as not known; the stack's
  shared reader replaced that.)
- Not covered: the uses below disagree (`@apollo/react-testing` and `apollo-client` under platform, `storybook` and
  `prettier` under adminhub): which one Yarn lifts depends on its hoisting order, so `stop-peer-unknown` stays.
- Added in: f606d9ecc, 30897211e (#65)

#### `peer-use-stale-gone`
- Why: a peer use that `stop-peer-uses-stale` finds stale changes nothing Yarn reads when every stale ident is gone
  at B (no folder or regular use of the name has it), the folder is one tree A had, the resolving uses give one
  ident, and no folder sits in its node_modules: no candidate counts it as a peer dependent and no dependency of the
  user hoists by it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `cytoscape-cose-bilkent@npm:4.1.0 in node_modules/cytoscape-cose-bilkent:
  its peer uses of cytoscape (cytoscape@npm:3.33.2) do not follow the uses resolving there (cytoscape@npm:3.35.1)`
  (mermaid 11.14.0 -> 11.17.2 takes cytoscape 3.35.1; the layout matched Yarn before the stop existed).
- Verified pair: `2696b7053bea -> 8a97086b8bfb` (`afm install post-office --delta`).
- Not taken: rebuilding such peer uses as for a changed provider (`peerRefresh`) fixed that pair but moved three
  others from fast to exact (gatsby's nested eslint-plugin-react on platform, graphql-tag on adminhub).
- Added in: the branch afm/delta-fallback-stack.

#### `peer-new-folder-from-tree-a`
- Why: an unchanged user in a folder new at B takes the peer that tree A or the resolving uses agree on.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (`ccb90fdb23b4 -> 54a72e84a6c1` (1110-1512+72h-c3450-admi, `afm install adminhub --delta`); `4cd7b21d282f ->
  5eb41448f90a` (1020-2304+48h-c2288-jira, `afm install jira --delta`)).
- Added in: e876d109b.

#### `peer-new-folder-passed-on`
- Why: an unchanged user in a folder new at B whose resolving use passes the peer on (`t|j|ident`: the use's own
  package peers on the name too) takes what resolves from chain[j], the first folder up that does not pass it on:
  the ident there, or for `t|j|-` (chain[j] holds none itself) the first folder above it that holds the name.
  Before, a `t|` decision counted as not known, so the use was placed once per answer tree A had for the user. On
  the verified pair's whole-repo bake A this reading matched tree A's peer uses in every folder it applies to: 1,526
  folders decided by `t|j|ident` alone and 412 by `t|j|-` alone, none differing.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @types/react: 8 peer uses whose ident is not known (@apollo/client
  3.14.1 in the new folders under `@atlassian/mpac-*` and `@post-office/shared-contracts`, each resolved by its
  parent's `t|1|@types/react@npm:18.3.27`)
- Verified pair: `f2450ba7fdbe -> a54ca5d84a28` (CI build 29611658, 2026-12-10, whole repo; AFM #595891's emcee
  bump moves the mpac packages).
- Added in: 57430b3b2.

#### `peer-new-folder-union`
- Why: an unchanged user in a folder new at B whose resolving uses give one peer ident and none (`-`: a parent that
  neither lists nor passes on the peer) takes that ident. The instances merge into the folder, and the bake records
  a peer use per ident across them, so the one without the peer adds none. Before, the two answers were placed as
  alternatives. On `f2450ba7fdbe`'s whole-repo bake this reading matched tree A's peer uses in every folder whose
  resolving uses gave exactly that mix (188 with `n|-1|-` and `t|j|-`, 124 with `n`, `t` and `t|j|-`, 79 with
  `t` and `t|j|-`).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: typescript: 7 peer uses whose ident is not known (and @types/node: 9
  on `bc1b749ed792 -> dc21ecd20109`: @inquirer/* under jira, reached by one @inquirer/prompts with `n|-1|-` and
  one with `t|2|-`)
- Verified pair: `1cf7107d02b3 -> 687faf56573c` (g0910-02+6h-whol, whole repo); it then stops later for another
  reason. Fires on 3 checked pairs that stay SAME (`f2450ba7fdbe -> a54ca5d84a28`, g1109-12+24h-whol,
  g1201-00+24h-jira).
- Added in: 50889892a.

#### `peer-spec-own-dependency`
- Why: a peer decision gives the use's target what the user depends on under the name (`n|j|ident`: the user lists
  the peer), or what chain[j] depends on (`t|j|...`: chain[j] is the first folder up that does not pass the peer on,
  and lists it). hoist.ts keeps every regular dependency resolving to the locator it was resolved to, so that use's
  ident is what the target's peer resolves to. Before, the ident was read from the folders holding the peer, which
  for the name being placed are still the ones before this placement: the new folders took tree A's ident.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @opentelemetry/sdk-trace-base@npm:1.23.0 in
  node_modules/@atlassian/micros-opentelemetry/node_modules/@opentelemetry/sdk-node/node_modules/@opentelemetry/sdk-trace-base:
  its peer uses of @opentelemetry/api (@opentelemetry/api@npm:1.9.0) do not follow the uses resolving there
  (@opentelemetry/api@npm:1.9.1). The root's @opentelemetry/api goes 1.9.0 -> 1.9.1, and the new folders under
  micros-opentelemetry took 1.9.0 while @opentelemetry/api itself was placed; Yarn's tree has 1.9.1 in all of them.
- Verified pair: `b1e0432e5f00 -> c69db0eb3475` (g0924-04+24h-whol, whole repo); with `peer-provider-pass-own` it then
  takes the fast path.
- Added in: the branch afm/delta70-peerident.

#### `peer-spec-own-dependency-new-folder`
- Why: `peer-spec-own-dependency` reads the deciding package's own use of the name in its folder. In a folder new at
  B whose uses of the name are not made yet (its package is placed under the name later in the same round), it reads
  the package's own dependency instead: a regular dependency resolves to one locator for every instance of a package
  (the lockfile entry; a changed package's from its templates).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @swc-node/register@npm:1.10.3 in
  node_modules/@post-office/message-maker-node/node_modules/@swc-node/register: its peer uses of @swc/core
  (@swc/core@npm:1.16.2) do not follow the uses resolving there (@swc/core@npm:1.7.26). message-maker-node 2.0.0 ->
  2.1.0 gets its own @atlassian/vindicated 2.3.4, which lists @swc/core 1.7.26; register's peer was read from the
  root's folder before vindicated's new folder had its uses.
- Verified pair: `2d4051466550 -> b0a9e80a2d9e` (g1026-00+12h-whol, with afm/delta70-ties).
- Added in: the branch afm/delta70-peerident.

#### `peer-use-lands-at-ph`
- Why: a use resolving to a folder whose target tree A's peer check passed further up (`ph`, kept at B), to a folder
  of the same ident there, has its instance merged into that folder, not this one: it gives this folder no peer use.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: babel-preset-current-node-syntax@npm:1.2.0 in
  store/node_modules/babel-preset-current-node-syntax: its peer uses of @babel/core (@babel/core@npm:7.24.9) do not
  follow the uses resolving there (@babel/core@npm:7.24.9, @babel/core@npm:7.29.7). jest-snapshot 29.7.0's use (its
  own @babel/core 7.29.7, `ph` the root) goes to the root's folder; store's keeps 7.24.9 only, at A and at B.
- Verified pair: `3dd0c115a3c9 -> c61ccae9a21d` (g0916-02+2h-whol, with afm/delta70-ties; it then stops on
  `stop-peer-identity-pass`, studio's jest-config workspace) and `b5a24a22a277 -> a8f777e0fe9a` (g1005-16+48h-whol,
  with afm/delta70-rounds and afm/delta70-ties: volt's @csstools/css-calc and css-color-parser; it then stops on
  family C, @storybook/react's react-dom).
- Added in: the branch afm/delta70-peerident.

#### `peer-use-merge-undone`
- Why: `peer-use-follows-merge` moves the peer use of a folder that goes into the folder its instances now land in.
  When that is decided while the folders are between moves (a changed package's folder of the user is not placed
  yet), the folder comes back in a later placement and its instances with it. The moved peer use then goes; the
  folder's own peer use comes back from the templates, as for any folder back at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @apollo/client@npm:3.14.1 in jira/node_modules/@apollo/client: its peer
  uses of graphql (graphql@npm:15.10.1, graphql@npm:16.12.0) do not follow the uses resolving there
  (graphql@npm:15.10.1). jira's @atlassian/emcee goes 21.121.10 -> 21.121.29; graphql was placed before
  @apollo/client, so emcee's own @apollo/client folder looked gone and its graphql 16.12.0 peer use moved to jira's.
- Verified pair: `5c1723246701 -> f58e46643ea2` (rnd-g1029-00+48h-whol, whole repo), with afm/delta70-walk
  (06e8329c4) on top: fast, SAME (37,117 folders, plan 427). On this branch alone the pair stops earlier (no longer
  resolves).
- Added in: the branch afm/delta70-peerident.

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

#### `peer-follows-new-user`
- Why: a package that lists a peer of its own dependency is where that peer comes from (Project.ts
  resolvePeerDependencies takes it from the parent). A use retargeted to it can land in the old target's folder,
  whose dependency's folders below keep tree A's peer uses. Where the old target depended on the same package and
  got the peer as another ident (tree A's uses), those peer uses are built again from the peer decisions of the uses
  resolving there, as for a changed provider (`peer-uses-rebuilt`), and checked once placement settles.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: stop-peer-uses-stale on @swc/jest 0.2.39 in
  node_modules/@storybook/test-runner/node_modules/@swc/jest (test-runner 0.17.0 -> 0.23.0 takes @swc/core 1.15.3;
  the peer use stayed 1.11.22). g0921-04+2h-whol `01e3301a5386 -> a1840ac4d76e`.
- Added in: the branch afm/delta70-peerident.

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

#### `merged-instance-dep-nested`
- Why: an unchanged user leaves a folder and merges into one it keeps, where its dependency resolves other peers.
  hoist.ts adds the merged node's references to the kept node and drops the merged node with what is still nested
  in it. A dependency nested in the merged-away folder goes with it, so the kept folder's dependency decides.
- Added for: avoiding the exact path
- Without it (expected): the pair stops on `stop-merged-instance-peers`.
- Verified pair: none. It fired on none of the 55 checked pairs.
- Added in: d3ea73861.

#### `merged-instance-dep-container-gone`
- Why: the same merge, with the merged-away instance's dependency hoisted into an ancestor container whose package
  goes or changes at B. The dependency goes with that package.
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers`.
- Verified pair: `737f12e759c2 -> c4b16f8bd12c` (0921-0248+1h-c45, `afm install post-office --delta`):
  `@swc-node/register` merges away; its `@swc-node/core` sat in a container whose package goes at B.
- Added in: d3ea73861.

#### `merged-instance-dep-kept`
- Why: the same merge, with the merged-away instance's dependency in a folder that stands at B and still holds that
  ident there (another use keeps it). Yarn keeps what the merged node had hoisted out of itself, and so does the
  delta.
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers`.
- Verified pair: `144ae9b2f2bb323b928ab0e6fbc02bf7f3303641 -> b8d001ae6b4eafef03d02b20d94dd4dd361b1724`
  (g1105-02+2h-jira, `afm install jira --delta`, `react-sweet-state` under `react-resource-router`), and
  `956d0d82cfc92629a389dd0b3558c72ff7d28e95 -> 0529e7d5a165a5fd5a9547d2ccb4184f96f1f517` (g1125-18+2h-town,
  `afm install townsquare --delta`, `rehackt` under `@apollo/client`). Both SAME with it, stop without it.
- Added in: d3ea73861.

#### `merged-instance-dep-below-merge`
- Why: the same merge, with the merged-away instance's dependency in a container between the user's folder and the
  container the user merges into, and that folder holds another ident or none at B. hoist.ts runs a container's pass
  before the passes of the containers below it, so the merge happens while the dependency is still nested in the
  merged node: it goes with it, and the delta's placement without that use stands.
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers` (`..., in <folder>, is not modelled`).
- Verified pair: `f2450ba7fdbec874fa57abd1912939e2a85e49fb -> c9d51244ed3c4cdc8549bf479b2235d078dc8b64` (whole repo,
  CI fallback of 2026-12): `pau/node_modules/@storybook/addon-docs` 9.1.20 merges into the root's, and
  `pau/node_modules/@storybook/csf-plugin` goes, as in Yarn's tree. SAME on the fast path with it (stacked on the
  peer-ident, unresolved-peer and inner-workspace walk branches, which clear the stops before it), stop without it.
  On this branch alone, SAME with it and stop without it: `956d0d82cfc92629a389dd0b3558c72ff7d28e95 ->
  0529e7d5a165a5fd5a9547d2ccb4184f96f1f517` (g1125-18+2h-jira, `afm install jira --delta`,
  `@graphql-typed-document-node/core` under `@apollo/client`) and `9737b79408770c80359eb7bb7671e7892b868bcc ->
  97905e7634239ef5374e870bf6e9a2f7a41b462a` (g1014-16+2h, whole repo, `insights/node_modules/@storybook/csf-plugin`).
- Added in: 2f04768bb.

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
  with the same peers, and only at the top level: in a nested folder the alias's self node can be decoupled before
  the folder beside it takes merges, so it keeps its own references and Yarn writes no copy there
  (0609-00+12h-c576: `platform/node_modules/react-intl-next`, one instance, `platform/node_modules/react-intl` many;
  that case stops on `stop-alias-self-copy`).
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: `79d7671ba817 -> bd0373a80910` (0917-0856+72h-c1602-kits, `afm install kitsune --delta`).
- Added in: f83292a9; top level only since 4060bda79.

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

#### `focus-class-changed-manifest-kept`
- Why: `wsAtA` only holds workspaces whose own manifest or lockfile entry changed. A workspace whose focus class
  changes because a product's `workspaces` list or the root's closure changed keeps both, so it was missing there even
  though tree A holds it. With a state record it is planned as a `focus-class-changed` manifest change.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: focus: platform/packages/growth/home-growth-module becomes cleared at B,
  and tree A has no record of it (about 7k CI installs, 13-15 Dec)
- Verified pair: `2696b7053bea -> 4ae6df6e681a` (`afm install studio --delta`; studio drops the workspace from its
  list).
- Added in: berry#60.

#### `focus-ws-self-reference-lost`
- Why: an installed workspace that becomes cleared gets focus-recursive's `selfReferences: false`, its only
  `installConfig` change. Yarn drops its link to itself and its own bins from its `node_modules/.bin`; the mirror of
  `focus-ws-self-reference-gained`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: platform/packages/growth/home-growth-module/package.json: installConfig
  changed
- Verified pair: `2696b7053bea -> 4ae6df6e681a` (`afm install studio --delta`), also SAME on confluence, jira,
  adminhub, rovo-extension (rovo-cursor-rings), post-office and a second studio pair.
- Added in: berry#60.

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
  changes during the plan, and the deciding name is placed again. Focused runs only at first; whole-repo runs
  watch too since 0eb7af3af (the id stays).
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (`node_modules/@atlassian/mpac-ui/node_modules/
  graphql-tag` missing: @apollo/client's use of it read `n|-1|-` for graphql while the client's peer use of graphql
  there was being rebuilt, and was not decided again)
- Verified pair: `f2450ba7fdbe -> a54ca5d84a28` (CI build 29611658, 2026-12-10, whole repo; with
  `peer-new-folder-passed-on`, which gets the pair past its stop). Earlier, turned off on 1 focused pair where it
  fires, the tree and plan came out the same (`811c52d707ae -> 4a72207a2517` (1028-0137+48h-c2878-litm,
  `afm install litmus --delta`)).
- Added in: 7d075ff52; whole repo in 0eb7af3af.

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
  (`stop-apply`).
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
- Narrowed (`peer-provider-pass-below`, `peer-provider-pass-own`): only a package whose peer's decider is the
  container, or one below it that could hold the container's node, stops; `55f13ca15ba6 -> 8b8d5ec8afe8` and
  `b1e0432e5f00 -> c69db0eb3475` no longer stop here.

#### `stop-peer-identity-pass`
- Why: tree A's peer check took a user's target past the nearest folder of the same ident (`ph` above it): hoist.ts
  compares peer nodes by identity (shared, or cloned when decoupled), which the folders do not show. A use of that
  user and target at B without the record (a folder new at B, or a changed user's template) may or may not get
  through the same way.
- Without it: byte diff: 17 folders on `99ecb759f253 -> fa9b56a629fd` (g1010-00+48h-whol, with `peer-use-lands-at-ph`):
  jest-snapshot 28.1.3 moves from @jest/expect to @jest/globals in confluence; the placer keeps
  babel-preset-current-node-syntax and the @babel/plugin-syntax-* below confluence's @babel/core 7.24.9
  (`confluence/node_modules/@jest/globals/node_modules/...` extra), where Yarn takes them to the root.
- Narrowed (`peer-identity-not-reached`): only where identity can matter, a folder up the chain above the folder
  holding the decider's node of some peer that holds the same ident at B.
- Failing pair: `99ecb759f253 -> fa9b56a629fd`.
- Added in: the branch afm/delta70-peerident.

#### `peer-identity-merges-below`
- Why: where node identity could let the target past a peer node that did not rise, the target still makes no
  folder of its own when the first folder of its name up the chain holds its ident at A and at B, no higher than
  that peer node: it merges into that folder whether identity lets it further up or not.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: stop-peer-identity-pass on @storybook/react 8.6.18 of the post-office
  workspace growth-starburst/common, which now lists @storybook/test (g1109-12+24h-whol `d47e9e11bc43 ->
  c0eb64c97773`, fast SAME on the stack); post-office holds both at A and B.
- Verified pair: `d47e9e11bc43 -> c0eb64c97773` on the run 2 combo: fast SAME.
- Added in: the branch afm/delta70-peerident.

#### `peer-identity-not-reached`
- Why: getNodeHoistInfo compares a decider's peer node with the hoisting root's only by object identity, and a node
  of another ident is never the same object. When no folder up the use's chain, above the one holding the decider's
  node of each peer, holds that same ident at B, identity cannot let the target past a peer node that did not rise:
  the check reads only where the peer nodes rose to, as the placer does. (In g1010-00 the root's @babel/core 7.29.7
  sits above jest-snapshot 28.1.3's own 7.29.7, below confluence's 7.24.9: still a stop.)
- Added for: avoiding the exact path
- Without it: falls back to the exact path: jest-snapshot 29.7.0 at node_modules/jest-runner/node_modules/jest-snapshot
  (loc-helpermod `945188ab03ff -> 673a174d5f47`, fast SAME on the stack) and new in post-office (g0921-04), both
  with @babel/core decided `n|2|` at the root.
- Verified pair: see the branch notes (regression and the 11 stop-peer-identity-pass pairs).
- Added in: the branch afm/delta70-peerident.

#### `peer-use-record-kept-kind`
- Why: a retargeted use that kept tree A's peer record and peer check (`ph`, peer-record-kept-on-retarget) can sit in
  a folder new at B. When the decision made again from the folders changes kind (`n|` against `t|`), the remade one
  reads passing on differently from the graph, as for an unchanged use: the uses give no answer for the folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: graphql-tag 2.12.7 in node_modules/graphql-tag: post-office's
  @apollo/client 3.13.9 (recorded `n|-1|-`, ph "") remade as `t|1|graphql@npm:16.12.0` (rw-6cc422, adminhub).
- Verified pair: see the branch notes.
- Added in: the branch afm/delta70-peerident.

#### `stop-peer-uses-stale`
- Why: once placement settles, the peer uses of a user in a folder new at B, or one whose resolving uses changed,
  must be what those uses' peer decisions give on the final folders. Tree A's peer uses stay where the instances
  that brought them went elsewhere, and a decision read before its peer's folders settled goes stale. It stops when
  the uses give a known ident that differs (none from every use is no answer: an instance from a path the uses
  do not show can bring the peer, as jest-config's optional @types/node at the root does on rs-10bac6).
- Without it: byte diff: 6 folders differ from a normal install on `7935999824ee -> 0186fab4876c` (g1130-12+48h,
  whole repo, with berry#66): confluence's @atlassian/emcee leaves the root's folder for its own, the root's keeps
  its peer use of @sentry/browser 6.19.7, and @sentry/* 7.120.3 stay nested under it; the new confluence emcee
  folder took a stale styled-components peer and nested @algolia/* and mpac-search.
- Failing pair: `7935999824ee -> 0186fab4876c` (with berry#66; on this branch alone it stops earlier).
- Added in: 8151457d2, narrowed in b69808786.
- Narrowed (`peer-use-stale-gone`): no stop when the stale idents are gone at B and nothing is nested in the folder.
- Narrowed (`peer-spec-own-dependency`, `peer-use-merge-undone`): `b1e0432e5f00 -> c69db0eb3475` and
  `5c1723246701 -> f58e46643ea2` (with afm/delta70-walk) no longer stop here.
- Narrowed (`peer-spec-own-dependency-new-folder`, `peer-use-lands-at-ph`): `2d4051466550 -> b0a9e80a2d9e`,
  `3dd0c115a3c9 -> c61ccae9a21d` (with afm/delta70-ties) and `b5a24a22a277 -> a8f777e0fe9a` (with afm/delta70-rounds
  and afm/delta70-ties) no longer stop here. `99ecb759f253 -> fa9b56a629fd` now stops on `stop-peer-identity-pass`
  (below it the layout differs).
- Narrowed: a resolving use tree A had as it is, whose decision made again changes kind (`n|` against `t|`), gives no
  answer. On `de356c225789 -> 7161cd485ecf` (adminhub) post-office's `@apollo/client` 3.14.1 is recorded `n|-1|-` for
  graphql, remade `t|1|graphql@npm:16.12.0`, and the root's graphql-tag stopped (`(15.10.1) do not follow ... (15.10.1,
  16.12.0)`) though the layout matches Yarn.

#### `stop-peer-count-follows-pick`
- Why: a container's pick of a name changes from tree A's ident at the same hoist priority, and a peer use counted
  for the new ident resolves through that container (no folder between has its own use of the name). Its ident is
  whatever the container holds, so the count follows the pick; Yarn's preference map counts the peer the instance's
  parent gives it in the input tree. Such a use stays counted for the new ident when every user of the package
  gives it that ident as its own dependency (`n|j|ident`; a user giving none makes no peer use); otherwise the
  planner stops only when the pick would lose (or lose the tie) with those users counted for tree A's ident instead.
  `89372113d53c -> 78fb1d949e55` (confluence) keeps its fast path this way: the root's @swc/core goes 1.16.2 ->
  1.16.30 and ts-node's users give it 1.16.30 or nothing.
- Without it: byte diff: `f2450ba7fdbe -> 7aeb34c498e9` (confluence, CI run 29636654): the root's react-router-dom
  4.3.1 and 5.3.4 tie at 14 users in Yarn's count (4.3.1 met first); the delta counted 13 against 14 (the bumped
  @atlassian/mpac-app-tile's peer use not placed yet), took 5.3.4, and then the root-level @atlassian/mpac-* peer
  uses followed it (14 against 18). 29 folders differed. Before the walk at B covered inner workspaces, the isarray
  tie at platform stopped this pair first.
- Failing pair: as above.
- Added in: the branch afm/delta-placement-tie.

#### `stop-alternatives-cap`
- Why: more than 16 combinations of peer uses whose ident is not known.
- Without it: the plan would have to try every combination; capped so it stays fast.
- Failing pair: none recorded.
- Hit on: `0d78211b9903 -> fa9b56a629fd` (1011-12+12h, `@babel/core`); `f2450ba7fdbe -> a54ca5d84a28` (CI build
  29611658, `@types/react`) until `peer-new-folder-passed-on`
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
- Why: what a changed package's peer resolves to cannot be told: a use resolving to the folder has no peer decision,
  or no use resolves to the folder and the uses at or below its host do not agree on the peer
  (`peer-from-uses-below`).
- Without it: byte diff if the guess places the peer elsewhere.
- Failing pair: `2696b7053bea -> 88cbe0c79d5d` (`afm install rovo-extension --delta`), before
  `peer-from-uses-below`.
- Added in: 25f3bb0d4 (W18)

#### `stop-peer-uses-not-settled`
- Why: a changed package's peer uses do not match its final folders.
- Without it: byte diff: the peer uses and the folders written disagree.
- Failing pair: none recorded.
- Added in: 25f3bb0d4 (W18)

#### `stop-merged-instance-peers`
- Why: an unchanged user leaves a folder and merges into one it keeps, where its dependency resolves other peers,
  and none of `merged-instance-dep-nested`, `-container-gone`, `-kept` or `-below-merge` tells what Yarn keeps of the
  merged-away instance's dependency: its folder stands at or above the container the user merges into but holds
  another ident or none at B (message ends `(the merged-away instance's <name>, in <folder>, is not modelled)`), or
  its folder chain is not known. At or above that container, the dependency may have been hoisted out before the
  merge (an earlier pass or round), so Yarn may keep it there.
- Without it: byte diff: what the root's pass hoisted out of the merged node is not kept.
- Failing pair: `0be06fa8ca4b -> eed74a64c218` (AFM master 2026-06-09 00:00 to 12:00 UTC, 576 commits; case
  0609-00+12h-c576). At B the root's `@storybook/react` 8.6.14 merges into platform's folder. Yarn keeps the
  peerless 8.6.14 packages the root's copy had hoisted at the root; the delta did not. On current code that pair
  now passes this stop (`merged-instance-dep-kept`, for `react-sweet-state`) and stops on `stop-alias-self-copy`.
- Hit on (folder holds another ident or none at B, at or above the merge container): `@babel/helper-module-transforms`,
  `eslint-config-airbnb-base`, `react-router`, `@csstools/css-calc` (2026-09 to 2026-12 sweep cases).
- No longer hit (whole repo, CI fallbacks of 2026-12): `2696b7053bea -> 20df6fc59fe8` (`jest-pnp-resolver`),
  `89372113d53c -> 78fb1d949e55` (`@rollup/pluginutils`), `f2450ba7fdbe -> e8ad0ce1a9a5` (`@storybook/addon-docs`),
  `f2450ba7fdbe -> c9d51244ed3c` (`@storybook/csf-plugin` under `pau`, through `-below-merge`); each stops on
  another rule after it on this branch alone.
- Added in: 94c0dec94 (#35); narrowed in d3ea73861 and 2f04768bb.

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
- Failing pair: none recorded.
- Added in: 079820982 (hc-history)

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
- Hit on: `0be06fa8ca4b -> eed74a64c218` (0609-00+12h-c576, nested `platform/node_modules/react-intl-next`, where
  the count and the folder beside it disagree)
- Added in: b0d016f81

#### `stop-alias-own-package`
- Why: a name would go into a folder of the same package under another name.
- Without it: byte diff: the delta's placement and Yarn's disagree on which alias holds it.
- Failing pair: none recorded.
- Added in: a185425d3 (W23-27)

### Writer

#### `stop-apply`
- Why: the writer refused: a package to fetch it cannot get, or a `.bin` order it cannot tell.
- Without it: byte diff in that folder or `.bin` link. A fetch failure runs a normal install, not the exact path:
  Yarn keeps a failed download for its URL for the rest of the process, so the exact path would fail on it too.
- Failing pair: none recorded.
- Hit on: `a068a735f8c7 -> 9ec6a3f0608c` (1019-12+3h, `.bin/npm-run-all`)
- Narrowed: binOrder.ts caps a folder new at B by the first folder that keeps the same locator (no `#`: no virtual
  instance or patch), since Yarn's locator map meets that locator there at the latest. Before, the cap was only the
  folder's own range, so a new provider below a new root folder had no upper bound. Pair:
  `2696b7053bea -> 8a97086b8bfb` confluence (CI 30152752, AFM #598344 adds mermaid): `.bin/json2csv` from
  `d3-dsv [478.5, Infinity], json2csv [4885, 4885]` to `d3-dsv [478.5, 4072]` (its `commander` 7.2.0 is in tree A at
  4072), so `json2csv` wins as in Yarn. Still stops for store on the same pair (`d3-dsv [262.5, 2778]` against
  `json2csv [2182, 2182]`): a new root folder's own place among the hoisted ones has no lower bound past the root's
  own dependencies without Yarn's hoist order at B.
- Widened (same change): a folder whose ident changes is placed like a new one, not at tree A's index. Its new
  locator is another hoister node, which the root may take at another point: on `9d1dc8742c7d -> 3342016e1cba`
  rovo-extension (g1205-14+48h-rovo) `node_modules/@playwright/test` (1.57.0 -> 1.62.1) goes from index 128 at A
  to 363 at B, so tree A's place gave `.bin/playwright` to `playwright` while Yarn links `@playwright/test` (a
  wrong link on the fast path, found by replaying the model on Yarn's tree B; it now stops).
- No longer hit on: `f2450ba7fdbe -> e8ad0ce1a9a5` (kitsune, CI run 29642641, AFM #600341): `no lockfile entry for
  storybook@patch:storybook@npm%3A9.1.20#~/.yarn/patches/…::version=9.1.20&hash=681e9f`. A patched package with
  peers keeps its whole patch reference in its ident (parseEntry); the lookup in `treeDelta.ts:entryOf` only knew
  the ident cut down to the patch selector, so an unchanged lockfile entry newly in the plan was not found. It now
  tries the resolution line as written first (27 such patched idents in that pair's trees, typescript, zod and
  watchpack among them).
- Added in: 02b00a54a (iteration 2)

#### `stop-other`
- Why: any other stop (a guard message no pattern above matches).
- Without it: n/a (a catch-all for the report).
- Failing pair: none recorded.
- Hit on: `b265428658d2 -> 094a343aa36a` (1002-00+6h, a core Yarn change before `stop-core-yarn-change` matched it)
- Added in: n/a

## Sources

- Rule-off checks: harness and per-pair results kept beside the AFM checkout (`.afm_local/delta-rules-ablation`),
  pairs picked from the runs below where each rule fired.
- Commit messages of the delta history (they name the failing pairs from 2026-12-02 on).
- CI byte checks: ci30sep (300 pairs, 2026-09-03 to 2026-10-02) and ci60par (600 pairs, October and November),
  with `NM_DELTA_RULES_OUT` on every pair.
- Local layout checks (layout180, compact90, the focused sweeps on the devbox and the investigation pairs).
