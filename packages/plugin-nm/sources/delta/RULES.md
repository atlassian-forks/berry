# `install --delta` rules: why each one exists

Every hand-written rule in [rules.ts](./rules.ts) (`RULES`) and every stop (`STOPS`), with the reason it was added
and an A -> B pair of AFM master commits that shows it. Add an entry here with every new rule or stop.

## How to read an entry

- **Without it:** what `--delta` does on the pair if the rule is taken out.
  - *wrong tree*: the fast path writes a `node_modules` that differs from a normal install.
  - *falls back*: the planner stops and the exact path or a full install runs instead. Slower, never wrong.
- **Failing pair:** a pair that went wrong before the rule existed. A layout or CI byte check recorded the
  difference, and the rule's commit fixed it.
- **Pair where it fires:** no failure was recorded when the rule was added (most rules from before the
  2026-12-02 rule register). The pair is one where the rule changed a decision and the tree still came out
  identical to a normal install, on a CI byte check (ci30sep, ci60par) or a local layout check. It has not been
  run with the rule turned off.
- **None recorded:** no saved run has the rule firing on AFM history.
- Pair labels are the harness names: `MMDD-HH+<offset>` takes A as the last first-parent master commit at that
  UTC time and B a number of hours (`+6h`) or first-parent commits (`+c189`) later. A `-rev` pair runs backwards
  (B older than A). A trailing `-c<n>` is a focused sweep (`afm install <product> --delta`).
- Commits: `e887863f` squashed 86 earlier commits; hashes before it are from the unsquashed history
  (`afm/install-delta` and the `s2/*` branches).

## Rules

### Inputs: Yarn's own files

#### `tooling-inert`
- Why: a `.yarnrc.yml`, Yarn bundle or plugin change that cannot change resolution or layout (for example
  `enableGlobalCache`, `npmPreapprovedPackages`, script metric plugins) sent every pair with it to a full
  install. Only files and settings Yarn loads for an install count now.
- Without it: falls back (full install).
- Pair where it fires: `00cccb3e5ac3 -> 2c1b308574ad` (1016-00+1h, `.yarn/plugins/platform/ap-yarn-state.js`
  changed).
- Added in: a614f8021 (W11).

#### `pkgext-change-followed`
- Why: a `.yarnrc.yml` `packageExtensions` edit changes the dependencies of the packages its selectors pick,
  while their lockfile entries stay the same. Those entries are treated as changed.
- Without it: wrong tree (the picked packages keep their old dependencies).
- Pair where it fires: `ef8635c4a599 -> 4ed1f0eb88ae` (1125-00+1h, `@post-office/shared-contracts`).
- Added in: a614f8021 (W11).

#### `pkgext-applied` (yarn-input)
- Why: Yarn applies `packageExtensions` to every package it resolves. A new or changed lockfile entry has to get
  the same extra dependencies, peers and peer meta before it is placed.
- Without it: wrong tree.
- Pair where it fires: `ef8635c4a599 -> 4ed1f0eb88ae` (1125-00+1h, `@post-office/shared-contracts`).
- Added in: 2b63129ad (W20).

### Inputs: packages

#### `local-file-rehash`
- Why: a `file:` package whose files changed resolves to a new hash at B. Yarn writes it again from the new
  archive.
- Without it: wrong tree (old files stay).
- None recorded.
- Added in: 10bb69e15 (W5b).

#### `portal-bins-relink`
- Why: a `portal:` whose `bin` entries changed gets its `.bin` links written again, as Yarn does.
- Without it: wrong tree (stale `.bin` links).
- None recorded.
- Added in: 10bb69e15 (W5b).

#### `node-version-changed`
- Why: Yarn's build hash includes the Node version, so another Node than the bake's rebuilds every built package
  and runs every workspace's install scripts again.
- Without it: wrong tree (native builds for the old Node).
- None recorded (CI runs one Node version).
- Added in: cf35d4e97 (W28b).

#### `platform-package-skipped` (yarn-input)
- Why: a package (or a dependency edge) whose `os`, `cpu` or `libc` excludes this machine is never installed by
  Yarn.
- Without it: wrong tree (packages for other platforms written).
- Pair where it fires: `2de5db57cdc0 -> 04b6e6c6d362` (1030-12+1h, `@oxlint-tsgolint/darwin-arm64` and friends).
- Added in: 87cf50135.

### Descriptors

#### `root-resolution-rewrite` (yarn-input)
- Why: a root `resolutions` entry rewrites a dependency's range before the lockfile lookup, in Yarn's
  `reduceDependency` order.
- Without it: falls back (the descriptor is not in the lockfile) or wrong tree.
- Pair where it fires: `d7ccfd9643dd -> 298052a90807` (1006-12+1h, `@compiled/react`).
- Added in: df581674a, 4574afe5f.

#### `singleton-workspace-range` (yarn-input)
- Why: AFM's focus-recursive singleton resolution turns a range for a singleton workspace into `workspace:^`.
- Without it: falls back or wrong tree (the npm copy instead of the workspace).
- Pair where it fires: `0d78211b9903 -> f5635db7dbe8` (1011-12+9h, `@atlaskit/feature-gate-js-client`).
- Added in: cb1bbff81.

#### `compat-patch-builtin` (yarn-input)
- Why: Yarn's plugin-compat wraps `typescript`, `resolve` and `fsevents` in a built-in `patch:` descriptor.
- Without it: falls back (the plain descriptor is not in the lockfile).
- Pair where it fires: `794e3ec98dae -> 09d3022e5e77` (0911-00+1h, `typescript`).
- Added in: 4574afe5f.

