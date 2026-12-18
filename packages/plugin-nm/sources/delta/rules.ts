// `install --delta`: a register of the hand-written code paths (rules) the planner takes for specific scenarios,
// beyond the generic one (read the lockfile and manifest diff, find the changed names, place them as hoist.ts does in
// the plain case, write). Opt-in: with NM_DELTA_RULES_OUT=<file> unset nothing is recorded and nothing else changes
// (ruleHit returns at once). No Yarn imports: placer.ts calls it.
//
// RULES.md lists why each rule and stop was added and an AFM pair that shows it; add an entry with every new id.
//
// Output (NM_DELTA_RULES_OUT=<file>): one line of JSON, written whatever the route, so a CI log can carry it as
//   echo "NM_DELTA_TRIAL RULES $(cat "$NM_DELTA_RULES_OUT")"
//   {"v":1,"a":"<A sha>","b":"<B sha>","route":"fast"|"replay"|"full",
//    "stop":null|{"id":"stop-...","reason":"<guard message>","exactEligible":true|false},
//    "rules":{"<id>":{"count":<distinct names>,"hits":<times taken>,"examples":["<name>", ... up to 5]}, ...},
//    "shadow":{"<id>":{"count":<distinct names>,"examples":["<name>: <what differs>", ... up to 5]}, ...}}
// shadow: a rule being replaced still computes its decision and logs where it differs from the new mechanism's (the
// key is there only when something was logged).
// route: fast = --delta's own plan; replay = a stop the replay path stands in for (Yarn's hoist of tree B; exactEligible
// keeps its old name: the replay path took it); full = a normal install. Each name's last placement counts.
// Kinds (RULES[id].kind): `yarn-input` copies how Yarn reads B's inputs (part of the generic path); the rest are
// scenario-specific; `stop-*` ids name the guard that ended the planner.
//
// A hit means the branch was taken and changed the decision or the outcome against the generic path, not that it was
// evaluated. Stops (guards that end the planner) are classified once, from their message (stopRuleOf).

/** kind: `yarn-input` = a hand-written copy of how Yarn itself reads B's inputs, taken on any run that meets the
 * input (counted, but part of the generic path); `custom` = a scenario-specific branch */
export type RuleInfo = {d: string, at: string, kind?: `yarn-input`};

