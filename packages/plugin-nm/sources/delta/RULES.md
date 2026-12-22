# `install --delta` rules: why each one exists

Every hand-written rule in [rules.ts](./rules.ts) (`RULES`) and every stop (`STOPS`), with the reason it was added
and an A -> B pair of commits that shows it. Add an entry here with every new rule or stop.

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
- Pairs: A and B are master commits of a large private monorepo (A is what the bake was made at, B what is
  checked out), mined from its history and CI runs. They are numbered here (`pair 3`) in place of their commits;
  the same number is the same pair throughout. "Focused on product-x" is a focused install of one of its
  products, which are named `product-a` to `product-q`; "whole repo" is a global install. Package names under
  `@internal/` stand in for the monorepo's own packages.
- **Sub-cases:** when the planner stops, the `NM_DELTA_JSON` report gives the stop's id as `stop` and a code for
  where or why it stopped as `stopSubcase` (see *Sub-case codes*).
- Commits: `e887863f` squashed 86 earlier commits; hashes before it are from the unsquashed history
  (`install-delta` and the `s2/*` branches).

## How the pairs were checked

On 2026-12-10, with the planner at 0579a2ed (before berry #35 and #36) plus a test-only switch (`NM_DELTA_RULES_OFF=<id>`, branch
`delta-rules-ablation`, never shipped) that skips one rule's decision. Each pair ran twice through the local
layout check (bake A and B, dry-run `install --delta A` in B, compare the planned folders with B's): once as is
and once with the rule off. The first run had to match a normal install; a rule counts as needed when the second
run differs (*byte diff*), stops (*avoiding the exact path*), or plans fewer builds or relinks than the first
(also *byte diff*: a build output or a `.bin` link the layout compare does not see).

- 94 of the 95 rules then had a switch; 42 of those still here have a verified pair (`tooling-inert`, also
  verified, went with #36's `deltaVersion` check). 33 fired on up to six checked pairs and changed nothing there:
  kept, but not shown needed. The other 18 did not fire on a pair that ran clean.
- The 4 rules from #35 (`peer-use-priority-at-b`, the writer and exact path rules) and the 4 workspace `.bin`
  rules from #43 are not checked yet on mined pairs (`ws-own-bin-shadow-left` only on the bin scenario harness).
- `ws-anonymous` has no switch: there is no generic path for a workspace without a name.
- Commits before the monorepo moved to native focus-recursive run with that change's `.yarnrc.yml`, as the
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
  (pair 1 (whole repo); pair 2 (whole
  repo)).
- Added in: a614f8021 (W11).

#### `pkgext-applied` (yarn-input)
- Why: Yarn applies `packageExtensions` to every package it resolves. A new or changed lockfile entry has to get
  the same extra dependencies, peers and peer meta before it is placed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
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
- Verified pair: pair 3 (focused on product-a).
- Added in: 87cf50135.

### Descriptors

#### `root-resolution-rewrite` (yarn-input)
- Why: a root `resolutions` entry rewrites a dependency's range before the lockfile lookup, in Yarn's
  `reduceDependency` order.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: semver@npm:^7.5.4 is not in the lockfile at HEAD
- Verified pair: pair 3 (focused on product-a).
- Added in: df581674a, 4574afe5f.

#### `singleton-workspace-range` (yarn-input)
- Why: the monorepo's focus-recursive singleton resolution turns a range for a singleton workspace into `workspace:^`.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/@internal/feature-encoding/node_modules/@internal/context` extra)
- Verified pair: pair 4 (focused on product-b).
- Added in: cb1bbff81.

#### `compat-patch-builtin` (yarn-input)
- Why: Yarn's plugin-compat wraps `typescript`, `resolve` and `fsevents` in a built-in `patch:` descriptor.
- Added for: byte diff
- Without it: wrong tree: 24 folders differ from a normal install (for example
  `product-c/dev-tooling/packages/refactoring/node_modules/@typescript-eslint/eslint-plugin` extra)
- Verified pair: pair 5 (focused on product-c).
- Added in: 4574afe5f.

#### `root-protocol-range` (yarn-input)
- Why: the monorepo's `root:` protocol reads the range from the product manifest, then the root manifest.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: react-sweet-state@root:* is not in the lockfile at HEAD
- Verified pair: pair 3 (focused on product-a).
- Added in: 4574afe5f.

#### `patch-bound-to-workspace`
- Why: a relative `patch:` range is keyed `::locator=<workspace that lists it>` in the lockfile.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-not-in-lockfile`).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 6 (focused on product-e)).
- Added in: f911a5888 (W13).

### Manifests and workspaces

#### `singleton-flip-reresolve`
- Why: when a workspace becomes or stops being a singleton, every use of its name resolves somewhere else.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (pair 7 (focused on product-d); pair 8 (focused on product-f)).
- Added in: cb1bbff81.

#### `root-resolutions-reresolve`
- Why: a changed root `resolutions` entry changes every use of that name, also where the lockfile diff does not
  show it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @parcel/source-map@npm:@atlaspack/source-map@3.3.9 no longer resolves
  but @parcel/transformer-sass@npm:2.0.0-canary.1718 still uses it
- Verified pair: pair 3 (focused on product-a).
- Added in: cb1bbff81, 76740b835 (W7).

#### `product-resolutions-reresolve`
- Why: a product manifest's `resolutions` entry decides what its `root:` users get.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. No checked pair fires it.
- Added in: f73b88a89.

#### `root-range-follow`
- Why: a workspace that uses a name through `root:` follows the root or product manifest's range. A change there
  changes the workspace's dependency without touching its manifest. This is the daily translations bump case.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/i18n-agent-components@npm:2.305.0
  no longer resolves but @internal/agent-components$wsroot$@workspace:product-d/packages/agents/a
- Verified pair: pair 3 (focused on product-a).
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
  `node_modules/@internal/scanner`, so its `.bin` links stay as at A
- Verified pair: pair 7 (focused on product-d).
- Added in: 2a543b12e (W6b).

#### `bin-clash-subtree-changed`
- Why: when two packages provide the same `.bin` name, Yarn links the one whose folder it creates last. Folders new
  below one provider change that order.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 7 (focused on product-d); pair 7 (focused on product-d)).
- Earlier failure (not checked on current code): pair 9 (product-g).
  Folders new below `node_modules/oas-resolver` made Yarn link root `.bin/resolve` to `resolve`; `--delta` kept
  tree A's `oas-resolver` link.
- Added in: 2613c457.

#### `dependencies-meta-built-changed`
- Why: a root `dependenciesMeta` `built` or `unplugged` flag changed. Packages that become built are built in every
  folder, as Yarn does. Before this, any such edit fell back.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back.
- Verified pair: none. Turned off on 3 pairs where it fires, the tree and plan came out the same each time
  (pair 10 (focused on product-g); pair 10 (focused on product-g)).
- Added in: 666c657c1, f911a5888 (W13).

#### `ws-removed`
- Why: a workspace removed, moved away or renamed takes its dependency uses with it.
- Added for: byte diff
- Without it: wrong tree: 2 folders differ from a normal install (for example
  `node_modules/@internal/health-page` extra)
- Verified pair: pair 3 (focused on product-a).
- Added in: cb1bbff81.

#### `ws-added`
- Why: an added, moved-in or renamed workspace gets a container under its parent workspace and a use per
  dependency.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/@internal/health` missing)
- Verified pair: pair 3 (focused on product-a).
- Added in: cb1bbff81.

#### `ws-moved-keeps-name`
- Why: a moved workspace that keeps its name makes every use of it resolve to the new folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches $wsroot$ as
  $wsroot$@workspace:product-a/packages/pages/health-page, which neither tree A nor the
  lockfile changes describe
- Verified pair: pair 3 (focused on product-a).
- Added in: cb1bbff81.

#### `ws-added-peer-order` (yarn-input)
- Why: Yarn resolves a dependency's peer from the workspace's own dependency of that name, wherever the manifest
  lists it. The added-workspace loop decided each dependency's peers as it added it, so a peer listed later came
  out as not listed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Earlier failure (not checked on current code): pair 11.
  `product-e-server` moves to `product-e/next/packages`; its `connected-react-router` rose to the root
  past its peer `history` 4.7.2, where Yarn keeps it in `product-e`.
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
- Without it: falls back to the exact path: @visx/react-spring: tie at product-d between
  @visx/react-spring@npm:2.10.0 and @visx/react-spring@npm:1.7.0: the root's folder of @visx/react-spring,
  @visx/xychart-next, r
- Verified pair: pair 12 (focused on product-d).
- Added in: a535d9edd.

#### `peer-self-held` (yarn-input)
- Why: the bake counts a package's own node as holding its name (`webpack` under the `webpack-5` alias). A peer
  re-decided at B looked only at folders.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): pair 13.
  `terser-webpack-plugin` 5 under product-i's `webpack-5` saw webpack 4, lost its peer block and won product-i's tie
  against 1.4.5.
- Added in: 1327b596.

#### `peer-unprovided-not-passed`
- Why: a declared peer that nobody provides to the user is not passed on. `peerSpecFor` treated every declared peer
  as passed on.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Earlier failure (not checked on current code): pair 14. An unchanged
  `@storybook/core` 6.5 in product-a got its `builder-webpack5` peer decided at product-a, and `core-server` 6.5 plus
  about 65 folders were nested in product-a.
- Added in: 5ae9a79c8.

#### `peer-unprovided-new-folder`
- Why: `peer-unprovided-not-passed` reads tree A's peer uses, so it only covers a user in a folder tree A had.
  Where the user sits in a folder only B has, Yarn's node there gets the peer as a dependency only from a user that
  gives it one. When every regular use that resolves to the folder neither lists the peer nor passes it on, the
  peer is not passed on.
- Added for: byte diff.
- Without it: wrong tree on pair 15 (product-f). storybook 8.6.18 moves to
  `product-d/node_modules` for `@internal/storybook-addon`, which does not list prettier. The planner
  took storybook as passing prettier on to `@storybook/core`, decided at product-d (prettier 3.9.10, the root has
  3.6.2), and nested `@storybook/core` in product-d. Yarn hoists it to the root.
- Verified pair: pair 15 (focused on product-f).
- Added in: this change.

#### `retarget-peer-use`
- Why: when a descriptor resolves somewhere else, the peer uses of it must take what their provider now resolves.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 7 (focused on product-d)).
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
  (pair 4 (focused on product-b); pair 4 (focused on product-b)).
- Added in: 10bb69e15 (W5b).

#### `implicit-types-peers` (yarn-input)
- Why: Yarn adds an optional `@types/<peer>` peer for every peer a package declares. A new package needs them in
  the walk at B.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out 2 builds a normal install runs
  (`@sentry/cli`, `lmdb`)
- Verified pair: pair 3 (focused on product-a).
- Added in: 25f3bb0d4 (W18).

### Walk order and ties

#### `walk-known-ident-new-alias`
- Why: an alias moving to a package tree A holds under another name (wrap-ansi-cjs to wrap-ansi
  7.0.0::__archiveUrl, held as wrap-ansi) makes that package new to the alias, so the planner gives it uses from
  its entry at B. B's walk graph kept tree A's keys of that ident with A's edges, and the alias's new key copied
  them: one edge still targeted the plain string-width 4.2.3 that B renames to ::__archiveUrl, and Yarn's users of
  emoji-regex 8.0.0 counted one too many, flipping the root pick.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-walk-known-ident-new-alias-1`; a focused mined pair).
- Verified pair: scenario `sc-walk-known-ident-new-alias-1`.

#### `walk-peer-entry-at-b`
- Why: the walk record keeps, per key, only the peers some instance of it resolved in tree A. A package whose every
  instance had a peer unprovided (apollo-cache-inmemory under a workspace without graphql) had no entry for it, so
  when a parent gains the name at B (the workspace adds graphql), walkFirst resolved nothing there and Yarn's users
  of graphql at the root missed that peer use: B's root kept graphql 16 where Yarn's count (one more peer
  dependent each for apollo-cache-inmemory and apollo-link-http) picks 15. B's walk graph now adds the entry to the
  regular children of every key B edits or adds that declare the gained name as a peer (their lockfile entry at
  B, implicit `@types` peers included), and on through those children.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-walk-peer-entry-at-b-1`; a focused mined pair where the root's graphql
  flipped and another product's Apollo copies went missing).
- Verified pair: scenario `sc-walk-peer-entry-at-b-1`.

#### `root-walk-at-b`
- Why: when two versions tie for the root, Yarn takes the one its first-round walk meets first. A change to the
  walk's inputs can change that order, so the walk is simulated at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: fetch-mock: tie at  between
  fetch-mock@patch:fetch-mock@npm%3A8.3.2#~/.yarn/patches/fetch-mock-npm-8.3.2-685b3a2081.patch::version=8.3.2&hash=e850b3
  and fetch-mock@npm:9.
- Verified pair: pair 3 (focused on product-a).
- Added in: baff0a4c5 (W17).