#### `root-protocol-range` (yarn-input)
- Why: AFM's `root:` protocol reads the range from the product manifest, then the root manifest.
- Without it: falls back (no range) or wrong tree.
- Pair where it fires: `f8020d5e7292 -> a40edf546be2` (1003-00+1h, `react-intl`, `@testing-library/react`).
- Added in: 4574afe5f.

#### `patch-bound-to-workspace`
- Why: a relative `patch:` range is keyed `::locator=<workspace that lists it>` in the lockfile.
- Without it: falls back (`stop-not-in-lockfile`).
- Pair where it fires: `b8b3e572c4c2 -> f1b7cda32764` (0921-00+9h, `@compiled/parcel-transformer`; this pair then
  took the exact path for another reason).
- Added in: f911a5888 (W13).

### Manifests and workspaces

#### `singleton-flip-reresolve`
- Why: when a workspace becomes or stops being a singleton, every use of its name resolves somewhere else.
- Without it: wrong tree.
- Pair where it fires: `149d317a032b -> dc6f9b123c6e` (1129-00+12h, `@atlassian/test-metrics`).
- Added in: cb1bbff81.

#### `root-resolutions-reresolve`
- Why: a changed root `resolutions` entry changes every use of that name, also where the lockfile diff does not
  show it.
- Without it: wrong tree.
- Pair where it fires: `3725e749351b -> 0c1300f6bc4d` (0913-12+12h, `focus-trap`).
- Added in: cb1bbff81, 76740b835 (W7).

#### `product-resolutions-reresolve`
- Why: a product manifest's `resolutions` entry decides what its `root:` users get.
- Without it: wrong tree.
- None recorded.
- Added in: f73b88a89.

#### `root-range-follow`
- Why: a workspace that uses a name through `root:` follows the root or product manifest's range. A change there
  changes the workspace's dependency without touching its manifest. This is the daily afm-i18n bump case.
- Without it: falls back (`stop-descriptor-gone`) or wrong tree.
- Pair where it fires: `65257eee750f -> 606a0a765cb5` (1005-00+1h, `@atlassian/afm-i18n-*`).
- Added in: cb1bbff81.

#### `ws-scripts-edited`
- Why: an added, edited or removed install script (`preinstall`, `install`, `postinstall`) runs as a normal
  install would run it. Before this, any script edit fell back.
- Without it: falls back.
- Pair where it fires: `5802a5fbbfa9 -> dc5766824c07` (1202-00+c365, `@product/avp`, `@product/flask`).
- Added in: f911a5888 (W13).

#### `ws-bin-changed`
- Why: a workspace's `bin` field changed, or a bin target file appeared or went in git. Its links and `.bin`
  entries are written again.
- Without it: wrong tree (stale or missing `.bin` links).
- Pair where it fires: `245c3996b4ee -> c16041b81425` (0920-00+6h, `@atlassian/feature-testing-coverage`).
- Added in: 2a543b12e (W6b).

#### `bin-clash-subtree-changed`
- Why: when two packages provide the same `.bin` name, Yarn links the one whose folder it creates last.
  Folders new below one provider change that order.
- Without it: wrong tree.
- Failing pair: `fa8e8d1cb5a0 -> f63eb705825c` (townsquare, 1104-12+12h-c465). Folders new below
  `node_modules/oas-resolver` made Yarn link root `.bin/resolve` to `resolve`; `--delta` kept tree A's
  `oas-resolver` link.
- Added in: 2613c457.

#### `dependencies-meta-built-changed`
- Why: a root `dependenciesMeta` `built` or `unplugged` flag changed. Packages that become built are built in
  every folder, as Yarn does. Before this, any such edit fell back.
- Without it: falls back.
- Pair where it fires: `d7ccfd9643dd -> c65c6d60844f` (1006-12+12h).
- Added in: 666c657c1, f911a5888 (W13).

#### `ws-removed`
- Why: a workspace removed, moved away or renamed takes its dependency uses with it.
- Without it: wrong tree (its dependencies stay placed as if it still used them).
- Pair where it fires: `3b875edfee43 -> a10c2e05b05d` (1115-12+9h, `jira/src/packages/platform/vr-testing-compat`).
- Added in: cb1bbff81.

#### `ws-added`
- Why: an added, moved-in or renamed workspace gets a container under its parent workspace and a use per
  dependency.
- Without it: wrong tree (nothing installed for it).
- Pair where it fires: `2d5c47aa7f88 -> 912fb1b28f86` (1103-12+1h,
  `jira/src/packages/servicedesk/cmdb-cdm-variant-config`).
- Added in: cb1bbff81.

#### `ws-moved-keeps-name`
- Why: a moved workspace that keeps its name makes every use of it resolve to the new folder.
- Without it: wrong tree (links to the old folder).
- Pair where it fires: `83bbabe26665 -> 692d699b2497` (1007-12+9h,
  `@post-office/message-template--trello-ws-deletion-boards-closed`).
- Added in: cb1bbff81.

#### `ws-added-peer-order` (yarn-input)
- Why: Yarn resolves a dependency's peer from the workspace's own dependency of that name, wherever the manifest
  lists it. The added-workspace loop decided each dependency's peers as it added it, so a peer listed later
  came out as not listed.