export const RULES: Record<string, RuleInfo> = {
  // inputs: Yarn's own files
  [`pkgext-change-followed`]: {d: `.yarnrc.yml packageExtensions changed: the entries the changed selectors pick are treated as changed entries`, at: `planner/extensions.ts:followExtensions (W11 packageExtensions)`},
  [`pkgext-applied`]: {d: `packageExtensions add a dependency, peer or peer meta to a new or changed lockfile entry before it is placed`, at: `planner/extensions.ts:makeExtend`, kind: `yarn-input`},
  // inputs: packages
  [`local-file-rehash`]: {d: `a file: package resolves to a new hash at B (its files changed): rewritten from its new archive`, at: `planner/sourceDelta.ts:readSourceDelta (local packages)`},
  [`portal-bins-relink`]: {d: `a portal's bins changed: its link is written again`, at: `planner/sourceDelta.ts:readSourceDelta (local packages)`},
  [`node-version-changed`]: {d: `another Node version than the bake: every built package and scripted workspace builds again`, at: `planner/stateFile.ts:openState (nodeChanged)`},
  [`platform-package-skipped`]: {d: `a new or changed package (or a dependency edge) for another platform is not installed`, at: `planner/changedPackages.ts:changePackages (isCompatible)`, kind: `yarn-input`},
  // descriptors
  [`root-resolution-rewrite`]: {d: `a root manifest resolutions entry rewrites a dependency's range before lookup`, at: `planner/manifestChanges.ts:readManifestChanges`, kind: `yarn-input`},
  [`singleton-workspace-range`]: {d: `focus-recursive's singleton resolution turns a range into workspace:^`, at: `planner/manifestChanges.ts:readManifestChanges`, kind: `yarn-input`},
  [`compat-patch-builtin`]: {d: `typescript, resolve or fsevents gets Yarn's built-in compat patch descriptor`, at: `planner/manifestChanges.ts:descriptorForUnbound`, kind: `yarn-input`},
  [`root-protocol-range`]: {d: `an AFM root: range is read from the product, then the root manifest`, at: `planner/manifestChanges.ts:toDescriptor`, kind: `yarn-input`},
  [`patch-bound-to-workspace`]: {d: `a relative patch: range is bound to the workspace that lists it (::locator=)`, at: `planner/manifestChanges.ts:bindPatch`},
  // manifests and workspaces
  [`singleton-flip-reresolve`]: {d: `a workspace becomes or stops being a singleton: every use of its name is resolved again`, at: `planner/manifestChanges.ts:readManifestChanges (manifest changes)`},
  [`root-resolutions-reresolve`]: {d: `a root resolutions entry changed: every use of that name is resolved again`, at: `planner/retargets.ts:reResolve`},
  [`product-resolutions-reresolve`]: {d: `a product manifest resolutions entry changed: the product's root: users are resolved again`, at: `planner/retargets.ts:reResolve`},
  [`root-range-follow`]: {d: `a root or product manifest dependency changed: workspaces using it through root: take the new range`, at: `planner/retargets.ts:retargetUses (root: users)`},
  [`ws-scripts-edited`]: {d: `a workspace's install scripts were added, edited or removed`, at: `planner/manifestChanges.ts:readManifestChanges (scriptsB)`},
  [`ws-bin-changed`]: {d: `a workspace's bin field changed, or a bin target file was added or removed in git: its links and .bin entries are written again`, at: `planner/manifestChanges.ts:readManifestChanges (binChangedWorkspaces)`},
  [`bin-clash-subtree-changed`]: {d: `a folder comes, goes or changes below a provider of a .bin name two packages share (or in its scope): the clash is decided again at B, or the planner stops`, at: `planner/applyPlan.ts:applyPlan (binClashes)`},
  [`bin-order-replay`]: {d: `a .bin name two packages share in one node_modules goes to the provider Yarn creates last (first from Yarn 4.18) in tree B, replayed from B's walk graph with Yarn's hoister (hoistReplay.ts)`, at: `planner/applyPlan.ts:applyPlan (replayCreated)`},
  [`replay-b-unused`]: {d: `tree B's replay cannot be used (the bake did not verify it, B changes what it cannot rebuild, or its folders are not the plan's): the .bin picks use tree A's order model, and a stop it would answer stands`, at: `planner/replayB.ts:replayAtB, planner/applyPlan.ts:applyPlan (replayMatches)`},
  [`placement-replay`]: {d: `a name the placer cannot decide (a tie without Yarn's walk order, more peer-use combinations than it tries, or combinations that disagree): its folders come from tree B's replay (planner/replayB.ts), and the whole plan must be the replay's tree B`, at: `planner/placement.ts:place`},
  [`replay-from-yarn`]: {d: `the replay path's tree B from Yarn's own resolution of B and its hoist (planner/replayYarn.ts), where the walk record's rebuild has no input: a stop the planner went past (deferToReplay), tree B's walk stopping, or a bake that did not verify the rebuild`, at: `planner/replayRoute.ts:replayRoute`},
  [`replay-from-lockfile`]: {d: `the replay path's tree B from Yarn's hoist of an input built straight from B's lockfile and workspace manifests (planner/lockGraph.ts), where the walk record's rebuild has none; Yarn's own resolution only where that cannot be built`, at: `planner/replayRoute.ts`},
  [`replay-deferred-stop`]: {d: `a stop whose case the planner cannot model but that only decides tree B (a new virtual copy, a descriptor gone, a workspace's class, installConfig or removal): recorded, the planner goes on for the writer's inputs, and tree B comes from Yarn's resolution (replay-from-yarn)`, at: `planner/common.ts:deferToReplay`},
  [`dependencies-meta-built-changed`]: {d: `the root dependenciesMeta built or unplugged flags changed: packages turning built build in every folder`, at: `planner/manifestChanges.ts:readManifestChanges (dependenciesMeta)`},
  [`ws-removed`]: {d: `a workspace was removed, moved away or renamed: its uses go`, at: `planner/workspaceEdits.ts:editWorkspaces (wsRemoved)`},
  [`ws-added`]: {d: `a workspace was added, moved here or renamed: a container under its parent workspace with a use per dependency`, at: `planner/workspaceEdits.ts:editWorkspaces (wsAdded)`},
  [`ws-moved-keeps-name`]: {d: `a moved workspace keeps its name: every use of it now resolves to the new folder`, at: `planner/workspaceEdits.ts:editWorkspaces (wsAdded)`},
  [`ws-added-peer-order`]: {d: `an added workspace's dependency with peers takes its peer decisions once all the workspace's dependencies are in, so a peer it lists later still counts as listed`, at: `planner/workspaceEdits.ts:editWorkspaces (wsAdded)`, kind: `yarn-input`},
  [`ws-anonymous`]: {d: `an added workspace without a name gets no link of its own`, at: `planner/workspaceEdits.ts:editWorkspaces (wsAdded)`},
  [`peer-follows-rewrite`]: {d: `a peer use of a descriptor gone at B, with no provider in its folder chain, takes the one descriptor every regular use of it was rewritten to (resolutions edit, root: follow)`, at: `planner/retargets.ts:retargetUses (retarget)`},
  [`peer-self-held`]: {d: `a peer re-decided at B resolves to a folder's own package through its self reference (webpack under the webpack-5 alias), as the bake's holdsAt has it`, at: `planner/peerDecisions.ts:peerSpecFor (holdsAtB)`, kind: `yarn-input`},
  [`peer-unprovided-not-passed`]: {d: `a peer re-decided at B for an unchanged user in a folder tree A had: a declared peer nobody provides to it there (no peer use) is not passed on, as the bake writes it`, at: `planner/peerDecisions.ts:peerSpecFor`},
  [`peer-unprovided-new-folder`]: {d: `a peer re-decided at B for an unchanged user in a folder only B has: when no regular use resolving to the folder lists the peer or passes it on, it is not passed on`, at: `planner/peerDecisions.ts:unprovidedAtB`},
  [`retarget-peer-use`]: {d: `a descriptor now resolves elsewhere and a peer use of it takes what its provider resolves`, at: `planner/retargets.ts:retargetUses (retarget)`},
  [`portal-place`]: {d: `a portal inside the project is placed like a workspace (its dependencies in its own folder)`, at: `planner/changedPackages.ts:placePortal`},
  [`portal-drop`]: {d: `a portal inside the project goes or changes: its old dependency uses are dropped`, at: `planner/changedPackages.ts:dropPortal`},
  [`implicit-types-peers`]: {d: `a new package's peers gain Yarn's implicit optional @types peers in the walk at B`, at: `planner/walkAtB.ts:firstB entriesOf`, kind: `yarn-input`},
  // walk order and ties
  [`root-peer-count-input-tree`]: {d: `the root counts a package's peer use for the idents its instances get in Yarn's input tree (its users' own dependency, followed through users that pass it on), not the folder's`, at: `placer.ts:placeOnce (peerIdentsOfUser) + planner/placementInputs.ts:peerIdentsOfUser`, kind: `yarn-input`},
  [`walk-peer-entry-at-b`]: {d: `a key's peer that no instance resolved in tree A gets an entry in B's walk graph when a parent gains the name at B (its instances then resolve it, and Yarn counts the peer use)`, at: `planner/walkAtB.ts:firstB (openPeers)`},
  [`walk-known-ident-new-alias`]: {d: `a package new at B under an alias, which tree A holds under another name: B's walk graph takes its edges from its lockfile entry at B, not tree A's keys`, at: `planner/walkAtB.ts:firstB`},
  [`root-walk-at-b`]: {d: `the walk inputs changed: Yarn's first-round walk from the root is simulated at B and orders a root tie`, at: `planner/walkAtB.ts:firstB (walk.ts walkFirst) + placer.ts:placeOnce`},
  [`root-tie-flip-reseed`]: {d: `a root tie of a name nothing else touches flips in the walk at B: the name is placed again`, at: `planner/walkAtB.ts:firstB`},
  [`tie-window-new-ident`]: {d: `a tie with an ident new at B is ordered by the window its first user's walk gives it`, at: `placer.ts:placeOnce (windowAt)`},
  [`workspace-self-entry-first`]: {d: `a dependency a workspace adds at B goes after its self entry when it has one, else first, and its self entry goes first (Yarn's order), not after index 0 in descriptor order`, at: `walk.ts:insertAddedEntry (planner/walkAtB.ts:firstB edgeChanges)`},
  [`root-walk-prefix-kept`]: {d: `tree A's walk record is not usable while the walk's inputs change: A's root order stands for ties with at most one ident at or after the first changed key`, at: `planner/walkAtB.ts:firstB + placer.ts:orderKnown (rootKnownBefore)`},
  [`peer-use-stale-root`]: {d: `a folder right below the root keeps tree A's peer use of a name whose root folder now holds what the folder's users give: the root's count is Yarn's, so the stale use sways nothing`, at: `planner/placement.ts:checkPeerUsesFollow`},
  [`root-users-at-b`]: {d: `the root's users of a name's idents are Yarn's preference map's at B (walk.ts walkFirst on B's walk graph, peer uses counted for the peer the input tree gives), where the uses the delta has count otherwise`, at: `planner/walkAtB.ts:rootUsersB + placer.ts:placeOnce (yarnUsers)`},
  [`nested-walk-at-b`]: {d: `a tie below the root that tree A's recorded walk cannot order is ordered by a simulated walk at B`, at: `placer.ts:placeOnce (walkB) + planner/walkAtB.ts:nestedB`},
  [`nested-walk-changed-keeps`]: {d: `a folder holds another package at B: its recorded walk order is kept only for keys the change cannot reach`, at: `placer.ts:placeOnce (walkChanged/walkKeeps) + planner/walkWindows.ts:walkAt`},
  // hoisting history (tree A's later rounds)
  [`recorded-refusal`]: {d: `a move Yarn's last round refused in tree A (bake record) is refused again`, at: `placer.ts:blocked (mmb)`},
  [`rename-keeps-refusal`]: {d: `a version bump renames an ident everywhere (same dependencies and peers, the new ident new to the tree): a use's refusals at folders that held its old ident stand for the new one`, at: `planner/placement.ts:place (renameKept)`},
  [`stale-shadow-refusal-dropped`]: {d: `a recorded shadow refusal whose shadowing folder is gone at B is dropped and the name placed again`, at: `placer.ts:placeName`},
  [`round-one-move`]: {d: `a refusal at a container came from a later round's shadow: the use moves there as in Yarn's first round`, at: `placer.ts:roundOneMove`},
  [`round-one-shut`]: {d: `a refusal at the root holds because every first-round path inside the host is shadowed`, at: `placer.ts:roundOneMove (r1Shut) + planner/placement.ts:roundOneRoute`},
  [`round-one-route-to-root`]: {d: `a new path inside a host takes a held-back dependency to the root in Yarn's first round: its root refusal is dropped`, at: `planner/placement.ts:place (roundOneRoute)`},
  [`self-reference-retarget`]: {d: `a package's dependency on its own name that resolved to itself (no use in tree A) retargets to another version: it becomes a regular use`, at: `planner/retargets.ts:retargetUses`},
  [`dependency-is-peer`]: {d: `a changed package lists a name as a dependency and a peer: Yarn's virtual package takes the peer, so the dependency gets no use`, at: `planner/changedPackages.ts`},
  [`root-freed-path-shut`]: {d: `the root's ident at A goes at B; a use whose every first-round path inside its host is shadowed is refused the root`, at: `planner/placement.ts:place (roundOneRoute)`},
  [`derived-refusal-own-copy`]: {d: `a container copy of the use's ident new at B does not end the derived refusal: the placer decides it through laterRoundMerge`, at: `planner/placementInputs.ts:derivedShadows`},
  [`later-round-merge-dependency-into-folder`]: {d: `a copy's dependency with no folder placed for it yet goes into the copy's free parent folder, which T does not offer: the copy does not merge`, at: `planner/placement.ts:laterRoundMerge`},
  [`later-round-merge-unprovided-peers`]: {d: `a copy's dependency whose peers no folder from the copy up provides counts as hoisted out (laterRoundMerge)`, at: `planner/placement.ts:laterRoundMerge`},
  [`round-one-path-peer-copy`]: {d: `a first-round path passes a copy the root also holds by ident but that stays in its folder at B (another peer instance): the path stays open`, at: `planner/placement.ts:place (roundOneRoute)`},
  [`root-other-path-shut`]: {d: `tree A's root held another ident (still used at B); a use whose every first-round path inside its host is shadowed is refused the root`, at: `planner/placement.ts:place (roundOneRoute)`},
  [`peer-unprovided-changed-package`]: {d: `a changed package's instance in a folder gets a peer only when a regular use resolving there lists it or passes it on (no tree A peer uses to read)`, at: `planner/peerDecisions.ts:unprovidedPeer`},
  [`round-one-closed-copy-merges`]: {d: `a use refused the root by round-one-path-closed lands with a clear path to the root holding its ident: a later round merges it there`, at: `planner/placement.ts:place (placeChecked)`},
  [`peer-dependent-edge-reseed`]: {d: `a user whose ident stays moves its dependency between idents with peers: those peers gain or lose a peer dependent, so they are placed again`, at: `planner/walkAtB.ts:firstB`},
  [`root-other-shut-copy-merges`]: {d: `a use refused the root by root-other-path-shut or root-freed-path-shut lands with a clear path to the root holding its ident: a later round merges it there`, at: `planner/placement.ts:place (placeChecked)`},
  [`round-one-path-closed`]: {d: `the last unshadowed first-round path inside a host to the root closes at B: the use is refused the root`, at: `planner/placement.ts:place (roundOneRoute)`},
  [`round-one-reseed`]: {d: `a folder comes or goes inside a host under the root: root-refused dependencies of its packages are placed again`, at: `planner/placement.ts:place (roundOneSeeds)`},
  [`peer-record-kept-on-move`]: {d: `a peer's folders move, but none that the use's peer check up to tree A's placement compares: tree A's record of where the check passed stands`, at: `planner/placement.ts:place (phStands)`},
  [`peer-record-other-ident`]: {d: `a peer's ident changes at a folder the use's peer check compares, but that folder holds another ident than the peer's source at A and at B: the comparison comes out as at A and tree A's record stands`, at: `planner/placement.ts:place (phStands)`},
  [`peer-record-kept-on-retarget`]: {d: `an unchanged descriptor resolves to another version with the same peer names and peer decisions: tree A's record of where the use's peer check passed stands`, at: `planner/retargets.ts:retargetUses (retarget)`},
  [`peer-decider-above-move`]: {d: `a package with a peer on a moved name sits above the moved folder while users below it decide the peer through it: its uses there are decided and placed again`, at: `planner/placement.ts:place (movedBelow)`},
  [`workspace-walk-stale`]: {d: `the root's pass leaves other packages of a name inside a workspace at B: a tie its recorded walk orders is ordered by the walk at B, or the planner stops`, at: `placer.ts:placeOnce (walkStale) + planner/walkWindows.ts:wsWalkAt`},
  [`use-back-after-gap`]: {d: `an unchanged user that left, in an earlier round, every folder it used a name from gets back the uses it had when it is placed again (none of the name's uses named it any more)`, at: `planner/placement.ts:place (awayByName)`},
  [`use-back-in-folder`]: {d: `an unchanged user that left a folder in an earlier round and is placed there again gets back the use it had, with tree A's refusals and peer record`, at: `planner/placement.ts:place (awayUses)`},
  [`derived-shadow-refusal-root`]: {d: `a new folder whose every folder up to the root is new at B, the root holding its ident: a refusal at the root derived when every user path is shadowed`, at: `planner/placementInputs.ts:derivedShadows`},
  [`derived-shadow-refusal`]: {d: `a new folder below an existing one whose container holds another ident: refusals derived for every folder above`, at: `planner/placementInputs.ts:derivedShadows`},
  [`derived-refusal-parent-shadow-merged`]: {d: `a derived refusal derived-refusal-parent-shadow keeps, at a folder holding the use's own ident: a later round merges the copy the use's own pass took below into that folder (laterRoundMerge), so the refusal goes`, at: `placer.ts:placeName (parentShadow)`},
  [`derived-refusal-parent-shadow`]: {d: `a derived refusal whose user's every input-tree parent holds another ident of the name as its own dependency, resolving at the refused folder or below: Yarn's first round meets the user below them, so the refusal holds whatever lies between at B`, at: `placer.ts:placeName (parentShadow)`},
  [`derived-refusal-copy-kept`]: {d: `a folder took the use's own ident below a derived shadow refusal, and a dependency the copy hoisted resolves to another ident from the refused folder: hoist.ts's mismatch check keeps the copy in every later round`, at: `placer.ts:placeName + planner/placement.ts:place (laterRoundMerge)`},
  [`round-one-copy-shut`]: {d: `a copy a later round merges above a folder hung below it in the folder's first-round pass with a dependency hoisted above it, and a use below resolves two or more folders above its own: the folder never takes another ident of that dependency`, at: `placer.ts:placeOnce + planner/placement.ts:place (roundOneShutOf)`},
  [`derived-refusal-copy-merged`]: {d: `a folder took the use's own ident below a derived shadow refusal, and every dependency the copy hoisted resolves alike from the refused folder (or a folder above it), which holds the same ident: a later round merges the copy there`, at: `placer.ts:placeName + planner/placement.ts:place (laterRoundMerge)`},
  [`derived-shadow-refusal-open-container`]: {d: `a new folder below an existing one whose container holds no folder of the name before placement (its subtree moved there at B): refusals derived for every folder above, standing only while a folder between holds another ident once placed`, at: `planner/placementInputs.ts:derivedShadows + placer.ts:placeName`},
  [`history-changed-unsure`]: {d: `the users of a folder with recorded refusals change at B: those refusals are of unsure standing`, at: `planner/placement.ts:historyChanged`},
  [`unsettled-placed-again`]: {d: `a placement that could not tell is made once more against the settled layout, and can tell then`, at: `planner/placement.ts:place`},
  [`unsure-refusals-agree`]: {d: `refusals of unsure standing: every combination places the name alike, so the answer stands`, at: `planner/placement.ts:placeWith`},
  [`ghost-uses`]: {d: `uses of nodes Yarn merged away in tree A (bake record) are placed with the name`, at: `planner/placementInputs.ts:ghostUsesOf + placer.ts:ghostPlacerUses`},
  [`history-region-kept`]: {d: `below a history region tree A's folders are kept as they are`, at: `planner/placement.ts:place (r.hist)`},
  // priorities and peers
  [`virtual-prio-set`]: {d: `a package with peers gets its virtual instance's hoist priority from whether a workspace shares the instance`, at: `planner/placement.ts:place (virtual priority)`},
  [`virtual-prio-instance`]: {d: `a virtual instance's hoist priority the peer idents cannot give, from the instance model (each peer's own instance, recursively) where the bake found it right for the name`, at: `planner/placement.ts:place (deepOf) + instances.ts`},
  [`virtual-prio-unknown`]: {d: `a virtual instance's hoist priority is not known: the placer must win whatever it is`, at: `planner/placement.ts:place (pu) + placer.ts:placeOnce`},
  [`peer-provider-pass-changed`]: {d: `a placed name that packages peer on changes its hoisting pass above one of them: stop`, at: `planner/placement.ts:place (after placement)`},
  [`peer-record-own-peer-same`]: {d: `a moved peer folder between a user that lists the peer and its own node of it: the target's peer check record stands when that node's use is as at A`, at: `planner/placement.ts:place (ownPeerSame)`},
  [`peer-provider-pass-one-ident`]: {d: `a pass change at the root above a one-ident package whose user lists the peer: no stop (it is tried in every pass)`, at: `planner/placement.ts:passReaches (oneIdent)`},
  [`peer-identity-not-reached`]: {d: `no stop-peer-identity-pass for a use none of whose peer decisions has a folder of the same ident above the decider's node at B (identity cannot let it past)`, at: `planner/placement.ts:place (identityCounts)`},
  [`peer-identity-not-reached`]: {d: `no stop-peer-identity-pass for a use none of whose peer decisions has a folder of the same ident above the decider's node at B (identity cannot let it past)`, at: `planner/placement.ts:place (identityLevel)`},
  [`peer-identity-merges-below`]: {d: `no stop-peer-identity-pass when the first folder of the target's name up the chain holds its ident at A and B, no higher than the peer node identity could pass: it merges there either way`, at: `planner/placement.ts:place (after placement)`},
  [`peer-use-record-kept-kind`]: {d: `stop-peer-uses-stale gives no answer for a retargeted use that kept tree A's peer record and check (ph) when the decision made again changes kind`, at: `planner/placement.ts:checkPeerUsesFollow`},
  [`peer-identity-pass-lost`]: {d: `a user whose target tree A's peer check took past the nearest folder (node identity) has a use at B without that record (a new folder or a changed user): stop`, at: `planner/placement.ts:place (after placement)`},
  [`peer-provider-pass-below`]: {d: `a pass change above a package whose peer is decided below the container by another ident: no stop`, at: `planner/placement.ts:passReaches`},
  [`peer-provider-pass-own`]: {d: `a root pass going between 0 and -1 for a name with one ident that always rises when met: no stop`, at: `planner/placement.ts:passReaches`},
  [`peer-pass-wait`]: {d: `a candidate whose peer reaches the container only in a later hoisting pass is skipped`, at: `placer.ts:placeOnce (passOf)`},
  [`peer-check-tree-a`]: {d: `tree A's recorded peer check (ph) lets a use rise past the folder that decides its peer`, at: `placer.ts:blocked`},
  [`peer-provider-hoisted`]: {d: `a passed-on peer was hoisted out of its provider: the deciding folder is where the peer now sits`, at: `placer.ts:blocked`},
  [`peer-user-node-rises`]: {d: `the user lists the peer and its own node of it sits higher: the target may rise that far`, at: `placer.ts:blocked (resolvedOf)`},
  [`peer-from-old-version`]: {d: `a changed package's peer in a folder is taken from the old version's peer uses there`, at: `planner/peerIdents.ts:peerIdentsAt`},
  [`peer-from-uses-below`]: {d: `no use resolves to a changed package's folder: its peer is the one every use of it at or below the host agrees on`, at: `planner/peerIdents.ts:peerIdentsAt + peerIdentsByParent`},
  [`peer-from-landed`]: {d: `no use resolves to a changed package's folder: its peer is the one the instances its placement landed there have`, at: `planner/peerIdents.ts:peerFromLanded`},
  [`peer-new-folder-from-tree-a`]: {d: `an unchanged user in a new folder takes the peer tree A or the resolving uses agree on`, at: `planner/placement.ts:place (peerFor)`},
  [`cycle-unreached-dropped`]: {d: `once placement settles, packages held only by each other's uses (a dependency cycle no workspace reaches any more) go as removed packages do, and the names they use are placed again`, at: `planner/placement.ts:place (dropUnreached)`},
  [`peer-use-stale-gone`]: {d: `a peer use that does not follow the uses resolving to its folder names only idents gone at B, in a folder tree A had with nothing nested: no stop`, at: `planner/placement.ts:place (checkPeerUsesFollow)`},
  [`peer-use-moved-out`]: {d: `a folder directly under the root keeps tree A's peer use of an ident whose instance moved elsewhere, with nothing nested in it and the root counting the package's instances from the input tree: the use goes, no stop`, at: `planner/placement.ts:place (checkPeerUsesFollow)`},
  [`peer-new-folder-union`]: {d: `an unchanged user in a new folder whose resolving uses give one peer ident and none takes that ident`, at: `planner/placement.ts:place (peerFor)`},
  [`peer-spec-own-dependency`]: {d: `a peer decision (n|j or t|j) gives the target what the user, or the first folder up that does not pass the peer on, depends on under the name, not what the folders hold while the name is placed`, at: `planner/placement.ts:place (identOfSpec)`},
  [`peer-spec-own-dependency-new-folder`]: {d: `a peer decision in a folder new at B whose uses are not made yet reads the package's own dependency`, at: `planner/placement.ts:depAtB`},
  [`peer-new-folder-passed-on`]: {d: `an unchanged user in a new folder whose resolving use passes the peer on takes what resolves from the first folder up that does not pass it on`, at: `planner/placement.ts:place (peerFor)`},
  [`peer-follows-provider`]: {d: `a workspace's own dependency on a name changes (manifest edit or root: follow): the peer decisions on that name of the packages it depends on are made again`, at: `planner/peerDecisions.ts:peerDecisions (providerChanged)`},
  [`peer-uses-rebuilt`]: {d: `an unchanged user whose peer provider changed: its peer uses of the name in every folder holding it are rebuilt from the peer decisions of the uses resolving there`, at: `planner/placement.ts:place (peerRefresh)`},
  [`peer-use-follows-merge`]: {d: `a folder of an unchanged user goes and its instances merge into another of its folders that stays: the dropped folder's peer use moves there`, at: `planner/placement.ts:place (droppedPeers)`},
  [`peer-use-follows-merge-unrecorded`]: {d: `a peer use follows a merge into a folder of tree A no use sat in (no record names it): the folder is recorded as holding the user, its locators unknown as for a new folder`, at: `planner/placement.ts:place (droppedPeers)`},
  [`peer-use-lands-at-ph`]: {d: `a resolving use whose target tree A's peer check passed above the folder, to a folder of the same ident, gives this folder no peer use`, at: `planner/placement.ts:checkPeerUsesFollow`},
  [`peer-use-merge-undone`]: {d: `a peer use peer-use-follows-merge moved from a folder that went is dropped once that folder holds the user again (its instances are back there)`, at: `planner/placement.ts:place (mergedPeerFrom)`},
  [`merged-instance-dep-nested`]: {d: `an unchanged user merges into a folder it keeps where its dependency resolves other peers, and the merged-away instance's dependency sat nested in its own folder: it goes with that folder`, at: `planner/placement.ts:place (mergedAway)`},
  [`gained-new-to-tree`]: {d: `a changed package gains a dependency another of its dependencies peers on, but tree A holds no package of its name: its virtual copies are made as for any package new to the tree`, at: `planner/extensions.ts:followExtensions`},
  [`merged-instance-dep-container-gone`]: {d: `an unchanged user merges into a folder it keeps where its dependency resolves other peers, and the merged-away instance's dependency sat in a container whose package goes or changes at B: it goes with that package`, at: `planner/placement.ts:place (mergedAway)`},
  [`merged-instance-dep-kept`]: {d: `an unchanged user merges into a folder it keeps where its dependency resolves other peers, and the folder the merged-away instance's dependency sat in still holds that ident at B`, at: `planner/placement.ts:place (mergedAway)`},
  [`merged-instance-copy-gone`]: {d: `an unchanged user leaves a folder while its other folders are kept, but none of the uses that resolved to that folder in tree A stands at B (their users dropped that ident, went, or left a folder whose own copy is gone): the copy is not in Yarn's graph at B, so nothing merges and its dependencies go with it`, at: `planner/placement.ts:place (mergedAway)`},
  [`merged-instance-dep-below-merge`]: {d: `an unchanged user merges into a folder it keeps where its dependency resolves other peers, and the merged-away instance's dependency sat in a container below the one the user merges into: that container's pass runs later, so the dependency goes with the merged node`, at: `planner/placement.ts:place (mergedAway)`},
  [`peer-alternatives-agree`]: {d: `peer uses whose ident is not known: every combination places the name alike`, at: `planner/placement.ts:place (altUses)`},
  // aliases, self references, locators
  [`peer-use-priority-at-b`]: {d: `a peer use takes its target's hoist priority at B, as regular uses do: a peer use moved to another ident no longer keeps tree A's (case 0925-0340-rs-10bac6)`, at: `planner/placement.ts:place (hoist priority)`},
  [`alias-self-sync`]: {d: `self references of an npm alias folder are brought in line with what the folder holds`, at: `planner/aliases.ts:syncSelf`},
  [`alias-self-kept`]: {d: `an alias folder whose merged instances are tree A's, as are those of the folder of its package's name beside it, keeps tree A's self copy choice where the instance count would turn it over`, at: `planner/aliases.ts:syncSelf`},
  [`alias-self-beside-moved`]: {d: `the instances merged into the folder of a package's own name beside an alias folder of the same ident are not tree A's: the alias name is placed again so its self copy choice is made again`, at: `planner/placement.ts:place (besideSeen)`},
  [`alias-self-count-nested`]: {d: `in a nested alias folder where the instance count and the folder beside it disagree, the count decides (a self copy when more than one instance merged there), when tree A's nested folders of the alias all follow the count and at least one of them disagreed with the folder beside it the same way`, at: `planner/aliases.ts:aliasSelfCopies (syncSelf, nestedCountAtA)`},
  [`alias-self-beside`]: {d: `a top-level alias folder with the folder of its package's own name and ident beside it writes the self copy exactly when the two folders' instance sets differ, where that and the instance count disagree and every use landing there also uses the package by its own name with the same peers`, at: `planner/aliases.ts:syncSelf`},
  [`alias-self-copy-locator`]: {d: `an alias folder's self copy counts as the same locator as the alias folder`, at: `placer.ts:sameLoc (selfCopyHost)`},
  [`workspace-path-alias`]: {d: `a workspace: range with a path names the workspace at that path, so a dependency under another name links to it (Project.tryWorkspaceByDescriptor)`, at: `planner/seeds.ts:lookupB`, kind: `yarn-input`},
  [`ws-own-link-kept`]: {d: `a workspace's own link stays at the workspace and makes no folder`, at: `placer.ts:placeOnce (ownLink)`},
  [`new-folder-locator-by-ident`]: {d: `a folder new at B is matched by ident for the same-locator rule (its package has no peers)`, at: `placer.ts:sameLoc`},
  // builds
  [`build-rename-rebuild`]: {d: `a built package whose virtual instance may get another name is built again`, at: `planner/treeDelta.ts:treeDelta (renameable)`},
  [`build-tree-rebuild`]: {d: `a built package whose dependency tree changed is built again in every folder`, at: `planner/treeDelta.ts:treeDelta (builds)`, kind: `yarn-input`},
  [`copy-from-alias-folder`]: {d: `a package in a new folder is copied from a tree A folder holding it under one of its lockfile alias names`, at: `planner/applyPlan.ts:applyPlan (copies)`},
  // focused installs (afm install <product> --delta)
  [`focus-class-changed`]: {d: `a workspace that stays changes focus class: its focused manifest at A and B is compared as a manifest change`, at: `planner/manifestChanges.ts:readManifestChanges (focus classes)`},
  [`focus-class-changed-manifest-kept`]: {d: `a workspace tree A holds changes focus class while its own manifest and lockfile entry stay: planned as a focus-class-changed manifest change`, at: `planner/manifestChanges.ts:readManifestChanges (focus classes)`},
  [`focus-ws-self-reference-lost`]: {d: `an installed workspace that becomes cleared loses its self link and own bins`, at: `planner/manifestChanges.ts:readManifestChanges (installConfig), planner/workspaceEdits.ts:editWorkspaces (selfRefLost)`},
  [`focus-ws-installed-unrecorded`]: {d: `a cleared workspace tree A holds nothing of is installed at B: planned as an added workspace`, at: `planner/manifestChanges.ts:readManifestChanges (focus classes)`},
  [`focus-ws-self-reference-gained`]: {d: `a cleared workspace that becomes runtime or full gains its self link and own bins`, at: `planner/manifestChanges.ts:readManifestChanges (installConfig)`},
  [`focus-ws-added-cleared`]: {d: `a workspace added at B that focus-recursive clears gets no link of its own name`, at: `planner/workspaceEdits.ts:editWorkspaces (wsAdded)`},
  [`focus-ws-cleared-no-own-bins`]: {d: `an added workspace cleared at B gets no .bin links of its own bins`, at: `planner/treeDelta.ts:treeDelta (wsSelfBins)`},
  [`focus-singleton-reresolve`]: {d: `a singleton whose focus-recursive resolution changes at B is resolved again`, at: `planner/manifestChanges.ts:readManifestChanges (focusSingletonsB)`},
  [`singleton-product-range`]: {d: `focused: a singleton takes the range the bake recorded for the product, not workspace:^`, at: `planner/manifestChanges.ts:readManifestChanges`, kind: `yarn-input`},
  [`singleton-product-range-over-workspace`]: {d: `focused: the product's singleton range replaces a dependency's own workspace: range`, at: `planner/manifestChanges.ts:readManifestChanges`, kind: `yarn-input`},
  [`unused-entry-new-to-tree`]: {d: `whole repo: a dependency whose lockfile entry is unchanged but which tree A does not hold (only focused installs use it) joins as a new package`, at: `planner/changedPackages.ts:changePackages`},
  [`peer-record-kept-same-peers`]: {d: `a retargeted use with the same peer names keeps tree A's peer decisions and peer-check record where the folder chain decides otherwise, as an unchanged use does`, at: `planner/retargets.ts:retargetUses (descriptor retargets)`},
  [`root-follow-picked`]: {d: `a root: user follows the product (then root) manifest as AFM's root: plugin reads it, resolutions then dependencies then devDependencies, where Yarn's own view of the workspace is unchanged`, at: `planner/retargets.ts:retargetUses (pickedOnly)`},
  [`gained-against-replaced`]: {d: `a new resolution's gained dependencies are counted against the A entries it replaces (tree A's uses whose descriptor now resolves to it or is gone), not every version of the name`, at: `planner/extensions.ts:followExtensions (replacedAt)`},
  [`focus-root-follow-written`]: {d: `focused: a root: user follows the product package.json as written, whatever the product's class`, at: `planner/retargets.ts:retargetUses (followNames)`},
  [`retarget-new-to-tree`]: {d: `a descriptor retargets to a package tree A does not hold whose lockfile entry did not change: it joins as a new package`, at: `planner/retargets.ts:retargetUses`},
  [`focus-new-to-tree`]: {d: `focused: a dependency with an unchanged lockfile entry that tree A never held joins as a new package`, at: `planner/changedPackages.ts:changePackages (new packages)`},
  [`focus-new-alias`]: {d: `focused: alias keys of a package new to the tree whose lockfile entry did not change count as new`, at: `planner/changedPackages.ts:changePackages (changedEntriesB)`},
  [`focus-peer-use-back`]: {d: `a peer decision that read whether a folder's user has a peer use is made again when that changes (focused and whole repo)`, at: `planner/placement.ts:place (peerUseWatch)`},
  // writer
  [`relinked-folder-not-followed`]: {d: `a folder that held a package at A is a link at B (a workspace, link: or portal:): the writer plans no .bin and cleans no node_modules below it, which after the writes would be the linked folder's (Yarn removes such a .bin through the link only when tree A's location had links; with the linked folder's .bin there too the writer stops)`, at: `apply.ts:writeDelta (2. and 6.)`},
  [`ws-bins-at-a`]: {d: `a .bin link into a workspace's folder counts as Yarn's when tree A's manifest of the workspace (the bake's record) lists it; the folder links to the workspace, whose manifest on disk is B's`, at: `apply.ts:writeDelta (linkedAtA)`},
  [`ws-folder-not-rewritten`]: {d: `a workspace's folder relisted at B for its bins is not one Yarn writes again (same locator), so a link into it whose name nothing provides at B goes, as Yarn removes it, instead of being left as a forgotten link`, at: `apply.ts:writeDelta (planBins, isRewrite)`},
  [`ws-own-bin-left`]: {d: `a workspace's own .bin link whose name its manifest drops at B stays: Yarn keys a workspace's own bins by its folder with a trailing slash, which syncPreinstallStateWithDisk never reads back, so they are not in its prior state (unless a package in the workspace's node_modules shared the name at A)`, at: `apply.ts:writeDelta (planBins, ownUntracked)`},
  [`ws-own-bin-shadow-left`]: {d: `a workspace's own .bin link that won over the one package in its node_modules sharing the name at A stays as it is when the workspace drops the name: Yarn's prior state holds that package's link, which it forgets when it writes the package's folder again, or keeps and skips where B links the same target (with two or more such packages the planner stops)`, at: `apply.ts:writeDelta (planBins, recordAtA)`},
  [`old-link-bin-not-read`]: {d: `a folder that was a link at A holds a package at B: the .bin below it is not read as tree A's, since before the writes it is the linked folder's`, at: `apply.ts:writeDelta (binsBefore)`},
};