#### `root-users-at-b`
- Why: Yarn's preference map at the root counts, for each `name@ident`, the idents of the nodes that depend on it and
  of those whose peer resolves to it in the input tree (the peer the instance's parent gives it). The placer's own
  count reads its uses, and a peer use's ident follows the folder it resolves through, so a root pick that changes
  makes its own count. walk.ts walkFirst counts each key's users on B's walk graph (tree A's when nothing the walk
  reads changes: the bake's `pref` counts); the root's order, its tie checks and tree A's placement use those counts.
  The bake checks walkFirst's counts against Yarn's for every name with two idents or more and lists the names it gets
  wrong (`usersCheck.wrongNames`: a key whose instances resolve other peers, of which the walk record keeps one; 3 to
  8 keys per monorepo bake, `@types/eslint`, `@types/react-dom`, the TypeScript builtin patch); those keep the use
  counts and `stop-peer-count-follows-pick`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: react-router-dom: <root> goes from react-router-dom 4.3.1 to 5.3.4, and
  the peer use of ... resolves through <root>: its ident follows the pick.
- Verified pairs: pair 16 (product-e, react-router-dom) and
  pair 15 (product-f, storybook 8.6.18 -> patched 9.1.20), both fast and SAME.
- Added in: the branch delta70-ties.

#### `peer-dependent-edge-reseed`
- Why: buildPreferenceMap counts a package whose peer resolves to `name@ident` as one of its users. A user whose
  ident stays and moves its dependency from an ident with peers to one without (w1's jqx 1.1.0, which peers on pvx, to
  1.0.0) takes a peer dependent away from what its folder gave the peer (pvx 1.0.0), which can break a root tie. Nothing
  placed pvx again, so tree A's root pick stood. The peers of the old and new target are placed again.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-peer-dependent-edge-reseed-1`; random fixture sweep case r1-77).
- Verified pair: scenario `sc-peer-dependent-edge-reseed-1`.

#### `root-tie-flip-reseed`
- Why: a root tie of a name nothing else touches can flip in the walk at B. The name has to be placed again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 3 (focused on product-a)).
- Added in: baff0a4c5 (W17).

#### `tie-window-new-ident`
- Why: a version new at B has no place in tree A's walk record. It takes the window its first user's walk gives it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: undici-types: tie at product-g between undici-types@npm:6.21.0 and
  undici-types@npm:8.9.0: rule tie-window-new-ident off
- Verified pair: pair 10 (focused on product-g).
- Added in: 87cf50135. A later fix for a dependency Yarn had hoisted above the workspace: 3c76a1fd3 (reverse pair 17,
  `human-signals` took the product-a tie).

#### `root-walk-prefix-kept`
- Why: with the bake's walk record not usable, every root tie kept tree A's order although workspace edges changed.
  Yarn's walk at B equals tree A's up to the first changed key, so only ties after it can flip.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Its earlier failing pair no longer fires it on current code.
- Earlier failure (not checked on current code): pair 18 (a
  package-only B). `human-signals` 2.1.0 kept the root where Yarn's walk at B puts 8.0.0 first.
- Added in: 0e5a4b0f8 (with `stop-walk-record-unusable`).

#### `workspace-self-entry-first`
- Why: walkAtB put a dependency a workspace adds at B after index 0, taking index 0 to be the workspace's self entry.
  A workspace's list need not start with one: a workspace new to the focus had its list at A cleared by
  focus-recursive (no self entry, `selfReferences: false`), and its self link at B is a regular use (hoist.ts's
  isSelfReference compares `name$wsroot$` with `name@workspace:`), so it landed in descriptor order. Yarn's
  buildPackageTree has the self entry first, then the dependencies in descriptor order. The order feeds walkFirst,
  firstB, the placer's root tie order and nestedB, so the fast path could pick a wrong tie winner.
- Added for: wrong tree (from the replay agent's walk comparison)
- Without it: wrong root tie order. On pair 19 (product-h) `@internal/ui-kit$wsroot$` had
  `@internal/comment` at 0 and its self entry at 76, against Yarn's self at 0 and `@internal/comment` at 17.
- Verified pair: none with a layout change on this branch. pair 19 (focused on product-h) takes it for 6 names but
  stops at `stop-history-region` with and without it. On the 97-pair check it fires on 15 fast pairs, all SAME with
  and without it.
- Added in: the branch delta-fallback-stack (berry#70).

#### `nested-walk-at-b`
- Why: a tie below the root that tree A's recorded walk cannot order is ordered by a simulated walk at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @graphql-tools/schema: tie at product-c/node_modules/@internal/market-utils
  between @graphql-tools/schema@npm:10.1.0 and @graphql-tools/schema@npm:7.1.5 without Yarn's walk ord
- Verified pair: pair 20 (whole repo).
- At a workspace with inner workspaces (product-e, product-d), each inner workspace is walked at its own folder
  (hoist.ts never hoists a workspace) and the walk resolves from it through the workspace's own record; a workspace
  link with no folder is a leaf; a dependency with peers inside the container whose ident the nearest holder above
  also has, and whose peers the round above took, was merged there in that round and is not walked (product-h); for
  the name being placed, a holder above with another ident did not take it (ported from berry#23). The bake's nested
  walk check records the workspace folders it got right (`wsRight`), and when it gets any wrong the walk at B stays
  off only at the others. Bakes since delta70-ties also list the workspaces it got wrong (`wsWrongAt`), and the walk
  at B stays off only at those: a workspace with no walk to check at A (everything it lists hoisted above it) is
  walked as when the check got every workspace right. On pair 21 and pair 22 (product-c, entities at
  product-c/src/packages/queue-fields, which gets a folder only at B) the product-c bake gets product-d wrong
  (react-resource-router-next: hub-common's instance stays at product-d beside the root's), which kept the walk off at
  queue-fields too. Without this every tie at such a workspace stopped: is-unicode-supported: tie at product-e between
  is-unicode-supported@npm:2.1.0 and is-unicode-supported@npm:1.3.0: the root's folder of is-unicode-supported
  changes, and with it what the root's pass leaves inside the workspace product-e, a walk tree A never had. Verified
  pairs: pair 23 (product-e) and pair 24 (whole repo, isarray at product-d), both fast and SAME.
- Added in: cb05eeade; inner workspaces in the branch delta-placement-tie.
- Since delta70-ties:
  - The bake's walk record lists every peer any virtual instance of a key resolves, in the instances' merged order
    (it used to keep one instance's entries per key). hoist.ts keeps nodes per instance, so an instance whose parent
    gives it a peer the root cannot take stays below; with one instance's entries the walk took it as merged above.
  - walkNested walks the dependencies a shadowed node keeps in its own folder: a frame met in place outside the
    container, whose node the layout keeps at a folder the walk passes, is not taken as hoisted above.
  - On pair 25 (focused on product-c) the product-c bake got product-d wrong
    (react-resource-router-next: hub-common's instance with history 4.10.1; universalify under fs-extra
    11.4.1, shadowed under zx), so it stopped: universalify: tie at product-d between universalify@npm:0.1.2 and
    universalify@npm:0.2.0: the root's folder of universalify changes, and with it what the root's pass leaves
    inside the workspace product-d, a walk tree A never had. The bake's users check goes from 8 wrong keys to 0 and
    its nested check from 1 wrong workspace to 0; the pair takes the fast path.
  - A tie the recorded walk orders, at a container whose recorded walk is stale (`workspace-walk-stale`), takes the
    walk at B's order instead of stopping. Without it pair 26 (whole repo) stops:
    isarray: tie at product-m between isarray@npm:1.0.0 and isarray@npm:0.0.1: the root's folder of
    @storybook/core-common changes, and with it what the root's pass leaves inside the workspace product-m, a walk
    tree A never had. The next tie there, @swc/core-darwin-arm64 at product-h, is ordered the same way (the tie
    logic does not read the platform; on Linux x64 glibc @swc/core-linux-x64-gnu is the package in its place).
  - The check after placement (`Yarn's walk at B ... changes once placement settles`) only checks the orders a
    name's latest placement used: an order from an earlier round, for a tie the name no longer has, is dropped.
    Without it pair 27 (whole repo, with delta70-walk 3dade5e69) stops:
    @graphql-tools/utils: Yarn's walk at B from product-c/node_modules/@internal/market-utils, which ordered its tie,
    changes once placement settles.
  - Walks are cached per container and name placed until a name they read moves (pair 28, whole repo: 211 walks, 52 s,
    down to 105 walks, 21 s; same plan).

#### `nested-walk-changed-keeps`
- Why: a folder that holds another package at B makes its recorded walk unreliable, but only for keys the change
  can reach. The rest of the record still orders ties.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/io-ts-helpers: tie at
  node_modules/@internal/shared-contracts between @internal/io-ts-helpers@npm:0.4.0 and
  @internal/io-ts-helpers@npm:0.3.4: rule nested
- Verified pair: pair 29 (whole repo).
- Added in: 5c6ebf37f (W16), f831319e3 (W16b).

### Hoisting history (tree A's later rounds)

#### `recorded-refusal`
- Why: Yarn's last hoisting round refuses some moves (a dependency would resolve to another version). The final
  tree does not show them, so the bake records them and the placer refuses them again.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `node_modules/posthtml-insert-at/node_modules/dom-serializer/node_modules/domelementtype` missing)
- Verified pair: pair 4 (focused on product-b).
- Added in: 9bfcf1b5c. A later fix for retargets: b6b206853 (`@whatwg-node/fetch` 0.10.8 -> 0.10.13).

#### `rename-keeps-refusal`
- Why: a version bump that renames an ident everywhere (same dependencies and peers, new ident new to the tree)
  dropped the use's refusals with the old ident.
- Added for: byte diff
- Without it: wrong tree: 3 folders differ from a normal install (for example `product-d/node_modules/acorn`
  missing)
- Verified pair: pair 30 (focused on product-h).
- Added in: ac8296f5.

#### `stale-shadow-refusal-dropped`
- Why: a recorded shadow refusal whose shadowing folder is gone at B no longer holds. The name is placed again.
- Added for: byte diff
- Without it: wrong tree: 3 folders differ from a normal install (for example
  `node_modules/@internal/policy-client/node_modules/@internal/build-tool/node_modules/@oxc-resolver/binding-darwin-arm64`
  extra)
- Verified pair: pair 5 (focused on product-c).
- Added in: fb4f42359 (W10).

#### `round-one-move`
- Why: a refusal at a container that came from a later round's shadow does not hold in Yarn's first round. The use
  moves there, as in round one.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `product-h/teams/hub/common/node_modules/uuid` missing)
- Verified pair: pair 31 (focused on product-g).
- Added in: before the rule register (squashed into e887863f).

#### `round-one-shut`
- Why: `round-one-move` read tree A's final chain only. In round one the user still hangs below the packages it was
  later hoisted out of, so a root refusal holds when every first-round path inside the host is shadowed.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `node_modules/react-svg-core/node_modules/css-tree` missing)
- Verified pair: pair 32 (whole repo).
- Added in: 391b16469.

#### `round-one-route-to-root`
- Why: a new path inside a host can take a held-back dependency to the root in Yarn's first round. Its root refusal
  goes.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: ansi-escapes: jest-watcher@npm:30.5.1 at product-c/node_modules/jest-watcher
  was refused <root> in tree A's last round, and the users of jest-watcher@npm:30.5.1 below product-c cha
- Verified pair: pair 33 (whole repo).
- Added in: da5654e83 (hc-jest5).

#### `self-reference-retarget`
- Why: a package that depends on its own name (sf 1.0.0 -> sf ^1.0.0) holds no folder for it while the range
  resolves to itself, and tree A records no use for it (hoist.ts drops the self edge). When the descriptor
  retargets to another version Yarn nests that version under the package; the planner saw no use to retarget.
  The new use is placed like any other (today the placer leaves it unresolved, so the exact path stands in).
- Added for: byte diff
- Without it: wrong tree (scenario `kill-self-ref-retarget-1`: Yarn nests packages/w/node_modules/sf/node_modules/sf).
- Verified pair: scenario `kill-self-ref-retarget-1`.

#### `dependency-is-peer`
- Why: a package that lists a name both as a dependency and as a peer (pu-hooks 2.0.0: no-deps 2.0.0 and peer
  no-deps *) gets the peer in Yarn's virtual package; the regular dependency is never installed. The planner
  placed both and nested the dependency under the package. That holds only where a parent gives the peer: where none
  does, Yarn drops the peer and keeps the dependency (Project.ts, peer-with-default), which `stop-peer-with-default`
  stops on.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-peer-uses-not-settled-1`).
- Verified pair: scenario `sc-peer-uses-not-settled-1`; `sc-peer-default-changed-package-1-near` (the peer given).

#### `round-one-path-closed`
- Why: the reverse of `round-one-route-to-root`. Tree A's first round took a use to the root along a path inside its
  host; at B that path is shadowed (the folder's users below the host change) and no unshadowed one is left, so
  Yarn's first round refuses it the root. Without a recorded refusal the planner kept it at the root.
- Added for: byte diff
- Without it: wrong tree (scenario `mined-diff-round-one-path-closed`; a whole-repo mined pair bumping a shared
  dependency of jest-watcher's users).
- Verified pair: scenario `mined-diff-round-one-path-closed` (and its `-near`, which keeps an unshadowed path and
  stays as is).

#### `peer-unprovided-changed-package`
- Why: a changed package has no peer uses from tree A, so `unprovidedPeer` skipped it and the peer decision read
  the first folder up that does not pass the peer on. Yarn's instance takes the peer from its users: when every
  regular use resolving to the folder neither lists the peer nor passes it on (a workspace hoisted the package into
  its product folder and has no `@types/eslint`), the instance has none, whatever that folder holds.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-peer-unprovided-changed-package-1`; a whole-repo mined pair bumping
  typescript-eslint, where product-i kept its own type-utils copy for the implicit @types/eslint peer).
- Verified pair: scenario `sc-peer-unprovided-changed-package-1` (and its `-near`, where the workspace lists the
  peer and the copy stays).

#### `round-one-closed-copy-merges`
- Why: `round-one-path-closed`'s refusal is Yarn's first round, not its last. When the host's own pass then takes the
  use's ident (j's w0, w1 and watcher outnumber the esc 7 users) and nothing between that copy and the root holds
  another ident, Yarn's next round merges the copy into the root's folder, so the refusal is dropped and the name
  placed again. Where the host takes another ident (`mined-diff-round-one-path-closed`: j takes esc 7) the copy stays.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-round-one-closed-copy-merges-1`; the whole-repo mined pair behind
  `mined-diff-round-one-path-closed`, where product-c's jest-watcher kept a string-length 4.0.2 copy Yarn merges into
  the root).
- Verified pair: scenario `sc-round-one-closed-copy-merges-1`.

#### `root-freed-path-shut`
- Why: tree A records no root refusal for a use while the root holds another ident of the name. When that ident
  goes at B, Yarn's first round still cannot take the use to the root if every path inside its host is shadowed
  (csso 1.0.0's ct 1.1.3 under svgo 1.0.0, which holds ct alpha), so the root goes to the next ident. The planner
  had no refusal and gave the root to the shadowed use's ident on the tie.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-round-one-shut-1`).
- Verified pair: scenario `sc-round-one-shut-1` (and its `-near`, where the use keeps an open path).

#### `derived-refusal-own-copy`
- Why: a derived shadow refusal below the root ended when the container already held the use's ident. That read
  this name's own last placement: once the placer kept the container's copy (drun's drk 1.0.1), the next pass
  derived no refusal, the copy went, and the refusal came back, so placement never settled or settled on the merged
  copy. Only a copy tree A had at the container ends the derivation now; a copy new at B is the placer's to decide
  (`derived-refusal-copy-kept` / `-merged`).
- Added for: byte diff
- Without it: wrong tree (scenario `mined-diff-later-round-merge`: Yarn writes
  drun/node_modules/drk and drd, --delta neither).
- Verified pair: scenario `mined-diff-later-round-merge`.

#### `root-other-path-shut`
- Why: `root-freed-path-shut` when the root's ident at A keeps users at B: the root pick flips to the use's ident (more
  users of @wry/trie 0.4.3 join, 0.5.0 stays nested), and a use under a package that holds the other ident
  (optimism 0.18.0 under @apollo/client, which holds 0.5.0) still cannot reach the root in Yarn's first round. Tree A
  recorded no refusal (the root held 0.5.0), so the planner let optimism take the root's 0.4.3 and nested apollo's
  0.5.0; Yarn's host pass takes 0.5.0 and nests optimism's 0.4.3.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-root-other-path-shut-1`; a focused mined pair under a package new to the focus).
- Verified pair: scenario `sc-root-other-path-shut-1`.

#### `root-other-shut-copy-merges`
- Why: `round-one-closed-copy-merges` for `root-other-path-shut` and `root-freed-path-shut`, whose refusal is also
  Yarn's first round only. When the host's own pass then takes the use's ident, which the root now holds (h depends on
  lgx 2.0.0 itself; kmx 1.0.0's only first-round path to it runs through scx 1.0.0, which holds lgx 3.0.0), and
  nothing between that copy and the root holds another ident, Yarn's next round merges the copy into the root's
  folder. Where the host takes another ident (`sc-root-other-path-shut-1`: gc takes tr 0.5.0) the copy stays.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-root-other-path-shut-host-merges-1`; a focused mined pair where a product
  workspace kept a copy of the root's new ident that Yarn merges into the root).
- Verified pair: scenarios `sc-root-other-path-shut-host-merges-1` and `sc-root-freed-path-shut-host-merges-1` (the root's
  ident at A frees at B).

#### `round-one-path-peer-copy`
- Why: the first-round path search drops a path through a package the root holds by ident, but a copy that stays
  nested although the root holds its ident is another peer instance (@apollo/client 3.14.1 under
  @internal/graphql-client, a different virtual from the root's). Yarn's first round climbs through it, so the
  path is open: optimism 0.18.0's @wry/context 0.7.4 reaches the root once the root pick flips to 0.7.4.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-round-one-path-peer-copy-1`; `root-other-path-shut` refuses the root and the
  host keeps its own copy).
- Verified pair: scenario `sc-round-one-path-peer-copy-1`.

#### `later-round-merge-dependency-into-folder`
- Why: `laterRoundMerge` reads the other names' folders as placed, but the copy's own dependencies are placed after
  it. A dependency with no folder between the copy and T looked nested in the copy; in Yarn the copy's folder F
  takes it in its own pass when F's slot is free (drun's copy of drk 1.0.1 hoists drd 1.0.0 into drun), and the
  later round's previously hoisted dependency mismatch check keeps the copy at F because T offers another ident.
- Added for: byte diff (with `derived-refusal-own-copy`, which keeps the answer once the copy's dependencies are
  placed)
- Without it: wrong tree (scenario `mined-diff-later-round-merge`).
- Verified pair: scenario `mined-diff-later-round-merge`.

#### `later-round-merge-unprovided-peers`
- Why: `laterRoundMerge` treated any dependency with peers that the copy hoisted out as "not known" (it may stay in
  the copy's folder for its peers). A peer no folder from the copy up provides (drd 1.0.0's optional drq) cannot hold
  it, so the previously hoisted dependency mismatch decides: the copy stays.
- Added for: avoiding the exact path (placer-derived-refusal-took-ident) with `derived-refusal-own-copy`
- Without it: exact path on `mined-diff-later-round-merge`.
- Verified pair: scenario `mined-diff-later-round-merge`.

#### `round-one-reseed`
- Why: when a folder comes or goes inside a host under the root, its packages' root-refused dependencies are placed
  again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 2 pairs where it fires, the tree and plan came out the same each time
  (pair 29 (whole repo); pair 34 (whole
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
  product-e-server (product-e's own eslint-plugin-import 2.32.0 goes, the server's stays at the root).
- Verified pair: pair 35 (product-e) with
  `peer-provider-pass-one-ident`.
- Added in: the branch delta70-peerident.

#### `peer-record-kept-on-move`
- Why: when a peer name's folders move, every use below a moved folder lost its peer-check record. It stands when
  every folder the check compares resolves the peer from the same folder at A and at B.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 36 (focused on product-d)).
- Earlier failure (not checked on current code): pair 37 (also with B 12 hours later, and one more pair). Root's
  `@typescript-eslint/parser` 8.67.0 -> 8.69.0 dropped it for `eslint-module-utils` under product-i's
  `eslint-plugin-import`.
- Added in: 8b092a72e.

#### `peer-record-other-ident`
- Why: a compared folder that changes ident, but holds another ident than the peer's source at A and at B, is
  another node on both sides. The comparison comes out as at A.
- Added for: byte diff
- Without it: wrong tree: 8 folders differ from a normal install (for example
  `product-e/node_modules/ajv-keywords` extra)
- Verified pair: pair 38 (whole repo).
- Added in: f9f9f107.

#### `peer-record-kept-on-retarget`
- Why: a retargeted use (same descriptor, new version) lost its peer-check record even when its peer names and
  decisions did not change. The check never reads the target's version.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Earlier failure (not checked on current code): pair 38.
  `@babel/plugin-transform-optional-chaining` 7.28.6 -> 7.29.7 nested under product-e's and product-b's `jscodeshift`.
- Added in: f9f9f107.


#### `peer-record-kept-same-peers`
- Why: a retargeted use whose peer names stay keeps tree A's peer decisions and peer-check record, as an unchanged
  use does. At that point the folder chain and the peers' hosts are tree A's, so a decision made again that differs
  from the record differs only because the bake records the decision of the first node merged into the folder and
  hoist.ts checks a shared node along the first path it walks. Not for a changed user, a workspace user whose
  manifest changed, or a chain through a new folder.
- Added for: avoiding the exact path (`stop-peer-check-passed-above`)
- Without it: falls back to the exact path: graphql-tag: peer check of @apollo/client@npm:3.13.9 at
  product-h/node_modules/@apollo/client (graphql): tree A's passed up to <root>, above product-h that B's peer
  decisions name.
- Verified pair: pair 39 (focused on product-a): passes this stop, next
  stop is another family's (`@swc/core` root pick).
- Added in: delta70-walk.

#### `peer-decider-above-move`
- Why: a package with a peer on a moved name was decided again only when its own folder sat below the moved folder.
  One hoisted above it still has users below it that decide the peer through it.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 2 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 4 (focused on product-b)).