- Without it: wrong tree.
- Failing pair: `d40fb025fa5d -> 72ad89d3e4b6` (1119-12+c474). `confluence-frontend-server` moves to
  `confluence/next/packages`; its `connected-react-router` rose to the root past its peer `history` 4.7.2, where
  Yarn keeps it in `confluence`.
- Added in: c9d30289.

#### `ws-anonymous`
- Why: Yarn makes no link for a workspace without a `name`.
- Without it: wrong tree (an extra link).
- None recorded.
- Added in: ff9df39a8 (W25).

#### `peer-follows-rewrite`
- Why: a root `resolutions` edit that changes the lockfile key (`@types/react-dom` `~18.3.7` to a `patch:`)
  left the peer uses of the old descriptor at the old ident. At the root that ident outranked the real one, so
  every package peering on it skipped its first candidate.
- Without it: wrong tree.
- Failing pair: `5debfdb6f17b -> 631efc3b2702` (0922-00+6h, CI build 28436999 step 93: 40 folders differed,
  `navigation-system`, radix, reactflow, floating-ui, storybook router).
- Added in: a535d9edd.

#### `peer-self-held` (yarn-input)
- Why: the bake counts a package's own node as holding its name (`webpack` under the `webpack-5` alias). A peer
  re-decided at B looked only at folders.
- Without it: wrong tree.
- Failing pair: `e68daf4f22df -> d6700746113e` (0814-00+c428). `terser-webpack-plugin` 5 under studio's
  `webpack-5` saw webpack 4, lost its peer block and won studio's tie against 1.4.5.
- Added in: 1327b596.

#### `peer-unprovided-not-passed`
- Why: a declared peer that nobody provides to the user is not passed on. `peerSpecFor` treated every declared
  peer as passed on.
- Without it: wrong tree.
- Failing pair: `5debfdb6f17b -> 631efc3b2702` (0922-00+6h). An unchanged `@storybook/core` 6.5 in adminhub got
  its `builder-webpack5` peer decided at adminhub, and `core-server` 6.5 plus about 65 folders were nested in
  adminhub.
- Added in: 5ae9a79c8.

#### `retarget-peer-use`
- Why: when a descriptor resolves somewhere else, the peer uses of it must take what their provider now resolves.
- Without it: wrong tree.
- Pair where it fires: `622ed0002724 -> 63ad15e9e2c2` (0930-00+1h, `vega-lite`).
- Added in: e876d109b.

#### `portal-place`
- Why: a `portal:` inside the project is placed like a workspace, its dependencies in its own folder.
- Without it: falls back.
- None recorded.
- Added in: 10bb69e15 (W5b).

#### `portal-drop`
- Why: when a `portal:` inside the project goes or changes, its old dependency uses go.
- Without it: wrong tree.
- Pair where it fires: `e5e11b1a7ff1 -> 4f7202a544db` (1001-00+12h,
  `eslint-plugin-check-choreographer-usage`; this pair then took the exact path).
- Added in: 10bb69e15 (W5b).

#### `implicit-types-peers` (yarn-input)
- Why: Yarn adds an optional `@types/<peer>` peer for every peer a package declares. A new package needs them in
  the walk at B.
- Without it: wrong tree.
- Pair where it fires: `70b2bc3a1102 -> ddb4f399f142` (0929-12+3h, `@forge/metrics`, `@forge/api`).
- Added in: 25f3bb0d4 (W18).

### Walk order and ties

#### `root-walk-at-b`
- Why: when two versions tie for the root, Yarn takes the one its first-round walk meets first. A change to the
  walk's inputs can change that order, so the walk is simulated at B.
- Without it: wrong tree (tree A's order kept where B's differs).
- Pair where it fires: `2de5db57cdc0 -> 04b6e6c6d362` (1030-12+1h, `@oxlint-tsgolint/linux-x64`).
- Added in: baff0a4c5 (W17).

#### `root-tie-flip-reseed`
- Why: a root tie of a name nothing else touches can flip in the walk at B. The name has to be placed again.
- Without it: wrong tree.
- Pair where it fires: `2d5c47aa7f88 -> a65dd77565ea` (1103-12+12h, `mdn-data`).
- Added in: baff0a4c5 (W17).

#### `tie-window-new-ident`
- Why: a version new at B has no place in tree A's walk record. It takes the window its first user's walk gives
  it.
- Without it: falls back (`stop-tie-no-walk-order`).
- Pair where it fires: `ddfe7de17f2c -> e015b80b6899` (0907-12+3h, `@forge/auth`).
- Added in: 87cf50135. A later fix for a dependency Yarn had hoisted above the workspace: 3c76a1fd3 (reverse pair
  `334ed6e8b677 -> fe88ca00fbf6`, 1116-00+6h-rev, `human-signals` took the adminhub tie).

#### `root-walk-prefix-kept`
- Why: with the bake's walk record not usable, every root tie kept tree A's order although workspace edges
  changed. Yarn's walk at B equals tree A's up to the first changed key, so only ties after it can flip.
- Without it: wrong tree.
- Failing pair: `e5b88ce593aa -> 3aac295dc891` (0804-00+c475-pkgonly, a package-only B). `human-signals` 2.1.0
  kept the root where Yarn's walk at B puts 8.0.0 first.
- Added in: 0e5a4b0f8 (with `stop-walk-record-unusable`).

#### `nested-walk-at-b`
- Why: a tie below the root that tree A's recorded walk cannot order is ordered by a simulated walk at B.
- Without it: falls back (`stop-tie-no-walk-order`).
- Pair where it fires: `93f665f4dab2 -> 2de5db57cdc0` (1030-00+12h, `@graphql-tools/schema`).
- Added in: cb05eeade.