/** stop (guard) classes: id, description, message pattern; first match wins */
export const STOPS: Array<[string, string, RegExp]> = [
  [`stop-delta-version`, `deltaVersion in .yarnrc.yml differs from the bake's`, /^deltaVersion changed: /],
  [`stop-core-yarn-change`, `a .yarnrc.yml change the delta cannot follow (it does not parse, or packageExtensions it cannot apply)`, /^core Yarn change: /],
  [`stop-env-yarn`, `.env.yarn exists`, /^\.env\.yarn exists/],
  [`stop-dir-clone`, `macOS with nmDirClone: Yarn clones package folders, the writer hardlinks them`, /^nmDirClone: /],
  [`stop-clone-missing-rev`, `A or B is not in the clone (A could not be fetched)`, /^cannot read /],
  [`stop-singleton-record`, `the state file has no singleton record`, /no singleton record/],
  [`stop-local-package`, `a local (file: or portal:) package Yarn would resolve differently`, /a local package listed by a package that is not a workspace|its manifest's dependencies changed without a lockfile update|could not resolve a local package again/],
  [`stop-pkgext-peers`, `packageExtensions change peers or the bake does not hold them`, /^packageExtensions /],
  [`stop-peers-changed-same-resolution`, `a package keeps its resolution while its peer dependencies change`, /peer dependencies of .* changed without a new resolution/],
  [`stop-gained-peer-provider`, `a changed package gains a dependency another of its dependencies peers on`, /gains .*, which its dependency .* peers on|gains .*, and its dependency .* is not in the lockfile at HEAD/],
  [`stop-other-platform-used`, `a new package for another platform is used where it cannot be dropped`, /is for another platform/],
  [`stop-unsupported-source`, `a new package comes from an unsupported source`, /comes from an unsupported source/],
  [`stop-link-outside`, `a new link: or portal: package outside the workspaces, or linking out with dependencies`, /is linked from a package that is not a workspace|links outside the project and has dependencies/],
  [`stop-portal`, `a portal with peers, to a workspace folder, or without a parent record`, /is a portal with peer dependencies|a portal to a workspace's folder|above the portal|from portal /],
  [`stop-root-range`, `a root: range does not resolve`, /root: dependency .* (does not resolve|outside a workspace)|root: .* without a root resolution|\(root: for /],
  [`stop-patch-range`, `a patch: range that is not over npm or is relative to a non-workspace`, /is a patch over a package that is not from npm|a patch relative to/],
  [`stop-resolution-range`, `a resolutions entry is not a range Yarn takes`, /^resolution for .* is not a range Yarn takes/],
  [`stop-manifest-config`, `a workspace's installConfig, os, cpu, libc or dependenciesMeta optional changed`, /: (installConfig|os|cpu|libc) changed$|dependenciesMeta .* changed beyond built|added workspace has installConfig/],
  [`stop-ws-record`, `a workspace or its parent has no state record`, /^workspace .* is not in the state file|no record for its parent workspace|removed workspace without its manifest|added workspace without its manifest/],
  [`stop-focus-class-unrecorded`, `a workspace changes its focus class (cleared, installed, runtime) at B and tree A has no record of it (or, for one that becomes cleared, no link of it to itself)`, /^focus: .* becomes \S+ at B, and tree A has no (record|link) of it/],
  [`stop-focus-workspace-pattern`, `a workspaces pattern the focused install does not model (a negation, or a segment other than a name or \`*\`)`, /^focus: .* has (the|a negated) workspaces pattern/],
  [`stop-no-container-record`, `a container (folder) has no state record`, /^no container record for /],
  [`stop-descriptor-gone`, `a descriptor no longer resolves but an unchanged user still uses it`, /no longer resolves but .* still uses it/],
  [`stop-no-range`, `no range for a dependency in its user's lockfile entry`, /no range for it in .* lockfile entry/],
  [`stop-not-in-lockfile`, `a descriptor is not in B's lockfile`, /is not in the lockfile at HEAD/],
  [`stop-bake-unsupported`, `a name the bake self-check could not reproduce is touched`, /the bake self-check could not reproduce it/],
  [`stop-ap-yarn-state`, `the bake sorted workspaces but AFM_AP_YARN_STATE_DISABLE is set`, /AFM_AP_YARN_STATE_DISABLE/],
  [`stop-walk-record-unusable`, `tree A's walk record is not usable and Yarn's walk at B may order a root tie otherwise`, /tree A's walk record is not usable/],
  [`stop-walk`, `Yarn's walk at B cannot be simulated (workspace order, or reaches something unknown)`, /workspace order at B is beyond walk\.ts|Yarn's walk at B reaches /],
  [`stop-nested-walk-changed`, `the walk at B that ordered a tie changes once placement settles`, /which ordered its tie, changes once placement settles/],
  [`stop-peer-provider-pass`, `a name packages peer on changes its hoisting pass above them`, /its hoisting pass at .* changes|the hoisting passes of tree A cannot be told/],
  [`stop-not-settled`, `placement did not settle`, /placement did not settle/],
  [`stop-peer-identity-pass`, `a user whose target tree A's peer check took past the nearest folder has a use at B without that record`, /tree A's peer check took its .* past the nearest folder/],
  [`stop-peer-uses-stale`, `a folder's peer uses do not follow the uses resolving there once placement settles`, /do not follow the uses resolving there/],
  [`stop-alternatives-cap`, `more than 16 combinations of peer uses whose ident is not known`, /peer uses whose ident is not known$/],
  [`stop-placement-depends-on-peer`, `the placement depends on which peer an unknown peer use takes`, /the placement depends on which peer/],
  [`stop-merged-records-missing`, `an unchanged user leaves a folder and merges into one it keeps, and the state file lacks the hu and hx records that tell whether its copy there is still in Yarn's graph at B (a bake from an older build)`, /merges into a folder it keeps, and the state file has no `hu` and `hx` records/],
  [`stop-replay-plan-differs`, `a placement tree B's replay answered, but the plan's folders are not the replay's`, /a placement tree B's replay answered, but the plan is not/],
  [`stop-merged-instance-peers`, `an unchanged user leaves a folder and merges into one it keeps, where its dependency resolves other peers (the merged-away instance's dependency is not modelled)`, /merges into a folder it keeps, where its .* resolves other peers/],
  [`stop-first-instance-order`, `the first instance of a package to land in a workspace's folder changes with its inner workspaces' order, and only one of the two keeps a dependency nested (another peer)`, /the first instance to land in .* changes/],
  [`stop-two-peer-idents`, `a user takes two idents of a peer in one folder`, /takes two idents of peer/],
  [`stop-peer-unknown`, `what a changed package's peer resolves to cannot be told`, /cannot tell what its peer .* resolves to/],
  [`stop-peer-uses-not-settled`, `a changed package's peer uses do not match its final folders`, /its peer uses of .* did not settle/],
  [`stop-peer-with-default`, `a package lists a name as a dependency and a peer, and an instance's provision of it is new or changes: Yarn's virtual takes its own dependency where no parent gives the peer (not modelled)`, /\(peer-with-default, not modelled\)$/],
  [`stop-ghost-history`, `a merged-away node's history changes at B`, /Yarn's hoisting history \(.* merged into/],
  [`stop-history-region`, `something changes inside a history region`, /Yarn's hoisting history decides it below/],
  [`stop-cycle-unreached`, `packages held only by each other's uses that cannot go as removed ones (another folder of the same ident, a changed package, or the folder stays)`, /are kept only by each other, with no workspace reaching them \(/],
  [`stop-peer-count-follows-pick`, `a container changes its ident of a name at the same priority, and a peer use counted for one of the two resolves through that container (its ident follows the pick, Yarn counts the input tree's)`, /its ident follows the pick$/],
  [`stop-tie-no-walk-order`, `a tie without Yarn's walk order at that container`, /tie at .* without Yarn's walk order/],
  [`stop-ws-walk-stale-tie`, `a tie inside a workspace whose recorded walk is stale (what the root's pass leaves there changes) and the walk at B does not order it`, /what the root's pass leaves inside the workspace .*, a walk tree A never had/],
  [`stop-prio-unknown`, `a tie whose virtual-instance hoist priority is not known`, /hoist priority at .* not known/],
  [`stop-same-locator`, `the same-locator rule needs a new folder's virtual instance`, /same-locator rule/],
  [`stop-refusal-unsure`, `a refusal of unsure standing decides the container`, /in tree A's last round, and /],
  [`stop-round-one-root-changes`, `a first-round path takes a dependency to the root, and the root's folder changes`, /to <root> in Yarn's first round, and the root's folder/],
  [`stop-alias-self-copy`, `whether Yarn writes an alias folder's self copy cannot be told (the instances merged there change)`, /whether Yarn writes its self copy in /],
  [`stop-alias-own-package`, `a name would go into a folder of the same package under another name`, /a folder of the same package under another name/],
  [`stop-peer-check-passed-above`, `a retargeted use's peer decisions change, and tree A's peer check passed above the folder B's decisions name: hoist.ts checks a shared node's peers along the first path it walks, not along the folder chain (case 1002-0230-rw-6cc422)`, /^[^:]+: peer check of .*: tree A's passed up to /],
  [`stop-peer-check-passed-past-other`, `a peer moves where a use's recorded peer check sees it, and tree A's check passed above the folder that decides the peer, which held another ident of it than the folder the target landed in: the folder chain cannot explain the pass (hoist.ts checks a shared node's peers along the first path it walks; case g1116-12+6h-admi)`, /^[^:]+: tree A's peer check of .* passed up to .*, past /],
  [`stop-derived-refusal-took-ident`, `a folder from a derived shadow refusal's container up takes the use's own ident: whether Yarn's later rounds merge that copy depends on its hoisted dependencies (case 0908-0804+6h-c145)`, /^[^:]+: derived shadow refusal of /],
  [`stop-placer-other`, `another placer limit (two idents in a container, unresolved use, merged node keeps the name)`, /container uses two idents|use left unresolved|a node merged into .* keeps/],
  [`stop-apply`, `the writer refused (fetch, bins)`, /^cannot apply: /],
  [`stop-replay-forced`, `replay path forced (testing)`, /replay path forced/],
  [`stop-state-file`, `the state file is missing, of another format, without its bake commit, or not tree A's`, /state file/i],
  [`stop-working-tree-dirty`, `the working tree's yarn.lock or a manifest differs from HEAD's`, /^the working tree's .* differs from HEAD's/],
  [`stop-lockfile-shape`, `a compact yarn.lock the full-format view cannot rebuild (workspaceEdges without a workspace's manifest, no derivable resolution, or a key Yarn's parser refuses)`, /^yarn\.lock leaves out workspace edges|^yarn\.lock entry |its workspace edges are not known/],
  [`stop-other`, `any other stop`, /./],
];

export const stopRuleOf = (message: string) => (STOPS.find(([, , re]) => re.test(message)) ?? STOPS[STOPS.length - 1])[0];

type Hit = {hits: number, names: Set<string>};
let enabled = false;
const totals = new Map<string, Hit>();
/** placements write here when set (ci.ts keeps only each name's last placement) */
let sink: Map<string, Hit> | null = null;

export const rulesEnabled = () => enabled;
export function rulesInit() {
  enabled = !!process.env.NM_DELTA_RULES_OUT;
}
export function newSink(): Map<string, Hit> {
  return new Map();
}
export function setSink(s: Map<string, Hit> | null) {
  const prev = sink;
  sink = s;
  return prev;
}
function add(m: Map<string, Hit>, id: string, name: string, n: number) {
  let h = m.get(id);
  if (!h)
    m.set(id, h = {hits: 0, names: new Set()});
  h.hits += n;
  h.names.add(name);
}
/** the rule `id` was taken for `name` and changed the decision */
export function ruleHit(id: string, name: string) {
  if (!enabled)
    return;
  add(sink ?? totals, id, name, 1);
}
const shadows = new Map<string, Map<string, string>>();
/** a replaced rule `id` would have decided otherwise for `name` (`detail`: how) */
export function shadowHit(id: string, name: string, detail: string) {
  if (!enabled)
    return;
  let m = shadows.get(id);
  if (!m)
    shadows.set(id, m = new Map());
  if (!m.has(name))
    m.set(name, detail);
}
export function mergeSink(s: Map<string, Hit>) {
  if (!enabled)
    return;
  for (const [id, h] of s)
    for (const name of h.names)
      add(totals, id, name, 0);
  for (const [id, h] of s)
    totals.get(id)!.hits += h.hits;
}
export function rulesReport(extra: Record<string, unknown>) {
  const rules: Record<string, {count: number, hits: number, examples: Array<string>}> = {};
  for (const id of [...totals.keys()].sort()) {
    const h = totals.get(id)!;
    rules[id] = {count: h.names.size, hits: h.hits, examples: [...h.names].slice(0, 5)};
  }
  const out: Record<string, unknown> = {...extra, rules};
  if (shadows.size > 0) {
    const shadow: Record<string, {count: number, examples: Array<string>}> = {};
    for (const id of [...shadows.keys()].sort()) {
      const m = shadows.get(id)!;
      shadow[id] = {count: m.size, examples: [...m].slice(0, 5).map(([n, d]) => `${n}: ${d}`)};
    }
    out.shadow = shadow;
  }
  return out;
}