- Earlier failure (not checked on current code): pair 40. `@internal/logging-tracing` and `zipkin-transport-http` went
  to the root; Yarn keeps them under `@internal/koa-logging-tracing`.
- Added in: ee127fe4c.

#### `workspace-walk-stale`
- Why: Yarn walks a container after the passes of every hoisting root above it. When an ancestor's folder of a name
  changes, the container's recorded walk can meet a subtree at another point. This holds for any container, not only
  workspaces.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): pair 41. Root `@formatjs/intl` 2.10.15 -> 3.1.8;
  `@formatjs/icu-skeleton-parser` landed under `@formatjs/intl`, Yarn puts it under
  `@formatjs/icu-messageformat-parser`.
- Widened for peer users: a package inside the workspace whose peer resolves to the moved folder goes or stays with
  it, so the walk past its position is stale too. pair 42 (focused on product-e): the root's @typescript-eslint/parser
  goes 8.69.0 -> 7.18.0, product-e's eslint-plugin-import 2.32.0 leaves with it and the walk no longer meets its
  brace-expansion 1.1.21 at 82; without the widening the tie at product-e takes 1.1.21 (5 folders differ,
  `product-e/node_modules/brace-expansion` 1.1.21 vs Yarn's 5.0.9). With it, and with the ties branch's stale-tie
  order (c3c28e178), the plan is the same as Yarn's when `stop-peer-provider-pass` is switched off; with that stop the
  pair still falls back.
- Added in: f3288a106. Widened in: the branch delta70-rounds. Any container below a changing ancestor: 137a9e75 (pair
  43: root `@storybook/core-common` 8.6.14 -> 6.5.16; `commander` under `@storybook/{builder,manager}-webpack4` was
  2.20.3, Yarn has 4.1.1).

#### `use-back-after-gap`
- Why: an unchanged package can leave its only folder for one round and come back. Its dependencies placed in that
  round dropped its uses and never got them back.
- Added for: byte diff
- Without it: wrong tree: 22 folders differ from a normal install (for example
  `node_modules/@internal/app-sdk/node_modules/@formatjs/ecma402-abstract` missing)
- Verified pair: pair 44 (focused on product-e).
- Added in: 763ccd75.

#### `use-back-in-folder`
- Why: an unchanged user that left a folder in an earlier round (its parent was not placed yet) and is placed there
  again had its uses rebuilt from a template, without tree A's refusals.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 4 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 3 (focused on product-a)).
- Earlier failure (not checked on current code): pair 45 (also with B 12 hours later). `optimism` under
  `@internal/template-contracts` lost its root refusal for `@wry/trie` 0.4.3.
- Added in: e91f01680.

#### `derived-shadow-refusal-root`
- Why: a subtree whose every folder is new at B has no tree A refusals. Yarn's first round refuses the root when
  every user path is shadowed.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 5 (focused on product-c); pair 5 (focused on product-c)).
- Earlier failure (not checked on current code): pair 46.
  `@internal/graphql-client` moves from a workspace to the registry; Yarn keeps `@wry/trie` 0.4.3 below
  `optimism` and puts 0.5.0 in the package's folder.
- Added in: 15a3cbc9; narrowed in 6157fdbb (a path through a folder at the root is open: pair 38, `schema-utils` and
  `ajv`).

#### `derived-shadow-refusal`
- Why: a package new below an existing folder whose container holds another ident gets refusals derived for every
  folder above.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 5 (focused on product-c); pair 5 (focused on product-c)).
- Added in: db46cd523 (W29).

#### `derived-shadow-refusal-open-container`
- Why: `derivedShadows` refused nothing when the container held no folder of the name before placement (its subtree
  moved there at B).
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 36 (focused on product-d)).
- Earlier failure (not checked on current code): pair 38. `latest-version`
  5.1.0 under `update-notifier`.
- Added in: f9f9f107.

#### `derived-refusal-parent-shadow-merged`
- Why: a refusal `derived-refusal-parent-shadow` keeps holds in Yarn's first round only. With T holding the use's
  ident, the copy the use's own pass takes below (at the folder it resolves to now) is tried at T again in every
  later round, once the user has left the shadowing parent's folder, and merges into T's as for
  `derived-refusal-copy-merged` (laterRoundMerge). Merges: the refusal goes; keeps its copy: it holds; not known:
  the placer stops. T holding another ident keeps the refusal, as before.
- Added for: byte diff (and avoiding the exact path)
- Without it: wrong tree on pair 47 (focused on product-f, on the
  combo with delta70-ties e000da7c2): @typescript-eslint/project-service 8.44.1's tsconfig-utils and types
  8.69.0 kept their root refusal through typescript-estree 8.44.1's own 8.44.1, and eslint-plugin and parser took
  copies that Yarn merges into the root's (3 extra folders). tsconfig-utils has a peer (typescript), so
  laterRoundMerge said "not known" until it checked peers.