#### `nested-walk-changed-keeps`
- Why: a folder that holds another package at B makes its recorded walk unreliable, but only for keys the change
  can reach. The rest of the record still orders ties.
- Without it: falls back.
- Pair where it fires: `a9a6869c7f80 -> f292d9390fe3` (0905-00+3h, `@atlassian/io-ts-helpers`).
- Added in: 5c6ebf37f (W16), f831319e3 (W16b).

### Hoisting history (tree A's later rounds)

#### `recorded-refusal`
- Why: Yarn's last hoisting round refuses some moves (a dependency would resolve to another version). The final
  tree does not show them, so the bake records them and the placer refuses them again.
- Without it: wrong tree (for example `jira/node_modules/chalk` 4.1.2 would be hoisted to the root's copy).
- Pair where it fires: `99ecb759f253 -> 77ec81cad00a` (1010-00+12h, `lodash`, `uuid`).
- Added in: 9bfcf1b5c. A later fix for retargets: b6b206853 (`@whatwg-node/fetch` 0.10.8 -> 0.10.13, 1007-00).

#### `rename-keeps-refusal`
- Why: a version bump that renames an ident everywhere (same dependencies and peers, new ident new to the tree)
  dropped the use's refusals with the old ident.
- Without it: wrong tree.
- Failing pair: `4b84f648abd9 -> 0aec99f062a0` (post-office; also `4b84f648abd9 -> 0e3b314944cb` on post-office
  and townsquare). The lockfile dedupe moves `acorn` 8.18.0 to 8.19.0; terser 4's acorn lost its refusal and
  was hoisted to the root, and webpack 4's acorn 6.4.2 moved under webpack.
- Added in: ac8296f5.

#### `stale-shadow-refusal-dropped`
- Why: a recorded shadow refusal whose shadowing folder is gone at B no longer holds. The name is placed again.
- Without it: wrong tree (a package held back that Yarn now hoists).
- Pair where it fires: `71e001c05234 -> 7cd456ed7f1d` (0909-12+3h, `@ai-sdk/provider`).
- Added in: fb4f42359 (W10).

#### `round-one-move`
- Why: a refusal at a container that came from a later round's shadow does not hold in Yarn's first round. The
  use moves there, as in round one.
- Without it: wrong tree.
- Pair where it fires: `ac0c167d4326 -> b69be6e7d9df` (1116-12+1h, `restore-cursor`).
- Added in: before the rule register (squashed into e887863f).

#### `round-one-shut`
- Why: `round-one-move` read tree A's final chain only. In round one the user still hangs below the packages it
  was later hoisted out of, so a root refusal holds when every first-round path inside the host is shadowed.
- Without it: wrong tree.
- Failing pair: `62f0b5460b8a -> 51b55d41ca6c` (1102-12+12h, adminhub dropping `css-tree` 1.0.0-alpha21).
  `csso` 4.2.0's `css-tree` 1.1.3 never reaches the root in Yarn, because its round-one path runs through svgo
  1.x.
- Added in: 391b16469.

#### `round-one-route-to-root`
- Why: a new path inside a host can take a held-back dependency to the root in Yarn's first round. Its root
  refusal goes.
- Without it: wrong tree.
- Pair where it fires: `b5f4d8d8c4d0 -> ff950728f799` (1012-12+12h, `chalk`, `ansi-escapes`).
- Added in: da5654e83 (hc-jest5).

#### `round-one-reseed`
- Why: when a folder comes or goes inside a host under the root, its packages' root-refused dependencies are
  placed again.
- Without it: wrong tree.
- Pair where it fires: `41064d906654 -> 95ff6efe2577` (1127-00+1h, `balanced-match`).
- Added in: da5654e83 (hc-jest5).

#### `peer-record-kept-on-move`
- Why: when a peer name's folders move, every use below a moved folder lost its peer-check record. It stands
  when every folder the check compares resolves the peer from the same folder at A and at B.
- Without it: wrong tree.
- Failing pair: `0207230614b6 -> 831c47dd3a1c` (0915-12+9h, CI build 28436999 step 29; also +12h and
  0930-00+3h). Root's `@typescript-eslint/parser` 8.67.0 -> 8.69.0 dropped it for `eslint-module-utils` under
  studio's `eslint-plugin-import`.
- Added in: 8b092a72e.

#### `peer-record-other-ident`
- Why: a compared folder that changes ident, but holds another ident than the peer's source at A and at B, is
  another node on both sides. The comparison comes out as at A.
- Without it: wrong tree.
- Failing pair: `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189; also `3d233d12a72c -> 81e4145d2f6e`,
  0903-12+c65). `ajv` 8.17.1 -> 8.20.0 sent `ajv-keywords` 3.5.2 into `babel-loader`.
- Added in: f9f9f107.

#### `peer-record-kept-on-retarget`
- Why: a retargeted use (same descriptor, new version) lost its peer-check record even when its peer names and
  decisions did not change. The check never reads the target's version.
- Without it: wrong tree.
- Failing pair: `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189). `@babel/plugin-transform-optional-chaining`
  7.28.6 -> 7.29.7 nested under confluence's and volt's `jscodeshift`.
- Added in: f9f9f107.

#### `peer-decider-above-move`
- Why: a package with a peer on a moved name was decided again only when its own folder sat below the moved
  folder. One hoisted above it still has users below it that decide the peer through it.
- Without it: wrong tree.
- Failing pair: `67b5099ebb69 -> 9ed3c929b3ed` (0929-00+3h, CI build 28437059 step 62).
  `@atlassian/logging-opentracing` and `zipkin-transport-http` went to the root; Yarn keeps them under
  `@atlassian/koa-logging-opentracing`.
- Added in: ee127fe4c.

#### `workspace-walk-stale`
- Why: Yarn walks a workspace after the root's pass. When the root's folder of a name changes, the workspace's
  recorded walk can meet a subtree at another point.
- Without it: wrong tree.
- Failing pair: `34e2836e64b6 -> 288f86989fd1` (0928-00+1h, CI build 28437059 step 51). Root `@formatjs/intl`
  2.10.15 -> 3.1.8; `@formatjs/icu-skeleton-parser` landed under `@formatjs/intl`, Yarn puts it under
  `@formatjs/icu-messageformat-parser`.
- Added in: f3288a106.

#### `use-back-after-gap`
- Why: an unchanged package can leave its only folder for one round and come back. Its dependencies placed in
  that round dropped its uses and never got them back.
- Without it: wrong tree.
- Failing pair: `d362fe5d85c6 -> b7d5964a14b3` (0706-00+c252). `ssh2` 1.15.0 -> 1.17.0 at dockerode;
  `buildcheck` and the `node-gyp` nested in `cpu-features` lost their only user and went missing.
- Added in: 763ccd75.

#### `use-back-in-folder`
- Why: an unchanged user that left a folder in an earlier round (its parent was not placed yet) and is placed
  there again had its uses rebuilt from a template, without tree A's refusals.
- Without it: wrong tree.
- Failing pair: `cc197543816b -> 249b111b656c` (0908-00+9h, CI build 28436928 step 54; also +12h). `optimism`
  under `@post-office/message-template-contracts` lost its root refusal for `@wry/trie` 0.4.3.
- Added in: e91f01680.

#### `derived-shadow-refusal-root`
- Why: a subtree whose every folder is new at B has no tree A refusals. Yarn's first round refuses the root when
  every user path is shadowed.
- Without it: wrong tree.
- Failing pair: `0c7ce768d4f6 -> be3447b09fe8` (0821-00+c53). `@post-office/graphql-client` moves from a workspace
  to the registry; Yarn keeps `@wry/trie` 0.4.3 below `optimism` and puts 0.5.0 in the package's folder.
- Added in: 15a3cbc9; narrowed in 6157fdbb (a path through a folder at the root is open:
  `6a46b6bd7180 -> 022cc327bde0`, 0902-12+c189, `schema-utils` and `ajv`).

#### `derived-shadow-refusal`
- Why: a package new below an existing folder whose container holds another ident gets refusals derived for every
  folder above.
- Without it: wrong tree.
- Pair where it fires: `3b875edfee43 -> fe88ca00fbf6` (1115-12+12h, `@typescript-eslint/utils`).
- Added in: db46cd523 (W29).

#### `derived-shadow-refusal-open-container`
- Why: `derivedShadows` refused nothing when the container held no folder of the name before placement (its
  subtree moved there at B).
- Without it: wrong tree.
- Failing pair: `6a46b6bd7180 -> 022cc327bde0` (0902-12+c189). `latest-version` 5.1.0 under `update-notifier`.
- Added in: f9f9f107.

#### `history-changed-unsure`
- Why: when the users of a folder with recorded refusals change at B, those refusals may no longer hold. They are
  marked unsure instead of trusted.
- Without it: wrong tree.
- Pair where it fires: `71e001c05234 -> 7cd456ed7f1d` (0909-12+3h, `@atlassian/http-sanitizer`,
  `@atlassian/node-config`).
- Added in: da5654e83.

#### `unsure-refusals-agree`
- Why: unsure refusals are tried both ways. When every combination places the name alike, the answer stands.
- Without it: falls back (`stop-refusal-unsure`).
- Pair where it fires: `71e001c05234 -> 7cd456ed7f1d` (0909-12+3h).
- Added in: da5654e83.

#### `ghost-uses`
- Why: Yarn merges some nodes away during hoisting. The names those nodes had hoisted out still count as taken,
  though the final tree does not show them. The bake records them and they are placed with the name.
- Without it: wrong tree.
- Pair where it fires: `8b76e97a11a4 -> 94116df3a9ac` (1027-00+6h, `@storybook/blocks`, `@storybook/csf-plugin`).
- Added in: 079820982 (hc-history).