- Verified pair: as above (the same as Yarn's); pair 26 and pair 48 under `derived-refusal-parent-shadow` keep
  their copies.
- Added in: the branch delta70-rounds.

#### `derived-refusal-parent-shadow`
- Why: a derived shadow refusal is dropped once no folder between the use and T holds another ident at B. Yarn's
  first round meets the user below its input-tree parents, though, not where its folder ends up: when every parent
  of the user's folder holds another ident of the name as its own dependency, and that dependency resolves at T or
  below at B (so it was not hoisted above T before T's pass), every path from the user to T was shadowed and the
  refusal holds.
- Added for: byte diff (and avoiding the exact path)
- Without it: wrong tree on pair 48 (whole repo, on a combo of delta70-rounds, -ties, -peerident, -walk and peerres)
  before 9eb14f2f5: cssstyle 4.2.1's rrweb-cssom 0.8.0 lost its refusal at product-b (jsdom 25's own 0.7.1 takes
  product-b), product-b took 0.8.0 and 3 folders differed; with 9eb14f2f5 alone it falls back on
  `stop-derived-refusal-took-ident`. With this rule the pair is fast and the same as Yarn's.
- Also holds: pair 43 (whole repo, with delta70-ties e000da7c2's per-node
  refusal attribution at the bake): enhanced-resolve 4.5.0's memory-fs 0.5.0 under @storybook/core-common is refused
  at the root in Yarn's first round through its parent webpack 4.47.0's own 0.4.1, and core-common's pass then takes
  0.5.0. The rule keeps that refusal and the pair is fast and the same as Yarn's.
- Added in: the branch delta70-rounds.

#### `derived-refusal-copy-kept`
- Why: a folder F (a derived shadow refusal's container, or one above it below the refused folder T) takes the use's
  own ident in its own pass. Yarn's later rounds try that copy at every hoisting root above F, top-down
  (getNodeHoistInfo), and the "previously hoisted dependency mismatch" check keeps it when a dependency the copy
  hoisted out of itself (it resolves its ident from above the copy's folder) is another ident from T: from the root,
  the root's own folder; below, T's own, else the first folder above T (getUsedDependencies). The planner reads that
  from the other names' folders as placed (`laterRoundMerge`, placed again when one moves) and keeps the refusal.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `@internal/build-tool: derived shadow refusal of
  @internal/template-runtime@npm:4.0.0's @internal/build-tool at ...` (build-tool 1.5.1's
  copy at `packages/placement-v2` hoisted pino-pretty 10.3.1 to product-h, which the root offers as another ident:
  Yarn keeps the copy).
- Verified pair: pair 49 (focused on product-e).
- Added in: the branch delta70-rounds.

#### `derived-refusal-copy-merged`
- Why: as `derived-refusal-copy-kept`, when every dependency the copy hoisted resolves to the same ident from T and T
  holds the use's ident (no folder between holds another, and no folder from the copy's up to below T holds one of
  the copy's peers, so they resolve from the copy's folder as from T's): a later round merges the copy into T's. A merge into a folder above T comes first (hoisting roots run top-down), so T's own answer does not matter
  then. Where T holds no folder of the name, a placement without the refusal at T tells whether T's pass takes the
  ident; if it does, the same check decides.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `rrweb-cssom: derived shadow refusal of cssstyle@npm:4.2.1's rrweb-cssom
  at <root>: node_modules/amazon-connect-chatjs takes rrweb-cssom@npm:0.8.0 in its own pass, and whether a later
  round merges it depends on what it hoisted` (rrweb-cssom 0.8.0 has no dependencies: it merges into the root's).
- Verified pair: pair 50 (focused on product-d); pair 51 (focused on product-h); pair 49 above for pino 8.21.0 (into
  the root's) and pino-pretty 10.3.1 (product-h's pass takes it).
- Added in: the branch delta70-rounds.

#### `round-one-copy-shut`
- Why: a copy that `derived-refusal-copy-merged` merges above a folder H in a later round hung below H in H's
  first-round pass, with its own dependency (bl) hoisted above H. getZeroRoundUsedDependencies counts that, so H's
  first-round pass refuses every other ident of bl. Later rounds use getUsedDependencies, which hides a hoisted
  dependency only behind the user's parent's names: a use below H whose bl sits two or more folders above it (and
  below H) makes the folder above H count as used, and H stays without bl. Without such a use a later round fills H
  as the planner would. The placer refuses other idents at H, checks for that use and places again without the
  refusal where there is none.
- Added for: byte diff
- Without it: wrong tree (scenario `sc-round-one-copy-shut-1`; a focused mined pair, where the binding of
  a build-tool 1.0.6 copy at a workspace under product-h went to product-h/node_modules instead of the workspace).
- Verified pair: scenario `sc-round-one-copy-shut-1` (and its `-near`, where the use below resolves from its parent
  and a later round fills H).

#### `history-changed-unsure`
- Why: when the users of a folder with recorded refusals change at B, those refusals may no longer hold. They are
  marked unsure instead of trusted.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
- Added in: da5654e83.

#### `unsure-refusals-agree`
- Why: unsure refusals are tried both ways (up to 8 of them, 256 placements). When every combination places the name
  alike, the answer stands.
- Added for: avoiding the exact path (from its commit; not reproduced)
- Without it (expected): falls back (`stop-refusal-unsure`).
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
- Widened from 4 to 8 unsure refusals for: pair 52 (whole repo): chalk has product-c's jest-watcher 30.5.1 and 7 jest
  29 packages in product-h, which at 4 fell back on `stop-refusal-unsure` (`chalk: jest-watcher@npm:30.5.1 at
  product-c/node_modules/jest-watcher was refused <root> in tree A's last round, and the users of
  jest-watcher@npm:30.5.1 below product-c change at B`); all 256 agree (dry run 17 s before and after).
- Added in: da5654e83. Widened in: the branch delta70-rounds.

#### `unsettled-placed-again`
- Why: a placement that could not tell (a tie whose walk at B read a nested folder of the name that then moved)
  stops only if nothing places the name again. Once placement settles, each such name is placed once more against
  the settled layout; it stops only if it still cannot tell.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `dom-serializer: tie at product-c between dom-serializer@npm:2.0.0 and
  dom-serializer@npm:3.1.1: the root's folder of htmlparser2 changes, and with it what the root's pass leaves inside
  the workspace product-c, a walk tree A never had` (the walk at B hit `entities from
  product-c/src/packages/queue-fields/node_modules/dom-serializer: layout entities@npm:6.0.1, walk graph
  entities@npm:4.5.0`, a folder of dom-serializer the same placement removes).
- Verified pair: pair 53 (whole repo), with the ties branch's 0c9352e17 (only
  the walk orders the latest placement used are checked) on top: dom-serializer, entities, domutils and htmlparser2
  land as in Yarn's layout at B; the pair then stops on another family (`@apollo/react-testing ... cannot tell what
  its peer apollo-client resolves to`).
- Added in: the branch delta70-rounds.

#### `ghost-uses`
- Why: Yarn merges some nodes away during hoisting. The names those nodes had hoisted out still count as taken,
  though the final tree does not show them. The bake records them and they are placed with the name.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `product-l/node_modules/@storybook/addon-docs/node_modules/@storybook/react-dom-shim` missing)
- Verified pair: pair 54 (whole repo).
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
- Earlier failure (not checked on current code): pair 55 (focused on product-g; B is an SDK upgrade). `@types/node`
  26.6.2 got 24.12.4's workspace priority 1 from a peer use; Yarn keeps 24.12.4 at the root.
- Added in: 8572dc2a5.

#### `virtual-prio-set`
- Why: a package with peers has a virtual instance per peer set, and its hoist priority depends on whether a
  workspace shares that instance.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (ties broken with the wrong priority).
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
- Added in: a185425d3 (W23-27).

#### `virtual-prio-instance`
- Why: a virtual instance's hoist priority is 1 when a workspace uses the same instance (Yarn dedupes virtuals by
  the resolutions of their peers). The planner tells instances apart by the peer each use resolves, followed down
  through peers that have peers of their own, from the uses at B and the layout; where every use agrees it knows
  the priority. The bake runs the same model over tree A's uses and compares it with Yarn's priorities
  (`walk.prioCheck`); a name it gets wrong, or a bake without the check, keeps `virtual-prio-unknown`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @storybook/addon-docs: hoist priority at product-f between
  @storybook/addon-docs@npm:8.6.18 (0..1) and @storybook/addon-docs@npm:8.5.1 (0..0) not known (virtual instance
  shared with a workspace or not).
- Verified pair: pair 27 (whole repo, with delta70-walk 3dade5e69). Its
  whole-repo bake: 0 wrong priorities.
- Added in: the branch delta70-ties.

#### `virtual-prio-unknown`
- Why: when a virtual instance's priority is not known, the placer must win whatever it is, or stop.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
- Added in: e8f3e6197 (W24b-26b).

#### `peer-provider-pass-changed`
- Why: Yarn tries the k-th candidate of every name in pass k, and a package with peers rises only once its peer
  has. A placed name that changes its pass above a package peering on it stops the planner.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): pair 56 (also with B 6, 9 and 12 hours later). Removing a workspace
  made `@yarnpkg/cli` 3.8.0 rise one pass later; `--delta` kept the plugins that peer on it at the root.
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
- Verified pair: pair 57; it then stops on `stop-peer-identity-pass`
  (eslint-plugin-jest 28.14.0 in product-e).
- Added in: the branch delta70-peerident.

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
  product-d/node_modules/@typescript-eslint/eslint-plugin (the root workspace lists typescript at B).
- Verified pair: pair 58: fast path, layout identical.
- Added in: the branch delta70-peerident.

#### `peer-provider-pass-one-ident`
- Why: a package with one ident under its name is the only candidate everywhere, and hoist.ts tries it in every pass
  (hoistIdentMap shifts only while more than one candidate is left), so the pass its peer rises in does not change
  whether it rises. With its user listing the peer (`n`), the check is against the user's own node of the peer only
  (DEPENDS: both rise in the batch that node does, or it has gone already). At the root nothing has moved the package
  away from its user before (hoistTo starts there), so where it goes follows the peer's own placement.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @typescript-eslint/eslint-plugin: its hoisting pass at <root> changes
  (1 -> 0) above node_modules/eslint-plugin-jest (7.18.0 goes from product-e to the root, which held 8.69.0).
- Verified pair: pair 35 (product-e) with `peer-record-own-peer-same`.
- Added in: the branch delta70-peerident.

#### `peer-pass-wait`
- Why: a candidate whose peer reaches the container only in a later hoisting pass is skipped, as hoist.ts does.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Added in: a185425d3 (W23-27).
- None recorded on a matching tree: it fired on pair 14, which differed for the
  reason `peer-follows-rewrite` fixed.

#### `peer-check-tree-a`
- Why: hoist.ts lets a package rise past the folder that decides its peer only where the peer resolves the same.
  The bake records where that check passed, so a use can rise as in tree A.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @babel/core: 12 peer uses whose ident is not known
- Verified pair: pair 54 (whole repo).
- Added in: 9bfcf1b5c.

#### `peer-provider-hoisted`
- Why: a passed-on peer hoisted out of its provider is decided where it now sits.
- Added for: byte diff
- Without it: wrong tree: 5 folders differ from a normal install (for example
  `product-a/node_modules/@storybook/core-client` missing)
- Verified pair: pair 54 (whole repo).
- Added in: 079820982 (hc-history).

#### `peer-user-node-rises`
- Why: when the user lists the peer itself and its own node of it sits higher, the target may rise that far.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 1 pair where it fires, the tree and plan came out the same each time
  (pair 59 (focused on product-d)).
- Added in: 079820982 (a23d95922).

#### `peer-from-old-version`
- Why: a changed package keeps the peer uses its old version had in a folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/market-installation@npm:0.81.47
- Verified pair: pair 20 (whole repo).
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
- Verified pair: pair 60 (focused on product-j). B removes `eslint-config-prettier` from product-j and its workspaces;
  the root copy of `eslint-plugin-prettier`, lifted from those workspaces past `product-j/node_modules`, loses the
  peer. Rebuilt uses: pair 57 (focused on product-e): eslint 8.57.0 to 8.57.1 under the root copy of
  `eslint-config-airbnb` 18.2.1 (`did not settle (none, want eslint@npm:8.57.1)` with only `peerIdentsAt` changed).
- Only while the folder stands as in tree A (`liftedAsInTreeA`): it held the package, the uses at or below the host
  are the same users with the same peer names resolving through the same folders, and for every peer they do not
  all agree on, the uses that agree and those with none are the same ones. A non-empty answer must also be the peer
  the host sees. Without that check: byte diff on pair 61 (whole repo, a local --delta run):
  a workspace under product-d gets product-d's `@babel/core` and Yarn moves the root `gatsby-plugin-image` into
  product-d's folder; the delta kept the root copy (3 extra folders). The check also stops
  pair 62 (product-g, `@rspack/plugin-react-refresh`), SAME with the rule unchecked.
- A passed-on decision `t|j|-` does not mean none: it resolves from the first folder at or above `chain[j]` holding
  the peer (`identOfPeerSpec` in planner/common.ts, the reading `peer-new-folder-passed-on` uses), on tree A's
  folders for tree A's uses in `liftedAsInTreeA`. A use below is not known when nothing holds it or a folder holding
  it through its package's self reference comes first. (#65 first read every `t|j|-` as not known; the stack's
  shared reader replaced that.)
- Not covered: the uses below disagree (`@apollo/react-testing` and `apollo-client` under product-d, `storybook` and
  `prettier` under product-a), or the folder does not stand as in tree A: `peer-from-landed` decides those.
- Added in: f606d9ecc, 30897211e (#65)

#### `peer-from-landed`
- Why: a folder no use resolves to (see `peer-from-uses-below`) holds the instances Yarn's hoister lifted there from
  below. The placer says where each use's package lands (`PlacerResult.landed`), so the folder's peer uses are
  those instances' peers: one per distinct ident across them (graph.ts), none for an instance without the peer edge
  (`n|-1|-`). hoist.ts lifts an instance with a provided peer only where the hoisting root holds that very peer
  node (getNodeHoistInfo), so the answer must be one ident, the one the host sees; else no answer. Also no answer
  when the placement landed none of the package's uses there, one's decision is not known, a merged-away node's
  use landed there, or the folder lies below a history region. When a folder's landed set changes, the changed
  packages' peer names are placed again (their peer uses are built before the package is placed). Tried after
  `peer-from-uses-below`, in `peerIdentsAt` and `peerIdentsByParent`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `@apollo/react-testing@npm:3.1.4 in node_modules/@apollo/react-testing:
  cannot tell what its peer apollo-client resolves to (no use resolves to the folder)`. The root copy holds the
  instances of 17 product-c and product-d workspaces (tree A's `ph` is the root; their chains resolve product-d's or
  product-c's copy), mixing `n|-1|-` and the root's apollo-client: the folder takes that one.
- Verified pair: pair 63 (whole repo) and the 8 other pairs of the same stop family (C), each fast and SAME: pair 64
  (product-d), pair 65 (`@storybook/react`, `@types/react-dom`), pair 62 (product-g, `@rspack/plugin-react-refresh`),
  pair 66, pair 67, pair 68 (jotai), pair 69 (product-a, `storybook`, `prettier`), pair 61 (with the
  `peer-follows-provider` `ph` drop). On these 9 the delta's final peer uses at every such folder equal B's bake.
- Added in: 371b9c047

#### `cycle-unreached-dropped`
- Why: the placer keeps an unchanged user's uses wherever a folder still holds it. Packages that use each other
  (mlly and pkg-types) then hold each other's folders after their last user from outside goes, where Yarn builds
  the tree from the workspaces and has neither. Once placement settles, a folder of an affected name whose held
  users are all unreached from a workspace (a search up through the uses) marks every ident of that search as
  removed at B (no uses of its own), and its name and the names it uses are placed again, so other copies can
  take the freed folders.
- Added for: byte diff
- Without it: 5 extra root folders (confbox, mlly, pathe, pkg-types, ufo) on pair 70
  (focused on product-l): markdown-transformer becomes cleared, mermaid and @iconify/utils go.
- Verified pair: pair 70 (product-l).
- Added in: the branch delta70-config.

#### `peer-use-stale-gone`
- Why: a peer use that `stop-peer-uses-stale` finds stale changes nothing Yarn reads when every stale ident is gone
  at B (no folder or regular use of the name has it), the folder is one tree A had, the resolving uses give one
  ident, and no folder sits in its node_modules: no candidate counts it as a peer dependent and no dependency of the
  user hoists by it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `cytoscape-cose-bilkent@npm:4.1.0 in node_modules/cytoscape-cose-bilkent:
  its peer uses of cytoscape (cytoscape@npm:3.33.2) do not follow the uses resolving there (cytoscape@npm:3.35.1)`
  (mermaid 11.14.0 -> 11.17.2 takes cytoscape 3.35.1; the layout matched Yarn before the stop existed).
- Verified pair: pair 71 (focused on product-h).
- Not taken: rebuilding such peer uses as for a changed provider (`peerRefresh`) fixed that pair but moved three
  others from fast to exact (gatsby's nested eslint-plugin-react on product-d, graphql-tag on product-a).
- Added in: the branch delta-fallback-stack.

#### `peer-use-stale-root`
- Why: a folder right below the root whose resolving uses all give the ident the root now holds resolves its peer to
  the root's folder; tree A's peer use of the old root ident stays because the root's pick changed, not the folder.
  The only count such a use could sway is the root's, and the root takes Yarn's users there (`root-users-at-b`), so
  it is no answer to stop on.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `swc-loader@npm:0.2.6 in node_modules/swc-loader: its peer uses of
  @swc/core (@swc/core@npm:1.15.3, @swc/core@npm:1.16.2) do not follow the uses resolving there (@swc/core@npm:1.16.2)`.
- Verified pair: pair 39 (focused on product-a), with delta70-walk
  (06e8329c4) on top, which removes the stop before it.
- Added in: the branch delta70-ties.

#### `peer-use-moved-out`
- Why: a folder directly under the root keeps tree A's peer use of an ident whose instance moved out (the uses
  resolving to the folder now give another, which they also had): every instance in a folder takes the peer the
  folder's side resolves (hoist.ts's peer check), so the other instance sits elsewhere at B. Only the root's
  placement saw the use, and the root counts the package's instances from the input tree
  (`root-peer-count-input-tree`), so with nothing nested in the folder that takes the peer too, the stale use is
  dropped instead of stopping.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `eslint-plugin-import@npm:2.32.0 in node_modules/eslint-plugin-import: its
  peer uses of @typescript-eslint/parser (@typescript-eslint/parser@npm:8.44.1, @typescript-eslint/parser@npm:8.69.0)
  do not follow the uses resolving there (@typescript-eslint/parser@npm:8.44.1)` (the root's parser goes 8.69.0 ->
  8.44.1; the 8.69.0 instance moves to product-d).
- Verified pair: pair 72 (focused on product-f).
- Added in: the branch delta70-rounds.

#### `root-peer-count-input-tree`
- Why: Yarn's root preference map (hoist.ts buildPreferenceMap) walks the input tree: an ident's peer dependents are
  the packages whose instances get it from their parents, wherever they land. The placer counted a peer use for the
  folder's ident, and a folder at the root holds the instance that matches the root's pick, so the count followed the
  pick. At the root a peer use now counts for the idents its package's instances get (`peerIdentsOfUser`: each
  user's own dependency for `n|` decisions, what the user gets for `t|`); when one is not known, the folder's as
  before.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: `placement did not settle in 50 rounds` (the root's
  @typescript-eslint/parser flips between product-d's 8.69.0 and product-f's 8.44.1 every round: 6 against 6 or 7
  users, as eslint-plugin-import's and eslint-module-utils's root folders follow the pick; Yarn counts 7 for
  8.44.1); on the 198-pair stack run the same pairs showed `stop-placement-depends-on-peer`.
- Verified pair: pair 72 (focused on product-f). pair 42 (focused on product-e, 7.18.0 against 8.69.0) settles too,
  then stops on `stop-peer-provider-pass`.
- Added in: the branch delta70-rounds.

#### `peer-new-folder-from-tree-a`
- Why: an unchanged user in a folder new at B takes the peer that tree A or the resolving uses agree on.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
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
  3.14.1 in the new folders under `@internal/market-*` and `@internal/shared-contracts`, each resolved by its
  parent's `t|1|@types/react@npm:18.3.27`)
- Verified pair: pair 73 (2026-12-10, whole repo; B's app-sdk bump moves the market packages).
- Added in: 57430b3b2.

#### `peer-new-folder-union`
- Why: an unchanged user in a folder new at B whose resolving uses give one peer ident and none (`-`: a parent that
  neither lists nor passes on the peer) takes that ident. The instances merge into the folder, and the bake records
  a peer use per ident across them, so the one without the peer adds none. Before, the two answers were placed as
  alternatives. On pair 73's whole-repo bake A this reading matched tree A's peer uses in every folder whose
  resolving uses gave exactly that mix (188 with `n|-1|-` and `t|j|-`, 124 with `n`, `t` and `t|j|-`, 79 with
  `t` and `t|j|-`).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: typescript: 7 peer uses whose ident is not known (and @types/node: 9
  on pair 74: @inquirer/* under product-c, reached by one @inquirer/prompts with `n|-1|-` and
  one with `t|2|-`)
- Verified pair: pair 75 (whole repo); it then stops later for another
  reason. Fires on 3 checked pairs that stay SAME (pair 73, pair 112,
  pair 128).
- Added in: 50889892a.

#### `peer-spec-own-dependency`
- Why: a peer decision gives the use's target what the user depends on under the name (`n|j|ident`: the user lists
  the peer), or what chain[j] depends on (`t|j|...`: chain[j] is the first folder up that does not pass the peer on,
  and lists it). hoist.ts keeps every regular dependency resolving to the locator it was resolved to, so that use's
  ident is what the target's peer resolves to. Before, the ident was read from the folders holding the peer, which
  for the name being placed are still the ones before this placement: the new folders took tree A's ident.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @opentelemetry/sdk-trace-base@npm:1.23.0 in
  node_modules/@internal/opentelemetry/node_modules/@opentelemetry/sdk-node/node_modules/@opentelemetry/sdk-trace-base:
  its peer uses of @opentelemetry/api (@opentelemetry/api@npm:1.9.0) do not follow the uses resolving there
  (@opentelemetry/api@npm:1.9.1). The root's @opentelemetry/api goes 1.9.0 -> 1.9.1, and the new folders under
  @internal/opentelemetry took 1.9.0 while @opentelemetry/api itself was placed; Yarn's tree has 1.9.1 in all of them.
- Verified pair: pair 58 (whole repo); with `peer-provider-pass-own` it then
  takes the fast path.
- Added in: the branch delta70-peerident.

#### `peer-spec-own-dependency-new-folder`
- Why: `peer-spec-own-dependency` reads the deciding package's own use of the name in its folder. In a folder new at
  B whose uses of the name are not made yet (its package is placed under the name later in the same round), it reads
  the package's own dependency instead: a regular dependency resolves to one locator for every instance of a package
  (the lockfile entry; a changed package's from its templates).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @swc-node/register@npm:1.10.3 in
  node_modules/@internal/message-node/node_modules/@swc-node/register: its peer uses of @swc/core
  (@swc/core@npm:1.16.2) do not follow the uses resolving there (@swc/core@npm:1.7.26). message-node 2.0.0 ->
  2.1.0 gets its own @internal/build-tool 2.3.4, which lists @swc/core 1.7.26; register's peer was read from the
  root's folder before build-tool's new folder had its uses.
- Verified pair: pair 76 (with delta70-ties).
- Added in: the branch delta70-peerident.

#### `peer-use-lands-at-ph`
- Why: a use resolving to a folder whose target tree A's peer check passed further up (`ph`, kept at B), to a folder
  of the same ident there, has its instance merged into that folder, not this one: it gives this folder no peer use.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: babel-preset-current-node-syntax@npm:1.2.0 in
  product-o/node_modules/babel-preset-current-node-syntax: its peer uses of @babel/core (@babel/core@npm:7.24.9) do not
  follow the uses resolving there (@babel/core@npm:7.24.9, @babel/core@npm:7.29.7). jest-snapshot 29.7.0's use (its
  own @babel/core 7.29.7, `ph` the root) goes to the root's folder; product-o's keeps 7.24.9 only, at A and at B.
- Verified pair: pair 77 (with delta70-ties; it then stops on `stop-peer-identity-pass`, product-i's jest-config
  workspace) and pair 48 (with delta70-rounds and delta70-ties: product-b's @csstools/css-calc and css-color-parser;
  it then stops on family C, @storybook/react's react-dom).
- Added in: the branch delta70-peerident.

#### `peer-use-merge-undone`
- Why: `peer-use-follows-merge` moves the peer use of a folder that goes into the folder its instances now land in.
  When that is decided while the folders are between moves (a changed package's folder of the user is not placed
  yet), the folder comes back in a later placement and its instances with it. The moved peer use then goes; the
  folder's own peer use comes back from the templates, as for any folder back at B.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @apollo/client@npm:3.14.1 in product-c/node_modules/@apollo/client: its
  peer uses of graphql (graphql@npm:15.10.1, graphql@npm:16.12.0) do not follow the uses resolving there
  (graphql@npm:15.10.1). product-c's @internal/app-sdk goes 21.121.10 -> 21.121.29; graphql was placed before
  @apollo/client, so app-sdk's own @apollo/client folder looked gone and its graphql 16.12.0 peer use moved to
  product-c's.
- Verified pair: pair 78 (whole repo), with delta70-walk
  (06e8329c4) on top: fast, SAME (37,117 folders, plan 427). On this branch alone the pair stops earlier (no longer
  resolves).
- Added in: the branch delta70-peerident.

#### `peer-follows-provider`
- Why: a workspace that drops or changes its own dependency on a name gives each of its dependencies peering on
  that name another peer. Those packages are unchanged, so their peer decisions stayed as in tree A.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Earlier failure (not checked on current code): pair 79 (also pair 80). product-e's `terser-webpack-plugin` kept a
  peer use of `@swc/core` 1.15.32, which then tied 1.11.22 at the root; 62 folders differed.
- A decision made again drops tree A's record of how far the use's peer check passed (`ph`, after
  `stopIfPassedPastOther`), as every other place that remakes a decision does: it was made with the old peer.
  Without that: pair 61 (whole repo): docs-site adds `@babel/core: root:*`
  (product-d's 7.24.9, the root holds 7.29.7); its gatsby-plugin-image instance, unprovided in tree A and lifted to
  the root, now peers on product-d's node and Yarn merges it into product-d's folder, but the placer kept the root
  copy by `ph` (byte diff with #65's first `peer-from-uses-below`, `stop-peer-unknown` since). Added in 34e2df2e1.
  The record is dropped only when the new decision's folder lies below `ph` (or `ph` is off the use's chain): a
  decision at or above `ph` still passes there. Without that: pair 48 on rounds + ties + peerident, a
  product-h workspace's `@storybook/react` goes from `react-dom` unprovided to the root's, `ph` root, and the drop
  stopped it (`stop-peer-identity-pass`). Narrowed in e4a526588.
- Added in: 38d85227 (registered in 39bda768).

#### `peer-uses-rebuilt`
- Why: the second half of the same fix. An unchanged user whose peer provider changed gets its peer uses rebuilt in
  every folder holding it.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @tanstack/react-virtual@npm:3.0.0-beta.60 in
  node_modules/@tanstack/react-virtual: its peer uses of @types/react did not settle (none, want
  @types/react@npm:18.3.27)
- Verified pair: pair 4 (focused on product-b).
- Added in: 38d85227.

#### `peer-use-follows-merge`
- Why: the third half of the same fix. When a folder of an unchanged user goes and its instances merge into another
  of its folders, the peer use moves there.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. On the 1 pair checked, the run with the rule on already stops or differs on this Mac for
  another reason, so turning it off shows nothing.
- Earlier failure (not checked on current code): pair 79, as
  `peer-follows-provider`.
- Added in: 38d85227.

#### `peer-use-follows-merge-unrecorded`
- Why: `peer-use-follows-merge` can move a peer use into a tree A folder that no use sat in (a package with only
  peer dependencies, such as `@swc-node/core` at the root), so no record names that folder and the planner stopped
  with "no container record". The folder's record now comes from the state's container table, or, when no record
  names it, is the user's ident under its host, with its locators treated as unknown (as for a new folder).
- Added for: stop `no container record for node_modules/@swc-node/core` (pair 27) and
  `node_modules/@storybook/manager-api` (pair 52).
- Without it (expected): stop `no container record`.
- Verified pair: pair 27 and pair 52 pass the stop and stop later for other reasons.
- Added in: (this commit).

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
- Verified pair: pair 81 (focused on product-h):
  `@swc-node/register` merges away; its `@swc-node/core` sat in a container whose package goes at B.
- Added in: d3ea73861.

#### `merged-instance-dep-kept`
- Why: the same merge, with the merged-away instance's dependency in a folder that stands at B and still holds that
  ident there (another use keeps it). Yarn keeps what the merged node had hoisted out of itself, and so does the
  delta.
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers`.
- Verified pair: pair 82
  (focused on product-c, `react-sweet-state` under `react-resource-router`), and
  pair 83 (focused on product-g, `rehackt` under `@apollo/client`). Both SAME with it, stop without it.
- Added in: d3ea73861.

#### `merged-instance-copy-gone`
- Why: an unchanged user leaves a folder while every folder holding it at B is one it keeps, which reads as a merge.
  The copy in that folder is the hoister nodes of the uses that resolved there in tree A. When none of those uses
  stands at B (its user dropped that ident or went, and no new version of the user and no new folder of it uses the
  ident; a user that left its own folder counts only while its own copy, asked the same way, can still be in the
  graph), the copy is not in Yarn's graph at B: nothing merges, and what the copy held or hoisted out of itself goes
  with it. The planner already drops those uses, so its placement stands. Tree A's uses are read on tree A's chains
  (a container gone at B has only tree A's record), and a use whose instance hoist.ts put in the folder while the
  folders up from it resolve it elsewhere counts too: the bake records those per folder (`hu`: uses below the folder's
  container whose target locator is one of the folder's references; a nested workspace's copy goes to the root past
  its parent workspace's folder of the same ident). A folder holding a reference that no use below it targets (`hx`)
  has users not known: no answer. Both came without a state format bump: the header's `records` lists them, and on a
  bake without them the copy is never read as gone (`stop-merged-records-missing`).
- Without it (`hu`, `hx`; expected): byte diff once the only standing user of a copy is such a use (the copy reads as gone).
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers`.
- Verified pair: pair 84
  (focused on product-a: embedded-common drops react-router-dom 6.30.6, so its
  react-router goes) and pair 85
  (whole repo: product-j's jest-environment-jsdom 29 goes, and with it the chain down to
  `@csstools/css-color-parser` 3.1.0 and its `@csstools/css-calc`). Both SAME on the fast path with it, stop without it.
  `hu`: pair 86 (whole
  repo): the root's eslint-config-airbnb 18.2.1 is product-e-server's instance (its chain resolves at
  product-e's folder), and the workspace is deleted at B.
- Added in: 328f4328c; tree A's chains in 0a8b391cc; `hu` and `hx` in 3b936a443.

#### `merged-instance-dep-below-merge`
- Why: the same merge, with the merged-away instance's dependency in a container between the user's folder and the
  container the user merges into, and that folder holds another ident or none at B. hoist.ts runs a container's pass
  before the passes of the containers below it, so the merge happens while the dependency is still nested in the
  merged node: it goes with it, and the delta's placement without that use stands.
- Added for: avoiding the exact path
- Without it: the pair stops on `stop-merged-instance-peers` (`..., in <folder>, is not modelled`).
- Verified pair: pair 87 (whole repo, CI fallback of 2026-12): `product-q/node_modules/@storybook/addon-docs` 9.1.20
  merges into the root's, and `product-q/node_modules/@storybook/csf-plugin` goes, as in Yarn's tree. SAME on the fast
  path with it (stacked on the peer-ident, unresolved-peer and inner-workspace walk branches, which clear the stops
  before it), stop without it. On this branch alone, SAME with it and stop without it: pair 83 (focused on product-c,
  `@graphql-typed-document-node/core` under `@apollo/client`) and pair 88 (whole repo,
  `product-n/node_modules/@storybook/csf-plugin`).
- Added in: 2f04768bb.

#### `peer-alternatives-agree`
- Why: a peer use whose ident is not known (two instances may land in its new folder) is placed once per
  combination. When every combination places the name alike, the answer stands.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: graphql: peer uses whose ident is not known (rule
  peer-alternatives-agree off)
- Verified pair: pair 3 (focused on product-a).
- Added in: 135703368 (W8).

### Aliases, self references, locators

#### `alias-self-sync`
- Why: Yarn writes a copy of the package inside an npm alias folder (`<alias>/node_modules/<name>`) when the folder
  merged other references than its self node holds. Self references are kept in line with what the folder holds.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Added in: b22448911 (W14).

#### `alias-self-kept`
- Why: the instance count is wrong where the self node is the folder of the package's own name beside the alias
  folder, merging the same instances. Tree A's choice stands while those instances are tree A's.
- Added for: byte diff
- Without it: wrong tree: 2 folders differ from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: pair 5 (focused on product-c).
- Added in: b0d016f8; narrowed in cc99fbb7 (pair 89, stopped where the count
  was right).

#### `alias-self-beside-moved`
- Why: when the instances merged into the folder beside an alias folder are not tree A's, the alias name is placed
  again so its self copy is decided again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 3 (focused on product-a)).
- Earlier failure (not checked on current code): pair 90 (product-g). An
  added workspace gives `react-intl-next` a third peer context; Yarn drops
  `react-intl-next/node_modules/react-intl`, `--delta` kept it.
- Added in: 323ce14d.

#### `alias-self-beside`
- Why: with the package's own folder of the same ident beside the alias folder, Yarn writes the self copy exactly
  when the two folders' instance sets differ. Used only when every alias user also uses the package by its own name
  with the same peers, and only at the top level: in a nested folder the alias's self node can be decoupled before
  the folder beside it takes merges, so it keeps its own references and Yarn writes no copy there
  (pair 91: `product-d/node_modules/react-intl-next`, one instance, `product-d/node_modules/react-intl` many;
  that case goes to `alias-self-count-nested`).
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: pair 8 (focused on product-f).
- Added in: f83292a9; top level only since 4060bda79.

#### `alias-self-count-nested`
- Why: in a nested alias folder the alias's self node is decoupled before the folder beside it takes merges, so it
  keeps its own references: Yarn writes the self copy when more than one instance merged into the alias folder
  (the count), whatever the folder of the package beside it holds. Where the count and the folder beside it
  disagree at B, the count decides only with tree A's evidence: every nested folder of the alias holding the package
  followed the count at A, and at least one of them disagreed with its folder beside it in the same direction.
- Added for: avoiding the exact path
- Without it: falls back to the exact path on `stop-alias-self-copy` (`product-d/node_modules/react-intl-next`, one
  instance at B, `product-d/node_modules/react-intl` many; tree A's product-i and product-b folders show the count).
- Verified pair: pair 91 (whole repo): fast SAME, no self copy.
- Added in: the branch delta70-alias.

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
  @internal/router-legacy@workspace:product-c/src/packages/router is not in
  the lockfile at HEAD
- Verified pair: pair 92 (whole repo).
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
- Verified pair: pair 3 (focused on product-a).
- Added in: d73cdfdff (W28).

#### `build-tree-rebuild` (yarn-input)
- Why: Yarn's build hash covers a package's dependency tree. When that tree changes, the package builds again in
  every folder.
- Added for: byte diff
- Without it: wrong install (outside the folder layout): the plan leaves out 1 build a normal install runs (`lmdb`)
- Verified pair: pair 10 (focused on product-g).
- Added in: d73cdfdff (W28).

### Focused installs (`install --delta` on one product)

#### `focus-class-changed`
- Why: a workspace that stays but changes focus class at B (cleared, runtime or full: a closure change, or the
  product's patterns or children changed) has a different focused manifest. Its focused view at A and at B is
  compared as a manifest change.
- Added for: byte diff
- Without it: wrong tree: 40 folders differ from a normal install (for example
  `product-a/node_modules/cjs-module-lexer` missing)
- Verified pair: pair 3 (focused on product-a).
- Added in: 8f7e8860d.

#### `focus-ws-installed-unrecorded`
- Why: the rules plan a dependency change only for a workspace tree A holds a folder of. A cleared workspace tree A
  holds nothing of (no folder, no link) that gets installed at B is, to tree A, a workspace added at B, and is
  planned as one.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: focus: product-d/packages/charts/chart-settings becomes runtime at B, and
  tree A has no record of it
- Verified pair: pair 5 (focused on product-c).
- Added in: 7d075ff52.

#### `focus-class-changed-manifest-kept`
- Why: `wsAtA` only holds workspaces whose own manifest or lockfile entry changed. A workspace whose focus class
  changes because a product's `workspaces` list or the root's closure changed keeps both, so it was missing there even
  though tree A holds it. With a state record it is planned as a `focus-class-changed` manifest change.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: focus: product-d/packages/growth/home-module becomes cleared at B,
  and tree A has no record of it (about 7k CI installs, 13-15 Dec)
- Verified pair: pair 93 (focused on product-i; product-i drops the workspace from its
  list).
- Added in: berry#60.

#### `focus-ws-self-reference-lost`
- Why: an installed workspace that becomes cleared gets focus-recursive's `selfReferences: false`, its only
  `installConfig` change. Yarn drops its link to itself and its own bins from its `node_modules/.bin`; the mirror of
  `focus-ws-self-reference-gained`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: product-d/packages/growth/home-module/package.json: installConfig
  changed
- Verified pair: pair 93 (focused on product-i), also SAME on product-e, product-c,
  product-a, product-j (cursor-rings), product-h and a second product-i pair.
- Added in: berry#60.

#### `focus-ws-self-reference-gained`
- Why: a cleared workspace that becomes runtime or full at B loses focus-recursive's `selfReferences: false`, its
  only `installConfig` change. Yarn then links it to itself and gives its own bins to its `node_modules/.bin`.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (no self link, no own bins).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 5 (focused on product-c)).
- Added in: 7d075ff52.

#### `focus-ws-added-cleared`
- Why: a workspace added at B that focus-recursive clears gets no link of its own name (`selfReferences: false`),
  as `populateNodeModulesTree` skips it.
- Added for: byte diff
- Without it: wrong tree: 131 folders differ from a normal install (for example
  `node_modules/@internal/example-client` extra)
- Verified pair: pair 3 (focused on product-a).
- Added in: 8f7e8860d.

#### `focus-ws-cleared-no-own-bins`
- Why: an added workspace that is cleared at B has no link of its own, so its own bins get no `.bin` entries.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree (extra `.bin` links).
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (pair 4 (focused on product-b); pair 8 (focused on product-f)).
- Added in: 8f7e8860d.

#### `focus-singleton-reresolve`
- Why: focus-recursive's singleton resolutions depend on the focused product. Every singleton's resolution at B is
  worked out again and compared with A's; a changed one is resolved again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 6 pairs where it fires, the tree and plan came out the same each time
  (pair 3 (focused on product-a); pair 4 (focused on product-b)).
- Added in: 8f7e8860d.

#### `singleton-product-range` (yarn-input)
- Why: in a focused install focus-recursive gives a singleton the range the bake recorded (the product's own
  workspaces `workspace:^`, others the product's range), not `workspace:^` as in a global install.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. Turned off on 5 pairs where it fires, the tree and plan came out the same each time
  (pair 6 (focused on product-e); pair 94 (focused on product-k)).
- Added in: 8f7e8860d.

#### `singleton-product-range-over-workspace` (yarn-input)
- Why: the same as `singleton-product-range` for a dependency already on a `workspace:` range: CorePlugin matches a
  name-only pattern on any range, so the product's range wins there too.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree.
- Verified pair: none. No checked pair fires it.
- Added in: 7d075ff52.

#### `focus-root-follow-written`
- Why: the monorepo's `root:` plugin reads a product's `package.json` as written, whatever the product's class (a
  cleared product's dependencies are empty in the focused view). A `root:` user follows that file's change.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/i18n-agent-components@npm:2.305.0
  no longer resolves but @internal/agent-components$wsroot$@workspace:product-d/packages/agents/a
- Verified pair: pair 3 (focused on product-a).
- Added in: 8f7e8860d.


#### `root-follow-picked`
- Why: the monorepo's `root:` plugin reads the product's manifest, then the root's, as written: `resolutions`, then
  `dependencies`, then `devDependencies`. Yarn's own view of the workspace lets `devDependencies` win, so a name in
  both fields can change for `root:` users while the workspace's own dependency stays and no workspace edit is seen.
  The `root:` users of a name whose picked range changes in a top-level manifest follow it (whole repo and focused).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/i18n-translations@npm:1.311.0 no longer resolves
  but @internal/i18n$wsroot$@workspace:product-a/packages/common/i18n still uses it (product-a's `dependencies`
  1.311.0 -> 1.313.0, `devDependencies` 1.69.0).
- Verified pair: pair 78 (whole repo; next stop is another family's);
  also pair 95.
- Added in: delta70-walk.

#### `retarget-new-to-tree`
- Why: a descriptor can retarget to a package whose lockfile entry did not change but tree A never held (focused:
  only the root or cleared workspaces used it). It is not a changed package's dependency, so `focus-new-to-tree` and
  `unused-entry-new-to-tree` miss it; it joins as a new package.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches @internal/i18n-charts as
  @internal/i18n-charts@npm:1.148.0::__archiveUrl=..., which neither tree A nor the lockfile changes describe
  (`^1.146.0` moves from 1.152.0 to the existing 1.148.0 entry, held at A only by `root:*`)
- Verified pair: pair 96 (focused on product-d).
- Added in: this commit.

#### `focus-new-to-tree`
- Why: tree A holds only what its install used: a focused install, and a whole-repo one too (focus-recursive over
  every product leaves out lockfile entries only other workspaces use). A dependency whose lockfile entry is
  unchanged can still be new to it; it joins as a new package. Runs in both modes.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches @opentelemetry/semantic-conventions as
  @opentelemetry/semantic-conventions@npm:1.43.0, which neither tree A nor the lockfile changes describe
- Verified pair: pair 3 (focused on product-a).
- Added in: 7d075ff52; whole-repo trees in the bake-after-install change.


#### `unused-entry-new-to-tree`
- Why: whole repo, a lockfile entry can be unused by tree A: the npm copies of singletons that only focused installs
  link (a global install links the workspace). A dependency of a changed package whose entry is unchanged but that
  tree A does not hold joins as a new package, as for a focused tree A (`focus-new-to-tree`).
- Added for: avoiding the exact path
- Without it: falls back to the exact path: Yarn's walk at B reaches efrt as efrt@npm:2.7.0, which neither tree A
  nor the lockfile changes describe (product-n adds `compromise`, until then reached only below
  `@internal/editor-plugin-autocomplete@npm:23.0.0`, which a global install links as a workspace).
- Verified pair: pair 97 (whole repo); also pair 27, pair 129,
  pair 130. Each then stops on a later `@swc` peer stop (another family).
- Added in: delta70-walk.

#### `focus-new-alias`
- Why: a package new to a focused tree through an alias whose lockfile entry did not change (a workspace's
  `@tanstack/react-table-v9: root:*`) had its alias folder placed but no host for its dependency templates, so none
  of its dependencies were placed. Its alias keys count as new to the tree.
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (for example
  `node_modules/react-intl-next/node_modules/react-intl` missing)
- Verified pair: pair 8 (focused on product-f).
- Added in: e492fe252.

#### `focus-peer-use-back`
- Why: a peer decision that read whether a user in a folder has a peer use of a name is made again when that
  changes during the plan, and the deciding name is placed again. Focused runs only at first; whole-repo runs
  watch too since 0eb7af3af (the id stays).
- Added for: byte diff
- Without it: wrong tree: 1 folder differs from a normal install (`node_modules/@internal/market-ui/node_modules/
  graphql-tag` missing: @apollo/client's use of it read `n|-1|-` for graphql while the client's peer use of graphql
  there was being rebuilt, and was not decided again)
- Verified pair: pair 73 (2026-12-10, whole repo; with
  `peer-new-folder-passed-on`, which gets the pair past its stop). Earlier, turned off on 1 focused pair where it
  fires, the tree and plan came out the same (pair 98 (focused on product-k)).
- Added in: 7d075ff52; whole repo in 0eb7af3af.

#### `copy-from-alias-folder`
- Why: a package placed in a new folder is copied from a tree A folder that holds it under one of its lockfile
  alias names, instead of being unpacked from its archive again.
- Added for: byte diff (from its commit; not reproduced)
- Without it (expected): wrong tree or slower (the package unpacked again).
- Verified pair: none. No checked pair fires it.
- Added in: 7d075ff52.

#### `gained-new-to-tree`
- Why: `stop-gained-peer-provider` counts what a new resolution "gains" against every version of its name at A
  when A has not the same one. When tree A holds no package of the name at all (a focused tree where only other
  products used it), Yarn makes the new package's virtual copies as for any package new to the tree, which the
  placer follows; the versions used elsewhere are not what it gains.
- Added for: avoiding the exact path
- Without it: pair 99 (focused on product-b) stops on
  `stop-gained-peer-provider`: product-b's new `@internal/viz-embed` 1025.1.0 "gains" `react-intl`, which
  `@internal/editor-core` peers on, against product-c's 755.0.0, which lacks it. SAME with it.
- Added in: 009138586.

#### `gained-unchanged-unused`

Git can show an unchanged entry on both sides of a diff when a neighbouring key moves.
If the replacement is unknown, exclude that entry from the peer provider comparison only when
tree A has neither a use nor a folder for its ident.

In `mined-gained-unchanged-unused-1`, versions 40 and 41 both supply the peer. Splitting the keys
for 40 moves version 9, which lacks the provider. Comparing 41 with the unused 9 would send the
install to the exact path via `stop-gained-peer-provider`. In `mined-gained-unchanged-unused-2`, the
56 -> 57 split moves two ranges. The unused 18 line lacks the provider, while 45, 56 and 57 supply it.

#### `gained-unused-at-b`

When no matching resolution or replacement is known, comparing versions across products can
report a peer gain on a version the install never uses. For a known name and a non-aliased npm
resolution, defer this comparison's stop until placement on focused installs or when the same
keys gain or lose an archive URL. Skip the stop only if no use and no folder at B has that ident.
A package absent from the tree cannot give its child a different peer.

Without this rule, `mined-gained-focus-lines-1` takes the exact path. The focused product moves
from patched 1.0 to 1.1, neither providing the peer. Another product moves from 2.2 to 2.1, both
providing it. Comparing 2.1 with 1.0 reports a gain. In `mined-gained-focus-lines-1-used`, another
focused workspace takes 2.1 at B, so the stop still applies.

In `mined-gained-archive-add-1` and `mined-gained-archive-drop-1`, the lockfile adds or removes
archive URLs on 9 and 12. Only 9 supplies the peer, and 9 stays outside the focus. The rule
checks the final tree without assuming the two URLs have the same contents. In the whole-repo
case `mined-gained-archive-add-whole-1`, the optional 9 line is disabled on this platform and
12 stays installed.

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
- Earlier failure (not checked on current code): pair 100 (focused on product-d, also product-m and product-a).
  `facts-dry-run` dropped its `print-facts` bin: the delta kept `node_modules/.bin/print-facts` and removed the
  workspace's own `product-d/packages/tooling/facts-dry-run/node_modules/.bin/print-facts`; Yarn does the opposite.
- Added in: #43.

#### `ws-folder-not-rewritten`
- Why: a workspace's folder relisted at B for its bins keeps its locator, so Yarn does not write it again and
  its prior state removes a link whose name nothing provides at B. The writer no longer counts such a folder as
  rewritten, which left that link behind.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (a stale `.bin` link kept where Yarn removes it).
- Verified pair: none. Added after the check (#43).
- Earlier failure (not checked on current code): pair 100 (focused on product-d, also product-m and product-a).
  `facts-dry-run` dropped its `print-facts` bin: the delta kept `node_modules/.bin/print-facts` and removed the
  workspace's own `product-d/packages/tooling/facts-dry-run/node_modules/.bin/print-facts`; Yarn does the opposite.
- Added in: #43.

#### `ws-own-bin-left`
- Why: Yarn keys a workspace's own bins by its folder with a trailing slash, which `syncPreinstallStateWithDisk`
  never reads back, so they are not in its prior state and a bin the workspace's manifest drops at B stays on
  disk. A non-root workspace's own link is left in place and untracked (unless a package in its `node_modules`
  shared the name at A); the root workspace's key reads back, so its bins are handled as before.
- Added for: byte diff (from its commit; not checked yet)
- Without it (expected): wrong tree (the workspace's own `.bin` link removed where Yarn keeps it).
- Verified pair: none. Added after the check (#43).
- Earlier failure (not checked on current code): pair 100 (focused on product-d, also product-m and product-a).
  `facts-dry-run` dropped its `print-facts` bin: the delta kept `node_modules/.bin/print-facts` and removed the
  workspace's own `product-d/packages/tooling/facts-dry-run/node_modules/.bin/print-facts`; Yarn does the opposite.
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
- Verified pair: none on the monorepo's history. Bin scenario harness (small monorepo-shaped project, whole repo and
  focused `@product/platform`), against #43 at `2e2f8fff6`: s10b (`nested-user` drops own bin `node-which`, its nested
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
- Earlier failure (not checked on current code): pair 101 (focused on product-e; 12 hours of master history, 318
  commits). `node_modules/@internal/shared-contracts` is an npm package at A and a workspace at B; the exact path's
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
  dropped and a C4 -> C4 change ran "nothing to apply" on the fast path (pair 102: 92
  changed entries seen as none).
- Failing pair: none recorded. Before delta-wsedges-rebuild it stopped on every workspaceEdges lockfile
  (a CI test build: exact path, 25.8 s).
- Added in: delta-c4-derive-resolution; workspaceEdges in delta-wsedges-rebuild, read lazily in
  delta-wsedges-lazy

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

#### `stop-tree-changed`
- Why: node_modules/.yarn-state.yml is not the one the bake checked its layout against (the header's
  `yarnStateSha1`): another install changed the tree since, so the state file does not describe it. A bake without
  the hash (older builds) is not checked.
- Without it: a plan from tree A applied to another tree.
- Failing pair: none recorded.
- Added in: the bake-after-install change.

#### `stop-delta-interrupted`
- Why: node_modules/.yarn-delta-applying is there: the last `--delta` stopped part way through its writes, so the
  tree is between two installs. node_modules/.yarn-state.yml and the state file are removed, and the normal install
  writes every folder.
- Without it: a normal install trusts a .yarn-state.yml that no longer matches the disk.
- Failing pair: none recorded.
- Added in: the bake-after-install change.

#### `stop-dir-clone`
- Why: on macOS with `nmDirClone`, Yarn clones each package folder from one extracted copy. A restored tree (CI)
  stops here as before; on a kept tree (a developer machine) the writer clones from Yarn's clone store too.
- Without it: on a restored tree, the kept-tree writer, which CI has never run.
- Failing pair: none recorded.
- Hit on: none (CI is Linux)
- Added in: 56202077a (the nmDirClone change); kept trees clone in the bake-after-install change.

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
- Added in: 6b9377de; workspace and local package manifests (their install fields: dependencies, bin, install
  scripts and the like, read by blob id, no index read) in the bake-after-install change. The bake checks the same
  files (not .yarnrc.yml, which CI's image build edits for registry auth).

#### `stop-ap-yarn-state`
- Why: the bake sorted workspaces the way the monorepo's workspace-order plugin (`ap-yarn-state`) does, but its
  disable variable is set, so Yarn's workspace order differs from the record.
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
- Hit on: pair 1
- Added in: a614f8021 (W11)

#### `stop-peers-changed-same-resolution`
- Why: a lockfile entry keeps its resolution while its peer dependencies change.
- Without it: byte diff: its virtual instances change while the delta sees no changed package.
- Failing pair: none recorded.
- Added in: 3fe2c5c56 (W5c)

#### `stop-gained-peer-provider`
- Why: a changed package gains a dependency that another of its dependencies peers on (or that dependency is not in
  B's lockfile). "Gains" is against the same resolution at A when A has it, else against the A entries it replaces
  (`gained-against-replaced`), else against the changed entries of the same name at A. Another version's dependencies made
  `@internal/viz-embed@1020.1.0` "gain" `react-intl` from its 755.0.0 when every entry changed
  (pair 103, master format to C4). For an ambiguous comparison, see `gained-unchanged-unused`
  for exclusions at A and `gained-unused-at-b` for the check after placement.
- Without it: byte diff: the peer dependency's virtual instance and folder change.
- Failing pair: pair 104 (`@internal/shared-contracts` gains `graphql`)
- Not for a name tree A does not hold at all (`gained-new-to-tree`).
- Added in: a614f8021 (W11)
- Sub-cases (`stopSubcase`): `gained-dependency-not-in-lockfile-b`, `gained-name-unknown` (tree A's record of the name could not be read), `gained-same-version-at-a`, `gained-other-version-at-a` (compared against another version of the name); a name tree A holds no package of takes `gained-new-to-tree` instead of stopping.

### Descriptors and manifests


#### `gained-against-replaced`
- Why: a new resolution's gained dependencies are counted against the A entries it replaces: those tree A's uses of
  the name had where their descriptor now resolves to it, or is gone and the user's descriptor at B (a workspace's
  lockfile entry, `root:` read from the changed product and root manifests) resolves to it or is not known. Another
  version used elsewhere is not what it gains. If the replacement is unknown, see `gained-unchanged-unused`.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: @internal/viz-embed@npm:1002.0.0 gains react-intl, which its dependency
  @internal/editor-core peers on (product-n 1001.0.0 -> 1002.0.0 has it; product-c's patched 755.0.0 does not).
- Verified pair: pair 105 (whole repo): fast SAME.
- Added in: delta70-walk.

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
- Hit on: pair 106 (`@compiled/parcel-transformer` patch)
- Added in: 8be0437b3 (prototype)

#### `stop-descriptor-gone`
- Why: a descriptor no longer resolves at B, but an unchanged user still uses it.
- Without it: the delta and Yarn disagree on resolution: a byte diff if it guessed.
- Failing pair: none recorded.
- Hit on: pair 107 (`@internal/i18n-translations`); the
  `dependencies` vs `devDependencies` case is followed since `root-follow-picked`.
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
- Hit on: pair 108 (`product-c/dev-tooling/packages/bucketing`)
- Added in: 8be0437b3 (prototype), cb1bbff81


#### `stop-focus-class-unrecorded`
- Why: in a focused install, a workspace's focus class (cleared, installed, runtime) changes at B and tree A has no
  record of it, so the plan has no tree A folder or uses to start from. A workspace that becomes cleared while its
  manifest stays (`focus-ws-self-reference-lost`) stops here too when tree A has no link of it to itself.
- Without it: the plan has nothing to start from for that workspace.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`product-d/packages/growth/home-module` becomes cleared, and four other
  product-d workspaces), 8,091 installs; until this entry it was reported as `stop-other`.
- Added in: 8f7e8860
- Sub-cases (`stopSubcase`): `focus-class-unrecorded`, `focus-cleared-no-self-link` (a workspace that becomes cleared, and tree A has no link of it to itself).

#### `stop-focus-workspace-pattern`
- Why: a product's `workspaces` field uses a pattern the focused install does not model (a negation, a `..` or
  `node_modules` segment, or a glob walk.ts `globToRegExp` does not model, such as braces; `*`, `?` and `**` are
  modelled), so which folders are workspaces at B cannot be told.
- Without it: workspaces the pattern matches would be missed or added wrongly.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`product-p` and `product-o`, `packages/**/*`), 72 installs; until this entry it was
  reported as `stop-other`.
- Added in: 8f7e8860

#### `stop-no-container-record`
- Why: a container (folder) the plan touches has no state record.
- Without it: the plan has nothing to start from for that folder.
- Failing pair: none recorded.
- Hit on: pair 109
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
- Failing pair: pair 18: `human-signals` 2.1.0 kept the root where
  Yarn puts 8.0.0 first
- Added in: 0e5a4b0f8

#### `stop-walk`
- Why: yarn's walk at B cannot be simulated: the workspace order at B is beyond walk.ts, or the walk reaches
  something neither tree A nor the lockfile changes describe.
- Without it: byte diff in the ties the walk orders.
- Failing pair: none recorded.
- Added in: baff0a4c5 (W17)
- Sub-cases (`stopSubcase`, "reaches" only): `walk-name-not-in-tree-a` (tree A holds no package of the name), `walk-name-unknown` (tree A's record of the name could not be read), `walk-other-version-in-tree-a`.

#### `stop-nested-walk-changed`
- Why: the walk at B that ordered a tie below the root changes once placement settles.
- Without it: byte diff: the tie was ordered by a walk Yarn does not take.
- Failing pair: none recorded.
- Added in: cb05eeade (hc-newfolder)

#### `stop-tie-no-walk-order`
- Why: a tie at a container where neither tree A's record nor the walk at B gives Yarn's walk order.
- Without it: byte diff if the guess picks the other ident.
- Failing pair: none recorded.
- Hit on: pair 110 (`wsl-utils`)
- Added in: cc2846fe7


#### `stop-first-instance-order`
- Why: hoist.ts keeps the first instance of a package that lands in a workspace's folder and merges the later ones
  into it, dropping what is still nested in them. The pass above (the root's) keeps a dependency nested in an
  instance whose parent workspace lists the dependency's peer with an ident the folders above hold otherwise. The
  first instance comes from the inner workspaces' order (buildWorkspaceMap's discovery), which a new workspace or a
  new dependency between workspaces can change. When the first direct user among the inner workspaces changes at B
  and only one of the two instances keeps such a dependency nested, the folder's dependencies change though no use
  does (messages name the package, the two workspaces and the dependency).
- Without it: byte diff: the dependency the new first instance keeps is missing from the workspace's folder (or the
  one the old first instance kept stays).
- Failing pair: pair 111 (focused on product-a): product-a lists more
  product-h workspaces and now depends on `@internal/placements`, so product-h's inner workspaces are met in
  another order. graphql-client's `@apollo/client` 3.13.9 (graphql 16.12.0, which the root's 15.10.1 shadows) lands
  first in product-h's folder instead of an instance without graphql, and its `graphql-tag` 2.12.6 goes to
  `product-h/node_modules/graphql-tag`; the fast path left it out. Scenarios `sc-first-instance-order-1` (and `-2`,
  a new workspace met first; `-1-near`, the order changes but neither instance keeps one nested).
- Added in: this branch (delta-fixes).

#### `stop-ws-walk-stale-tie`
- Why: a tie inside a workspace that tree A's recorded walk orders, where what the root's pass leaves inside the
  workspace changes at B, and the walk at B does not order it (or misses one of the two).
- Without it: byte diff if the guess picks the other ident.
- Failing pair: none recorded.
- Hit on: CI 14-17 Dec 2026 (`isarray` at product-d, `@vitest/utils` at product-d, `is-unicode-supported` at
  product-e), 1,548 installs; until this entry it was reported as `stop-other`.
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
- Failing pair: pair 56 (and with B up to 12 hours later): a monorepo commit removed a
  workspace using `@yarnpkg/cli` 3.8.0, and its plugins stayed at the root
- Added in: 877502578
- Narrowed (`peer-provider-pass-below`, `peer-provider-pass-own`): only a package whose peer's decider is the
  container, or one below it that could hold the container's node, stops; pair 57 and
  pair 58 no longer stop here.

#### `stop-peer-identity-pass`
- Why: tree A's peer check took a user's target past the nearest folder of the same ident (`ph` above it): hoist.ts
  compares peer nodes by identity (shared, or cloned when decoupled), which the folders do not show. A use of that
  user and target at B without the record (a folder new at B, or a changed user's template) may or may not get
  through the same way.
- Without it: byte diff: 17 folders on pair 28 (with `peer-use-lands-at-ph`):
  jest-snapshot 28.1.3 moves from @jest/expect to @jest/globals in product-e; the placer keeps
  babel-preset-current-node-syntax and the @babel/plugin-syntax-* below product-e's @babel/core 7.24.9
  (`product-e/node_modules/@jest/globals/node_modules/...` extra), where Yarn takes them to the root.
- Narrowed (`peer-identity-not-reached`): only where identity can matter, a folder up the chain above the folder
  holding the decider's node of some peer that holds the same ident at B.
- Failing pair: pair 28.
- Added in: the branch delta70-peerident.

#### `peer-identity-merges-below`
- Why: where node identity could let the target past a peer node that did not rise, the target still makes no
  folder of its own when the first folder of its name up the chain holds its ident at A and at B, no higher than
  that peer node: it merges into that folder whether identity lets it further up or not.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: stop-peer-identity-pass on @storybook/react 8.6.18 of the product-h
  workspace growth/common, which now lists @storybook/test (pair 112, fast SAME on the stack); product-h holds both at
  A and B.
- Verified pair: pair 112 on the run 2 combo: fast SAME.
- Added in: the branch delta70-peerident.

#### `peer-identity-not-reached`
- Why: getNodeHoistInfo compares a decider's peer node with the hoisting root's only by object identity, and a node
  of another ident is never the same object. When no folder up the use's chain, above the one holding the decider's
  node of each peer, holds that same ident at B, identity cannot let the target past a peer node that did not rise:
  the check reads only where the peer nodes rose to, as the placer does. (In pair 28 the root's @babel/core 7.29.7
  sits above jest-snapshot 28.1.3's own 7.29.7, below product-e's 7.24.9: still a stop.)
- Added for: avoiding the exact path
- Without it: falls back to the exact path: jest-snapshot 29.7.0 at node_modules/jest-runner/node_modules/jest-snapshot
  (pair 113, fast SAME on the stack) and new in product-h (pair 26), both
  with @babel/core decided `n|2|` at the root.
- Verified pair: see the branch notes (regression and the 11 stop-peer-identity-pass pairs).
- Added in: the branch delta70-peerident.

#### `peer-use-record-kept-kind`
- Why: a retargeted use that kept tree A's peer record and peer check (`ph`, peer-record-kept-on-retarget) can sit in
  a folder new at B. When the decision made again from the folders changes kind (`n|` against `t|`), the remade one
  reads passing on differently from the graph, as for an unchanged use: the uses give no answer for the folder.
- Added for: avoiding the exact path
- Without it: falls back to the exact path: graphql-tag 2.12.7 in node_modules/graphql-tag: product-h's
  @apollo/client 3.13.9 (recorded `n|-1|-`, ph "") remade as `t|1|graphql@npm:16.12.0` (pair 39, product-a).
- Verified pair: see the branch notes.
- Added in: the branch delta70-peerident.

#### `stop-peer-uses-stale`
- Why: once placement settles, the peer uses of a user in a folder new at B, or one whose resolving uses changed,
  must be what those uses' peer decisions give on the final folders. Tree A's peer uses stay where the instances
  that brought them went elsewhere, and a decision read before its peer's folders settled goes stale. It stops when
  the uses give a known ident that differs (none from every use is no answer: an instance from a path the uses
  do not show can bring the peer, as jest-config's optional @types/node at the root does on pair 55).
- Without it: byte diff: 6 folders differ from a normal install on pair 114 (whole repo, with berry#66): product-e's
  @internal/app-sdk leaves the root's folder for its own, the root's keeps its peer use of @sentry/browser 6.19.7, and
  @sentry/* 7.120.3 stay nested under it; the new product-e app-sdk folder took a stale styled-components peer and
  nested @algolia/* and market-search.
- Failing pair: pair 114 (with berry#66; on this branch alone it stops earlier).
- Added in: 8151457d2, narrowed in b69808786.
- Narrowed (`peer-use-stale-gone`): no stop when the stale idents are gone at B and nothing is nested in the folder.
- Narrowed (`peer-spec-own-dependency`, `peer-use-merge-undone`): pair 58 and
  pair 78 (with delta70-walk) no longer stop here.
- Narrowed (`peer-spec-own-dependency-new-folder`, `peer-use-lands-at-ph`): pair 76,
  pair 77 (with delta70-ties) and pair 48 (with delta70-rounds
  and delta70-ties) no longer stop here. pair 28 now stops on `stop-peer-identity-pass`
  (below it the layout differs).
- Narrowed: a resolving use tree A had as it is, whose decision made again changes kind (`n|` against `t|`), gives no
  answer. On pair 115 (product-a) product-h's `@apollo/client` 3.14.1 is recorded `n|-1|-` for
  graphql, remade `t|1|graphql@npm:16.12.0`, and the root's graphql-tag stopped (`(15.10.1) do not follow ... (15.10.1,
  16.12.0)`) though the layout matches Yarn.

#### `stop-peer-count-follows-pick`
- Why: a container's pick of a name changes from tree A's ident at the same hoist priority, and a peer use counted
  for the new ident resolves through that container (no folder between has its own use of the name). Its ident is
  whatever the container holds, so the count follows the pick; Yarn's preference map counts the peer the instance's
  parent gives it in the input tree. Such a use stays counted for the new ident when every user of the package
  gives it that ident as its own dependency (`n|j|ident`; a user giving none makes no peer use); otherwise the
  planner stops only when the pick would lose (or lose the tie) with those users counted for tree A's ident instead.
  At the root it fires only for names whose counts the bake could not check (`root-users-at-b`).
  pair 23 (product-e) keeps its fast path this way: the root's @swc/core goes 1.16.2 ->
  1.16.30 and ts-node's users give it 1.16.30 or nothing.
- Without it: byte diff: pair 16 (product-e): the root's react-router-dom
  4.3.1 and 5.3.4 tie at 14 users in Yarn's count (4.3.1 met first); the delta counted 13 against 14 (the bumped
  @internal/market-app-tile's peer use not placed yet), took 5.3.4, and then the root-level @internal/market-* peer
  uses followed it (14 against 18). 29 folders differed. Before the walk at B covered inner workspaces, the isarray
  tie at product-d stopped this pair first.
- Failing pair: as above.
- Added in: the branch delta-placement-tie.

#### `stop-alternatives-cap`
- Why: more than 16 combinations of peer uses whose ident is not known.
- Without it: the plan would have to try every combination; capped so it stays fast.
- Failing pair: none recorded.
- Hit on: pair 116 (`@babel/core`); pair 73 (`@types/react`) until `peer-new-folder-passed-on`
- Added in: 135703368 (W8)

#### `stop-placement-depends-on-peer`
- Why: the placement depends on which peer an unknown peer use takes.
- Without it: byte diff if the guess picks the other peer.
- Failing pair: none recorded.
- Hit on: pair 72 (product-f) and pair 42 (product-e) on the #70 stack
  (eslint-module-utils in a new product-d folder, while the root's @typescript-eslint/parser flipped) until
  `root-peer-count-input-tree`
- Added in: 135703368 (W8)

#### `stop-two-peer-idents`
- Why: a user takes two idents of a peer in one folder.
- Without it: the delta's model holds one peer ident per user and folder.
- Failing pair: none recorded.
- Added in: 135703368 (W8)

#### `stop-peer-unknown`
- Why: what a changed package's peer resolves to cannot be told: a use resolving to the folder has no peer decision,
  or no use resolves to the folder and neither the uses at or below its host (`peer-from-uses-below`) nor the
  instances its placement landed there (`peer-from-landed`) give one answer.
- Without it: byte diff if the guess places the peer elsewhere.
- Failing pair: pair 60 (focused on product-j), before
  `peer-from-uses-below`.
- Added in: 25f3bb0d4 (W18)

#### `stop-peer-with-default`
- Why: a package that lists a name both as a dependency and as a peer takes the peer where its parent gives one, and
  its own dependency where none does (Project.ts drops the peer, peer-with-default). The planner models only the first
  (`dependency-is-peer`), and tree A's uses of an unchanged package record only what its instances took. Sub-cases:
  `peer-default-changed-package` (a changed package's instance in a folder gets no peer, or what it gets is not
  known), `peer-default-provider-changed` (a user whose ident stays gains or loses its own dependency on the name
  above such a package, directly or through packages that pass the peer on), `peer-default-new-user` (a user whose
  ident stays newly depends on such a package, or on one that passes the peer on to one: its new instance can take
  the other answer than tree A's), `peer-default-new-folder` (a folder new at B holds both the package's own dependency on
  the name, copied from a merged folder of tree A, and a peer use of it).
- Without it: wrong tree: a changed package whose parent gives no peer lost its own dependency (scenario
  `sc-peer-default-changed-package-1`); an unchanged one kept tree A's answer when its parent gained or lost the name
  (`sc-peer-default-provider-changed-1`, `-2`), or when a new user gave it the other answer
  (`sc-peer-default-new-user-1`); a new folder kept the merged folder's own dependency where Yarn's instance takes the
  peer (`sc-peer-default-new-folder-1`, 4 lines off Yarn's tree since b73929cc).
- Failing pair: none recorded (fixture sweep, fuzz seed 11).
- Added in: this commit.

#### `stop-peer-uses-not-settled`
- Why: a changed package's peer uses do not match its final folders.
- Without it: byte diff: the peer uses and the folders written disagree.
- Failing pair: none recorded.
- Added in: 25f3bb0d4 (W18)

#### `stop-merged-records-missing`
- Why: `merged-instance-copy-gone` would read a copy as gone, but the state file's header has no `records` entry for
  `hu` and `hx` (a format 14 bake from a build before them). Those records only add uses that keep the copy in Yarn's
  graph or make its users unknown, so without them "gone" is not known. Uses that make the copy stand without them
  still do (a resolving use that stands, or a user whose own copy stands); every other answer stops here, where the
  base stopped on `stop-merged-instance-peers`. The exact path stands in. A bake with this build writes the records
  and takes the rule.
- Added for: byte diff (expected): with the records read as none, a copy whose only standing user is a `hu` use reads
  as gone.
- Without it (records read as none, tree A baked at f9dec2b3b): the 14 checked pairs that stop here give 12 fast SAME
  and 2 `stop-merged-instance-peers` (pair 86 and pair 131, whole repo); no byte diff shown, so the stop is a guard.
- Verified pair: pair 86 (whole repo, the `hu` pair of `merged-instance-copy-gone`): tree A baked with f9dec2b3b
  (format 14, no `records`) stops here (exact path); baked with this build it is SAME on the fast path through
  `merged-instance-copy-gone`. Also stops here on an f9dec2b3b bake: pair 84 and pair 85 (the verified pairs of
  `merged-instance-copy-gone`), pair 132, pair 91 and 10 more whole-repo or focused pairs of the 98-pair check; none
  gives a byte diff.
- Added in: the #70 commit that put STATE_FORMAT back to 14 (`hu` and `hx` optional, header `records`).

#### `stop-merged-instance-peers`
- Why: an unchanged user leaves a folder and merges into one it keeps, where its dependency resolves other peers,
  the copy can still be in Yarn's graph at B (`merged-instance-copy-gone` does not apply), and none of
  `merged-instance-dep-nested`, `-container-gone`, `-kept` or `-below-merge` tells what Yarn keeps of the merged-away
  instance's dependency: its folder stands at or above the container the user merges into but holds another ident or
  none at B (message ends `(the merged-away instance's <name>, in <folder>, is not modelled)`), or
  its folder chain is not known. At or above that container, the dependency may have been hoisted out before the
  merge (an earlier pass or round), so Yarn may keep it there.
- Without it: byte diff: what the root's pass hoisted out of the merged node is not kept.
- Failing pair: pair 91 (12 hours of master history, 576 commits). At B the root's `@storybook/react` 8.6.14 merges
  into product-d's folder. Yarn keeps the peerless 8.6.14 packages the root's copy had hoisted at the root; the delta
  did not. On current code that pair now passes this stop (`merged-instance-dep-kept`, for `react-sweet-state`) and
  stops on `stop-alias-self-copy`.
- Hit on (folder holds another ident or none at B, at or above the merge container): `@babel/helper-module-transforms`,
  `eslint-config-airbnb-base`, `react-router`, `@csstools/css-calc` (2026-09 to 2026-12 sweep cases).
- No longer hit (whole repo, CI fallbacks of 2026-12): pair 117 (`jest-pnp-resolver`),
  pair 23 (`@rollup/pluginutils`), pair 15 (`@storybook/addon-docs`),
  pair 87 (`@storybook/csf-plugin` under `product-q`, through `-below-merge`); each stops on
  another rule after it on this branch alone.
- Added in: 94c0dec94 (#35); narrowed in d3ea73861 and 2f04768bb.
- Sub-cases (`stopSubcase`): `merged-folder-kept` (the folder the user leaves is also one it keeps at B), `merged-other-peers` (a kept folder holds the same instance with other peers), `merged-no-use-kept` (no kept folder holds the instance).

#### `stop-peer-check-passed-above`
- Why: a retargeted use's peer decisions change, and tree A's peer check passed above the folder B's decisions
  name. hoist.ts checks a shared node's peers along the first path it walks, not along the folder chain.
- Without it: byte diff: the peer is placed by the folder chain where Yarn's walk decides.
- Failing pair: pair 39 (focused on product-a; about 9 hours of master history, with a dependency bump between them).
  product-h's `@apollo/client` instance is also reached through workspaces that list it as `root:*` without `graphql`,
  so Yarn hoists its `graphql-tag` to the root. The delta checked the peer along the folder chain instead, and its
  tree differed from Yarn's. Since `peer-record-kept-same-peers` a retarget that keeps the peer names keeps tree A's
  record, so the stop fires only when the peer names change (or the user changed).
- Added in: 24992e038 (#35)

#### `stop-peer-check-passed-past-other`
- Why: a peer moves where a use's recorded peer check sees it, and tree A's check passed above the folder that
  decides the peer, which held another ident of it than the folder the target landed in.
- Without it: byte diff: the folder chain cannot explain the pass.
- Failing pair: pair 118 (focused on product-a; about 6.5 hours of master history, five neighbouring pairs the same).
  product-h's `graphql` moves from 16.12.0 to 16.15.0. Yarn keeps `graphql-tag` and
  `@graphql-typed-document-node/core` at the root; the delta wrote both under `product-h/node_modules`.
- Added in: #43

### Hoisting history and refusals

#### `stop-ghost-history`
- Why: a merged-away node's hoisting history changes at B.
- Without it: byte diff: the delta keeps tree A's folders below it.
- Failing pair: none recorded for `ghost-history`; pair 119 and pair 134 for `ghost-nested-merge`,
  pair 135 for `ghost-nested-merge-gone` (below).
- Added in: 079820982 (hc-history)
- Sub-cases (`stopSubcase`): `ghost-history` (a recorded merged-away node's folder, uses or needs change at B),
  `ghost-nested-merge` (a package's dependency resolves to the same ident in a container above it that another
  use also resolves to, so hoist.ts keeps it nested in the package until that container's pass merges
  it away; a dependency of it that the package holds another ident of stays nested in it meanwhile, and what that
  one hoists out of itself into a container above stays there with no user once the merge drops it. The plan
  holds none of it in the first container from the root that would take it. Without it: byte diff, scenario
  `sc-nested-merge-orphan-1` and pair 119 (focused on product-a: a
  placement-common-v2 9.0.0 under a product-h workspace nests build-tool 2.3.4, which merges into the
  workspace's own; its pino-pretty 10.3.1 had hoisted readable-stream 4.7.0 and buffer 6.0.3 into product-h's
  folder, which Yarn keeps and the delta dropped; the workspace's copy is held for other users, not its own
  manifest), `ghost-nested-merge-gone` (the same history in tree A left a copy with no user (bake `hx`) that the
  plan keeps, while at B that history is gone, so Yarn drops it. Without it: byte diff, scenario
  `sc-nested-merge-orphan-gone-1` and pair 135: the delta keeps product-h's
  readable-stream and buffer). Added in: the branch delta-fixes.)

#### `stop-history-region`
- Why: something changes inside a name's hoisting history region.
- Without it: byte diff: Yarn's later rounds decide the folders there, and the delta keeps tree A's.
- Failing pair: none recorded.
- Hit on: pair 120 (`process-warning`)
- Added in: 079820982 (hc-history)

#### `stop-cycle-unreached`
- Why: `cycle-unreached-dropped` removes packages held only by each other's uses as removed packages. It stops
  when that is not what Yarn does here: an ident in the cycle also sits in a folder that is reached, is itself a
  changed package, is not in B's lockfile, or its folder stays after its users went.
- Without it: byte diff when such a cycle stays (5 extra root folders on pair 70 before the
  rule).
- Failing pair: none recorded.
- Added in: the branch delta70-config.
- Sub-cases (`stopSubcase`): `cycle-folder-stays` (an unreached folder stays after its users went), `cycle-ident-elsewhere` (the ident is also in a reached folder), `cycle-user-changes` (the ident is a changed package), `cycle-not-in-lockfile-b`.

#### `stop-refusal-unsure`
- Why: a refusal recorded in tree A's last round, of unsure standing at B, decides the container.
- Without it: byte diff if the refusal no longer holds (or holds where the delta drops it).
- Failing pair: none recorded.
- Hit on: pair 121 (`pino-pretty`)
- Added in: baff0a4c5 (W17)

#### `stop-round-one-root-changes`
- Why: a first-round path takes a dependency to the root, and the root's folder of that name changes.
- Without it: byte diff: which ident the root ends with is decided in a round the delta does not replay.
- Failing pair: none recorded.
- Added in: da5654e83 (hc-jest5)

#### `stop-derived-refusal-took-ident`
- Why: a folder from a derived shadow refusal's container up takes the use's own ident, and whether Yarn's later
  rounds merge that copy is not known (`derived-refusal-copy-kept` and `-merged` decide the rest): the copy has peers,
  a dependency with peers decides it, a dependency's ident is not known at B, or F's own folder of a dependency hides
  the copy's from T's used-dependency map. Also when F's own derived refusal was dropped (nothing between held
  another ident) while F held another ident of the name: F's pass picked that ident because the use was refused
  there, so F never took the use's ident in its own pass and the later-round answers do not apply.
- Without it: byte diff: a copy Yarn keeps or merges otherwise.
- Without the F-refused case: wrong tree on pair 48 (whole repo, on a combo of delta70-rounds, -ties, -peerident,
  -walk and peerres): cssstyle 4.2.1's rrweb-cssom 0.8.0 is refused at product-b in Yarn's first round (through
  jsdom's 0.7.1), the refusal at product-b is dropped, product-b's copy reads as merging into the root's, and 3
  folders differ (`product-b/node_modules/rrweb-cssom` 0.7.1 missing, cssstyle's nested 0.8.0 missing, 0.7.1 under
  jsdom). With it the pair falls back here.
- Failing pair: pair 49 (focused on product-e; about 6 hours of master history). `placement-common-v2` moves from a
  workspace to npm 6.0.3 below `packages/placement-v2`, and Yarn keeps an `@internal/build-tool` 1.5.1 copy there. The
  delta placed it, dropped the refusal as stale and wrote nothing there: 1281 entries missing.
- The placement still drops the refusals and places again before it stops, and returns those hosts. Until
  delta-derived-refusal-fix it returned the hosts from before the drops; a name placed again later (its uses
  changed) then read the container as holding the use's own ident, derived no refusal and settled on a wrong tree
  with no stop: pair 38 (whole repo), `lowercase-keys` 1.0.1 nested under
  `update-notifier`'s `got` and `responselike` instead of at `update-notifier`, 2.0.0 not nested under its
  `cacheable-request` (4 folders).
- Added in: 2dcff94f4 (#35); hosts on stop fixed in delta-derived-refusal-fix.
- Narrowed in delta70-rounds (laterRoundMerge): pair 49, pair 50 and pair 51 no longer stop.

#### `stop-not-settled`
- Why: placement did not settle (the rounds keep changing).
- Without it: the plan has no stable answer to write.
- Failing pair: none recorded.
- Hit on: pair 9; pair 72 (product-f) and pair 42 (product-e) until `root-peer-count-input-tree`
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
- Failing pair: pair 122: `react-intl-next` got a self copy with 3 nested
  `@formatjs` folders Yarn does not write (all 560 May DIFFs of a 90-day layout check)
- Hit on: pair 89 (`react-intl-next`)
- Hit on: pair 91 (nested `product-d/node_modules/react-intl-next`, where
  the count and the folder beside it disagree); passes since `alias-self-count-nested`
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
- Hit on: pair 123 (`.bin/npm-run-all`)
- Narrowed: binOrder.ts caps a folder new at B by the first folder that keeps the same locator (no `#`: no virtual
  instance or patch), since Yarn's locator map meets that locator there at the latest. Before, the cap was only the
  folder's own range, so a new provider below a new root folder had no upper bound. Pair:
  pair 71 (product-e; B adds mermaid): `.bin/json2csv` from
  `d3-dsv [478.5, Infinity], json2csv [4885, 4885]` to `d3-dsv [478.5, 4072]` (its `commander` 7.2.0 is in tree A at
  4072), so `json2csv` wins as in Yarn. Still stops for product-o on the same pair (`d3-dsv [262.5, 2778]` against
  `json2csv [2182, 2182]`): a new root folder's own place among the hoisted ones has no lower bound past the root's
  own dependencies without Yarn's hoist order at B.
- Widened (same change): a folder whose ident changes is placed like a new one, not at tree A's index. Its new locator
  is another hoister node, which the root may take at another point: on pair 124 (product-j)
  `node_modules/@playwright/test` (1.57.0 -> 1.62.1) goes from index 128 at A to 363 at B, so tree A's place gave
  `.bin/playwright` to `playwright` while Yarn links `@playwright/test` (a wrong link on the fast path, found by
  replaying the model on Yarn's tree B; it now stops).
- No longer hit on: pair 15 (product-f): `no lockfile entry for
  storybook@patch:storybook@npm%3A9.1.20#~/.yarn/patches/…::version=9.1.20&hash=681e9f`. A patched package with
  peers keeps its whole patch reference in its ident (parseEntry); the lookup in `treeDelta.ts:entryOf` only knew
  the ident cut down to the patch selector, so an unchanged lockfile entry newly in the plan was not found. It now
  tries the resolution line as written first (27 such patched idents in that pair's trees, typescript, zod and
  watchpack among them).
- Added in: 02b00a54a (iteration 2)
- Sub-cases (`stopSubcase`, `.bin` order only): `bin-provider-changed` (a provider folder is new or changed at B), `bin-providers-unchanged`.

#### `stop-other`
- Why: any other stop (a guard message no pattern above matches).
- Without it: n/a (a catch-all for the report).
- Failing pair: none recorded.
- Hit on: pair 125 (a core Yarn change before `stop-core-yarn-change` matched it)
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
| `stop-ap-yarn-state` | `ap-yarn-state-disabled` | planner/walkAtB.ts | the bake sorted workspaces with the monorepo's workspace-order plugin, but its disable variable is set |
| `stop-apply` | `archive-integrity-mismatch` | apply.ts | `cannot apply: the archive of x doesn't match the integrity in the lockfile (expected x, got x)` |
| `stop-apply` | `archive-own-node-modules` | apply.ts | `cannot apply: x has its own node_modules or .bin folder and goes to x folders: which one Yarn writes its archive into is not known here` |
| `stop-apply` | `bin-dir-becomes-link` | apply.ts | `cannot apply: x/node_modules/.bin: x becomes a link to x, whose .bin Yarn removes through it and writes back only in part` |
| `stop-apply` | `bin-provider-changed` | planner/applyPlan.ts | .bin order: a provider folder is new or changed at B |
| `stop-apply` | `bin-providers-unchanged` | planner/applyPlan.ts | .bin order: every provider folder is unchanged |
| `stop-apply` | `bin-shim-at-b` | apply.ts | `cannot apply: x/x is not a link (another tool wrote it) and a package at B provides that bin` |
| `stop-apply` | `bin-shim-listed` | apply.ts | `cannot apply: x/x is not a link (another tool wrote it) and x lists that bin` |
| `stop-apply` | `bin-two-providers-changed` | apply.ts | `cannot apply: two packages in x/node_modules provide the bin x` |
| `stop-apply` | `bin-two-providers-kept` | apply.ts | `cannot apply: two packages in x/node_modules provide the bin x` |
| `stop-apply` | `bin-workspace-drops-own` | apply.ts | `cannot apply: x/node_modules/.bin/x: the workspace drops its own bin, which shadowed x packages' at A: which one tree A's record holds is not known` |
| `stop-apply` | `clone-slot-write` | apply.ts | `cannot apply: could not write x into its clone slot: x` |
| `stop-apply` | `fetch-direct-download` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `fetch-soft-package` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `fetch-zip-route` | apply.ts | `cannot apply: could not fetch x: x` |
| `stop-apply` | `no-lockfile-entry` | apply.ts | `cannot apply: no lockfile entry for x` |
| `stop-dir-clone` | `nm-dir-clone` | planner/changedFiles.ts | `nmDirClone: Yarn clones package folders on macOS, and --delta writes hardlinks` |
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
| `stop-cycle-unreached` | `cycle-folder-stays` | planner/placement.ts | `x: its users at B (x) are kept only by each other, with no workspace reaching them (x stays after its users went)` |
| `stop-cycle-unreached` | `cycle-ident-elsewhere` | planner/placement.ts | `x: its users at B (x) are kept only by each other, with no workspace reaching them (x is also in x)` |
| `stop-cycle-unreached` | `cycle-not-in-lockfile-b` | planner/placement.ts | `x: its users at B (x) are kept only by each other, with no workspace reaching them (x is not in the lockfile at B)` |
| `stop-cycle-unreached` | `cycle-user-changes` | planner/placement.ts | `x: its users at B (x) are kept only by each other, with no workspace reaching them (x changes at B)` |
| `stop-delta-version` | `delta-version-changed` | planner/changedFiles.ts | `deltaVersion changed: the state file was baked with x, .yarnrc.yml at x has x` |
| `stop-derived-refusal-took-ident` | `placer-derived-refusal-parent-shadow` | placer.ts | `x: derived shadow refusal of x's x at x holds through its parents' own x, and whether a later round merges the copy into x is not known` |
| `stop-derived-refusal-took-ident` | `placer-derived-refusal-took-ident` | placer.ts | `x: derived shadow refusal of x's x at x: x takes x in its own pass, and whether a later round merges it depends on what it hoisted` |
| `stop-descriptor-gone` | `descriptor-in-lockfile-b` | planner/retargets.ts | B's lockfile still resolves the descriptor (the lockfile view misread it) |
| `stop-descriptor-gone` | `descriptor-not-in-lockfile-b` | planner/retargets.ts | B's lockfile no longer resolves the descriptor |
| `stop-delta-interrupted` | `delta-interrupted` | ci.ts | `the last --delta stopped part way: node_modules/.yarn-state.yml removed: the normal install writes every folder` |
| `stop-env-yarn` | `env-yarn-exists` | planner/changedFiles.ts | `.env.yarn exists (Yarn reads it into script environments)` |
| `stop-exact-forced` | `exact-forced` | planner/changedFiles.ts | `exact path forced (NM_DELTA_EXACT_FORCE)` |
| `stop-first-instance-order` | `first-instance-changes` | planner/walkAtB.ts | `x: the first instance to land in x's folder changes (x -> x), and only one of them gives x's peer x an ident the folders above do not hold: what hoist.ts drops with the merged instances is not modelled` |
| `stop-focus-class-unrecorded` | `focus-class-unrecorded` | planner/manifestChanges.ts | `focus: x becomes x at B, and tree A has no record of it` |
| `stop-focus-class-unrecorded` | `focus-cleared-no-self-link` | planner/workspaceEdits.ts | `focus: x becomes cleared at B, and tree A has no link of it to itself` |
| `stop-focus-workspace-pattern` | `focus-pattern-negated` | focus.ts | `focus: x has a negated workspaces pattern (not modelled)` |
| `stop-focus-workspace-pattern` | `focus-pattern-not-glob` | focus.ts | `focus: x has the workspaces pattern x (only '*', '?' and '**' globs below the workspace are modelled)` |
| `stop-gained-peer-provider` | `gained-dependency-not-in-lockfile-b` | planner/extensions.ts | `x gains x, and its dependency x@x is not in the lockfile at HEAD` |
| `stop-gained-peer-provider` | `gained-name-unknown` | planner/extensions.ts | tree A's record of the name could not be read |
| `stop-gained-peer-provider` | `gained-other-version-at-a` | planner/extensions.ts | compared against another version of the name |
| `stop-gained-peer-provider` | `gained-same-version-at-a` | planner/extensions.ts | compared against the same version at A |
| `stop-ghost-history` | `ghost-history` | planner/placement.ts | `x: Yarn's hoisting history (x merged into x) x` |
| `stop-ghost-history` | `ghost-nested-merge` | planner/placement.ts | `x: Yarn's hoisting history (x nested in x merged into x) leaves x in x, where the delta holds none (its x x stays nested while x holds x; not modelled)` |
| `stop-ghost-history` | `ghost-nested-merge-gone` | planner/placement.ts | `x: Yarn's hoisting history (x nested in x merged into x) left x in x with no user in tree A, which the delta keeps though that history does not repeat at B (not modelled)` |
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
| `stop-merged-records-missing` | `merged-records-missing` | planner/placement.ts | `x: x leaves x and merges into a folder it keeps, and the state file has no 'hu' and 'hx' records to tell whether that copy is still in Yarn's graph at B (bake tree A with this build)` |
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
| `stop-peer-provider-pass` | `passes-at-a-unknown` | planner/placementInputs.ts | `x: the hoisting passes of tree A cannot be told (x)` |
| `stop-peer-provider-pass` | `provider-pass-changes` | planner/placement.ts | `x: its hoisting pass at x changes (x -> x) above x, a package that peers on it` |
| `stop-peer-unknown` | `peer-ident-unknown-provider-changed` | planner/placement.ts | `x in x: cannot tell what its peer x resolves to after its provider changed` |
| `stop-peer-unknown` | `peer-ident-unknown` | planner/peerIdents.ts | `x in x: cannot tell what its peer x resolves to (x)` |
| `stop-peer-uses-not-settled` | `peer-uses-not-settled` | planner/placement.ts | `x in x: its peer uses of x did not settle (x, want x)` |
| `stop-peer-with-default` | `peer-default-changed-package` | planner/placement.ts | `x in x: an instance there gets no peer x and takes its own dependency on it (peer-with-default, not modelled)` |
| `stop-peer-with-default` | `peer-default-provider-changed` | planner/walkAtB.ts | `x: lists x as a dependency and a peer, and x above it gains or loses its own x (peer-with-default, not modelled)` |
| `stop-peer-with-default` | `peer-default-new-user` | planner/walkAtB.ts | `x: lists x as a dependency and a peer, and x newly depends on it (peer-with-default, not modelled)` |
| `stop-peer-with-default` | `peer-default-new-folder` | planner/placement.ts | `x in x: a folder new at B holds its own x and a peer use of it (peer-with-default, not modelled)` |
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
| `stop-round-one-root-changes` | `round-one-root-changes` | planner/placement.ts | `x: a new path inside a host takes x to <root> in Yarn's first round, and the root's folder of the name changes` |
| `stop-same-locator` | `placer-same-locator-below` | placer.ts | `x: same-locator rule below x: the virtual instance of a new folder is not known` |
| `stop-same-locator` | `placer-same-locator-new-pair` | placer.ts | `x: same-locator rule between x and x: the virtual instance of a new folder is not known` |
| `stop-same-locator` | `placer-same-locator-walk-from` | placer.ts | `x: same-locator rule at x: whether hoist.ts walks from it depends on the virtual instance of a new folder above` |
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
| `stop-tree-changed` | `yarn-state-changed` | planner/changedFiles.ts | `tree changed: node_modules/.yarn-state.yml changed since the bake (another install ran)` |
| `stop-tree-changed` | `delta-running` | ci.ts | `tree changed: another --delta run (pid <n>) is writing node_modules` |
| `stop-unsupported-source` | `apply-unsupported-source` | apply.ts | `cannot apply: x comes from an unsupported source (x)` |
| `stop-unsupported-source` | `entry-unsupported-source` | planner/entryChecks.ts | `new or changed package x comes from an unsupported source (x)` |
| `stop-walk-record-unusable` | `root-tie-record-unusable` | planner/walkAtB.ts | `root tie of x between x, which Yarn's walk at B may order otherwise from x on, and tree A's walk record is not usable (x)` |
| `stop-walk-record-unusable` | `walk-not-simulated` | planner/walkAtB.ts | `Yarn's walk at B cannot be simulated and tree A's walk record is not usable (x)` |
| `stop-walk` | `walk-name-not-in-tree-a` | planner/walkAtB.ts | the walk reaches a name tree A holds no package of |
| `stop-walk` | `walk-name-unknown` | planner/walkAtB.ts | tree A's record of the name the walk reaches could not be read |
| `stop-walk` | `walk-other-version-in-tree-a` | planner/walkAtB.ts | the walk reaches another version of a name tree A holds |
| `stop-walk` | `workspace-order-unknown` | planner/walkAtB.ts | `Yarn's workspace order at B is beyond walk.ts (a workspaces pattern it cannot match)` |
| `stop-working-tree-dirty` | `working-tree-dirty` | planner/changedFiles.ts | `the working tree's x differs from HEAD's (B is HEAD's commit)` |
| `stop-working-tree-dirty` | `working-tree-dirty-manifest` | planner/changedFiles.ts | `the working tree's x/package.json differs from HEAD's (B is HEAD's commit)` |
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
| `stop-peer-count-follows-pick` | `placer-peer-count-follows-pick` | placer.ts | `x: x goes from x to x, and the peer use of x at x resolves through x: its ident follows the pick` |
| `stop-peer-identity-pass` | `peer-identity-pass-unrecorded` | planner/placement.ts | `x at x: tree A's peer check took its x past the nearest folder of it, and its use at B has no such record` |
| `stop-peer-uses-stale` | `peer-uses-stale` | planner/placement.ts | `x in x: its peer uses of x (x) do not follow the uses resolving there (x)` |
| `stop-ws-record` | `ws-record-missing-cleared` | planner/workspaceEdits.ts | `workspace x is not in the state file` |

## Exact-path codes

When the planner stops and the exact path cannot stand in, the report also gives `exactStopSubcase`, the check in
`exact.ts` that stopped it (null otherwise). `stop` and `stopSubcase` still name the planner's stop.

| Code | Message |
|---|---|
| `exact-apply` | `cannot apply: x` (the writer refused, with no code of its own) |
| `exact-apply-<code>` | `cannot apply: x`, where `<code>` is the writer's `stop-apply` code (`exact-apply-fetch-zip-route`, say) |
| `exact-disk-lacks-folders` | `the disk lacks folders .yarn-state.yml lists (Yarn would write them again)` |
| `exact-disk-lacks-folders-at-b-root` | the same, read again at B's project root (a restored tree) |
| `exact-disk-lacks-folders-at-b` | the same, for a folder B's tree has (one it lacks, a workspace the checkout deleted, is left out of the plan) |
| `exact-nm-mode-changes` | `nmMode changes from x to x (Yarn installs everything again)` |
| `exact-no-cli` | `no command line to run the root install command in` |
| `exact-not-node-modules` | `nodeLinker is x at B` |
| `exact-resolution-stopped` | `the root install command stopped before its resolution step was done (exit code x: x)` |
| `exact-tree-errors` | `Yarn's package tree has errors: x` |
| `exact-yarn-state-unreadable` | `node_modules/.yarn-state.yml is missing or newer than this Yarn reads (Yarn installs everything again)` |
| `exact-yarn-state-unreadable-at-b-root` | the same, read again against B's project root when it differs from the cwd |

## Sources

- Rule-off checks: harness and per-pair results kept beside the monorepo checkout (not published),
  pairs picked from the runs below where each rule fired.
- Commit messages of the delta history (they name the failing pairs from 2026-12-02 on).
- CI byte checks: ci30sep (300 pairs, 2026-09-03 to 2026-10-02) and ci60par (600 pairs, October and November),
  with `NM_DELTA_RULES_OUT` on every pair.
- Local layout checks (layout180, compact90, the focused sweeps on the devbox and the investigation pairs).