#### `history-region-kept`
- Why: below a history region (where Yarn's hoisting history decides the layout), tree A's folders stay as they
  are while nothing there changes.
- Without it: falls back (`stop-history-region`).
- Pair where it fires: `b8b3e572c4c2 -> 9acb94dbda6c` (0921-00+1h, `process-warning`; this pair then took the
  exact path).
- Added in: 079820982 (hc-history).

### Priorities and peers

#### `virtual-prio-set`
- Why: a package with peers has a virtual instance per peer set, and its hoist priority depends on whether a
  workspace shares that instance.
- Without it: wrong tree (ties broken with the wrong priority).
- Pair where it fires: `a6223eb74e50 -> e1c1ad59aa69` (1023-12+1h, `@typescript-eslint/utils`).
- Added in: a185425d3 (W23-27).

#### `virtual-prio-unknown`
- Why: when a virtual instance's priority is not known, the placer must win whatever it is, or stop.
- Without it: wrong tree.
- Pair where it fires: `75aec7e92f9c -> 1e38c197ca2f` (1124-12+1h, `@typescript-eslint/parser`).
- Added in: e8f3e6197 (W24b-26b).

#### `peer-provider-pass-changed`
- Why: Yarn tries the k-th candidate of every name in pass k, and a package with peers rises only once its peer
  has. A placed name that changes its pass above a package peering on it stops the planner.
- Without it: wrong tree.
- Failing pair: `ed85f8441151 -> 48e66347018d` (0923-00+3h, CI build 28437059 steps 2-5, also +6h, +9h, +12h).
  Removing a workspace (adfa8d19d4c1) made `@yarnpkg/cli` 3.8.0 rise one pass later; `--delta` kept the plugins
  that peer on it at the root.
- Added in: 877502578 (with `stop-peer-provider-pass`).

#### `peer-pass-wait`
- Why: a candidate whose peer reaches the container only in a later hoisting pass is skipped, as hoist.ts does.
- Without it: wrong tree.
- None recorded on a matching tree: it fired on `5debfdb6f17b -> 631efc3b2702` (0922-00+6h), which differed for
  the reason `peer-follows-rewrite` fixed.
- Added in: a185425d3 (W23-27).

#### `peer-check-tree-a`
- Why: hoist.ts lets a package rise past the folder that decides its peer only where the peer resolves the same.
  The bake records where that check passed, so a use can rise as in tree A.
- Without it: wrong tree.
- Pair where it fires: `506f9ad008fb -> cd4431d1dc51` (1020-00+3h, `@babel/preset-typescript`).
- Added in: 9bfcf1b5c.

#### `peer-provider-hoisted`
- Why: a passed-on peer hoisted out of its provider is decided where it now sits.
- Without it: wrong tree.
- Pair where it fires: `0d78211b9903 -> fa9b56a629fd` (1011-12+12h, `@babel/plugin-syntax-jsx`; this pair then
  took the exact path).
- Added in: 079820982 (hc-history).

#### `peer-user-node-rises`
- Why: when the user lists the peer itself and its own node of it sits higher, the target may rise that far.
- Without it: wrong tree.
- Pair where it fires: `bca2ed203d97 -> 93d098e0d6e4` (1106-12+9h, `@storybook/react`).
- Added in: 079820982 (a23d95922).

#### `peer-from-old-version`
- Why: a changed package keeps the peer uses its old version had in a folder.
- Without it: wrong tree.
- Pair where it fires: `b023d79f7ce0 -> 4b522f7084f5` (0925-12+6h, `@types/react`, `@types/react-router`).
- Added in: 25f3bb0d4 (W18).

#### `peer-new-folder-from-tree-a`
- Why: an unchanged user in a folder new at B takes the peer that tree A or the resolving uses agree on.
- Without it: wrong tree.
- Pair where it fires: `e5e11b1a7ff1 -> cf2529bdefaa` (1001-00+1h, `@types/react`, `react`).
- Added in: e876d109b.

#### `peer-follows-provider`
- Why: a workspace that drops or changes its own dependency on a name gives each of its dependencies peering on
  that name another peer. Those packages are unchanged, so their peer decisions stayed as in tree A.
- Without it: wrong tree.
- Failing pair: `53db16781907 -> 0a3c049adfd7` (0723-00+c2; also `ee4aed0c054b -> 6eb8432f295e`, 0804-12+c309).
  confluence's `terser-webpack-plugin` kept a peer use of `@swc/core` 1.15.32, which then tied 1.11.22 at the
  root; 62 folders differed.
- Added in: 38d85227 (registered in 39bda768).

#### `peer-uses-rebuilt`
- Why: the second half of the same fix. An unchanged user whose peer provider changed gets its peer uses rebuilt
  in every folder holding it.
- Without it: wrong tree.
- Failing pair: `53db16781907 -> 0a3c049adfd7` (0723-00+c2), as `peer-follows-provider`.
- Added in: 38d85227.

#### `peer-use-follows-merge`
- Why: the third half of the same fix. When a folder of an unchanged user goes and its instances merge into
  another of its folders, the peer use moves there.
- Without it: wrong tree.
- Failing pair: `53db16781907 -> 0a3c049adfd7` (0723-00+c2), as `peer-follows-provider`.
- Added in: 38d85227.

#### `peer-alternatives-agree`
- Why: a peer use whose ident is not known (two instances may land in its new folder) is placed once per
  combination. When every combination places the name alike, the answer stands.
- Without it: falls back.
- Pair where it fires: `ddfe7de17f2c -> e015b80b6899` (0907-12+3h, `typescript`).
- Added in: 135703368 (W8).

### Aliases, self references, locators

#### `alias-self-sync`
- Why: Yarn writes a copy of the package inside an npm alias folder (`<alias>/node_modules/<name>`) when the
  folder merged other references than its self node holds. Self references are kept in line with what the folder
  holds.
- Without it: wrong tree.
- Pair where it fires: `d7ccfd9643dd -> d028c0e35b55` (1006-12+3h, `react-focus-lock`).
- Added in: b22448911 (W14).

#### `alias-self-kept`
- Why: the instance count is wrong where the self node is the folder of the package's own name beside the alias
  folder, merging the same instances. Tree A's choice stands while those instances are tree A's.
- Without it: wrong tree.
- Failing pair: `7a3841e163fc -> f0c06fbb1a49` (0507-00+c19). Two added post-office workspaces take
  `react-intl-next`; `--delta` planned `node_modules/react-intl-next/node_modules/react-intl` and 3 nested
  `@formatjs` folders that Yarn does not write (all 560 May DIFF checks of layout90p).
- Added in: b0d016f8; narrowed in cc99fbb7 (`a22d10f36a0e -> 60f2b5f5fd9c`, 0602-00+c144, stopped where the
  count was right).

#### `alias-self-beside-moved`
- Why: when the instances merged into the folder beside an alias folder are not tree A's, the alias name is placed
  again so its self copy is decided again.
- Without it: wrong tree.
- Failing pair: `2957aeb99d3d -> d53bb49491da` (townsquare, 0918-00+3h-c182). An added workspace gives
  `react-intl-next` a third peer context; Yarn drops `react-intl-next/node_modules/react-intl`, `--delta` kept it.
- Added in: 323ce14d.

#### `alias-self-beside`
- Why: with the package's own folder of the same ident beside the alias folder, Yarn writes the self copy exactly
  when the two folders' instance sets differ. Used only when every alias user also uses the package by its own
  name with the same peers.
- Without it: wrong tree.
- Failing pair: `e8d2ba7f3245 -> 7c1eba6b877b` (platform, 0622-00+12h-c477). `--delta` missed
  `react-intl-next/node_modules/react-intl`.
- Added in: f83292a9.

#### `alias-self-copy-locator`
- Why: an alias folder's self copy is the same locator as the alias folder for the same-locator rule.
- Without it: wrong tree.
- None recorded.
- Added in: b22448911 (W14).

#### `workspace-path-alias` (yarn-input)
- Why: Yarn resolves `workspace:<path>` by folder, whatever the dependency is called. `lookupB` looked it up by
  name, so a workspace alias was "not in the lockfile at HEAD".
- Without it: falls back (exact path).
- Failing pair: `e9d45e888543 -> ff92a1cc9d95` (AFM ff92a1cc9d95 adds
  `@jira/platform__react-resource-router-legacy: workspace:jira/src/packages/platform/react-resource-router`).
  Every pair touching the alias after it did the same.
- Added in: f6410093.

#### `ws-own-link-kept`
- Why: a workspace's own link stays at the workspace and makes no folder.
- Without it: wrong tree (an extra folder).
- None recorded.
- Added in: ff9df39a8 (W25).

#### `new-folder-locator-by-ident`
- Why: a folder new at B has no recorded locator. For the same-locator rule it is matched by ident (its package
  has no peers).
- Without it: falls back (`stop-same-locator`).
- None recorded.
- Added in: e8f3e6197 (W24b-26b).

### Builds

#### `build-rename-rebuild`
- Why: a built package whose virtual instance may get another name gets another build hash, so it builds again.
- Without it: wrong tree (a stale build).
- Pair where it fires: `a251204aa85a -> 946472ca5313` (1028-00+6h, `lmdb`).
- Added in: d73cdfdff (W28).

#### `build-tree-rebuild` (yarn-input)
- Why: Yarn's build hash covers a package's dependency tree. When that tree changes, the package builds again in
  every folder.
- Without it: wrong tree (a stale build).
- Pair where it fires: `65257eee750f -> 7d6c1d006931` (1005-00+3h, `lmdb`).
- Added in: d73cdfdff (W28).

## Stops

A stop ends the planner. The exact path (Yarn's own resolution and hoist at B) stands in where it can,
otherwise the caller runs a full install. Without a stop, the fast path would guess. "Hit on" pairs are
from the same saved runs as above, and every one came out identical through the exact path or a full install.

| Stop | Why | Pair |
| --- | --- | --- |
| `stop-core-yarn-change` | a Yarn bundle, plugin or `.yarnrc.yml` change that is not inert can change anything; any bundle byte change counts (c1573989) | hit on `09877532bda1 -> ceeed1f0d550` (1009-12+3h, plugin `local-consumption-symlinks-reset.js`) |
| `stop-yarnrc-parse` | `.yarnrc.yml` does not parse, so no setting can be compared | none recorded |
| `stop-env-yarn` | `.env.yarn` changes Yarn's environment and is not tracked by the bake | none recorded |
| `stop-dir-clone` | macOS `nmDirClone`: Yarn clones package folders, the writer hardlinks them (2588ee83c) | none recorded (CI is Linux) |
| `stop-clone-missing-rev` | A or B is not in the clone and A could not be fetched (0b61576d) | none recorded |
| `stop-singleton-record` | the state file has no singleton record | none recorded |
| `stop-local-package` | a `file:` or `portal:` package Yarn would resolve differently (10bb69e15) | none recorded |
| `stop-pkgext-peers` | `packageExtensions` change peers, or the bake does not hold them | hit on `ef8635c4a599 -> 4ed1f0eb88ae` (1125-00+1h) |
| `stop-peers-changed-same-resolution` | a lockfile entry's peers change without a new resolution (3fe2c5c56) | none recorded |
| `stop-gained-peer-provider` | a changed package gains a dependency a sibling peers on; Yarn's peer pass then changes the sibling's virtual copy in place (851bef91f) | failing pair `d9d624b2b91e -> bf1716dc2c74` (1125-12+12h-rev, `@post-office/shared-contracts` gains `graphql`) |
| `stop-other-platform-used` | a new package for another platform is used where it cannot be dropped | none recorded |
| `stop-unsupported-source` | a new package from git, a tarball URL or `exec:` (c48ea960c) | none recorded |
| `stop-link-outside` | a new `link:` or `portal:` outside the workspaces, or linking out with dependencies | none recorded |
| `stop-portal` | a portal with peers, to a workspace folder, or without a parent record | none recorded |
| `stop-root-range` | a `root:` range does not resolve | none recorded |
| `stop-patch-range` | a `patch:` not over npm, or relative to a non-workspace | none recorded |
| `stop-resolution-range` | a `resolutions` entry is not a range Yarn takes | none recorded |
| `stop-manifest-config` | a workspace's `installConfig`, `os`, `cpu`, `libc` or `dependenciesMeta` optional changed | none recorded |
| `stop-ws-record` | a workspace or its parent has no state record | hit on `6fb391f622ab -> 53cff8ca00e7` (1009-00+6h, `jira/dev-tooling/packages/bucketing`) |
| `stop-no-container-record` | a folder has no state record | hit on `5af46c36acbb -> 41bc907dd427` (1102-00+6h) |
| `stop-descriptor-gone` | a descriptor no longer resolves but an unchanged user still uses it | hit on `8c7ccee9f453 -> b646670c04e0` (1005-12+6h, `@atlassian/afm-i18n-adminhub-translations`) |
| `stop-no-range` | no range for a dependency in its user's lockfile entry | none recorded |
| `stop-not-in-lockfile` | a descriptor is not in B's lockfile | hit on `b8b3e572c4c2 -> f1b7cda32764` (0921-00+9h, `@compiled/parcel-transformer` patch) |
| `stop-bake-unsupported` | the bake's self-check could not reproduce a name the change touches | none recorded |
| `stop-ap-yarn-state` | the bake sorted workspaces but `AFM_AP_YARN_STATE_DISABLE` is set | none recorded |
| `stop-walk-record-unusable` | tree A's walk record is not usable and a root tie may flip (0e5a4b0f8) | failing pair `e5b88ce593aa -> 3aac295dc891` (0804-00+c475-pkgonly, `human-signals`) |
| `stop-walk` | Yarn's walk at B cannot be simulated | none recorded |
| `stop-nested-walk-changed` | the walk at B that ordered a tie changes once placement settles (029c09af) | none recorded |
| `stop-peer-provider-pass` | a name packages peer on changes its hoisting pass above them (877502578) | failing pair `ed85f8441151 -> 48e66347018d` (0923-00+3h, `@yarnpkg/cli` plugins) |
| `stop-not-settled` | placement did not settle in 50 rounds | hit on `fa8e8d1cb5a0 -> f63eb705825c` (1104-12+12h) |
| `stop-alternatives-cap` | more than 16 combinations of unknown peer uses; a bounded proof was tried and reverted (4f61425c3: 84 of 137 DIFF) | hit on `0d78211b9903 -> fa9b56a629fd` (1011-12+12h, `@babel/core`) |
| `stop-placement-depends-on-peer` | the placement depends on which peer an unknown peer use takes | none recorded |
| `stop-two-peer-idents` | a user takes two idents of a peer in one folder | none recorded |
| `stop-peer-unknown` | what a changed package's peer resolves to cannot be told | none recorded |
| `stop-peer-uses-not-settled` | a changed package's peer uses do not match its final folders | none recorded |
| `stop-ghost-history` | a merged-away node's history changes at B | none recorded |
| `stop-history-region` | something changes inside a history region | hit on `b8b3e572c4c2 -> 9acb94dbda6c` (0921-00+1h, `process-warning`) |
| `stop-tie-no-walk-order` | a tie without Yarn's walk order at that container | hit on `a8d86fe6554c -> 2212f766acbb` (0916-00+1h, `wsl-utils`) |
| `stop-prio-unknown` | a tie whose virtual-instance priority is not known | none recorded |
| `stop-same-locator` | the same-locator rule needs a new folder's virtual instance | none recorded |
| `stop-refusal-unsure` | an unsure refusal decides the container | hit on `37487e4e4a94 -> d397aea04db3` (0916-12+9h, `pino-pretty`) |
| `stop-round-one-root-changes` | a first-round path takes a dependency to the root, and the root's folder changes | none recorded |
| `stop-alias-self-copy` | whether Yarn writes an alias folder's self copy cannot be told (b0d016f8) | hit on `a22d10f36a0e -> 60f2b5f5fd9c` (0602-00+c144, `react-intl-next`) |
| `stop-alias-own-package` | a name would go into a folder of the same package under another name | none recorded |
| `stop-placer-other` | another placer limit (two idents in a container, an unresolved use, a merged node keeps the name) | none recorded |
| `stop-apply` | the writer refused (a fetch, or a `.bin` order it cannot tell) | hit on `a068a735f8c7 -> 9ec6a3f0608c` (1019-12+3h, `.bin/npm-run-all`) |
| `stop-exact-forced` | testing only: the exact path is forced | n/a |
| `stop-state-file` | the state file is missing, of another format, without its bake commit, or not tree A's | none recorded |
| `stop-other` | any other stop | hit on `b265428658d2 -> 094a343aa36a` (1002-00+6h, core Yarn change before `stop-core-yarn-change` matched it) |

## Sources

- Commit messages of the delta history (they name the failing pairs from 2026-12-02 on).
- CI byte checks: ci30sep (300 pairs, 2026-09-03 to 2026-10-02) and ci60par (600 pairs, October and November),
  with `NM_DELTA_RULES_OUT` on every pair.
- Local layout checks (layout180, compact90 and the investigation pairs), and the focused sweeps' PR notes
  (berry PRs #32 to #34).

These runs used older bundles. A rule that fired there may fire on other pairs today.
