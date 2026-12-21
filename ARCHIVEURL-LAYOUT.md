# `artifactoryLayoutRegistries`: drop Artifactory `__archiveUrl` suffixes

Branch `jhuang7/artifactory-tarball-layout`, on top of `custom/4.17.1-all-perf-fixes`. This file gives the reviewer context and is not part of any package. Delete it before merging if you prefer.

## Problem

AFM's `yarn.lock` has about 2,000 entries like `@atlaskit/foo@npm:1.2.3::__archiveUrl=<encoded URL>` (2,318 occurrences on master `14121423399f2`, counting dependency edges).

Yarn writes `__archiveUrl` when the registry's `dist.tarball` doesn't match the URL Yarn would build itself: `<registry>/@scope/name/-/name-<v>.tgz`. Artifactory's `atlassian-npm` returns `<registry>/@scope/name/-/@scope/name-<v>.tgz` instead, with the scope doubled in the file name. So almost every scoped internal package gets a suffix.

Upstream:
- [yarnpkg/berry#7177](https://github.com/yarnpkg/berry/pull/7177) "Support artifactory tarball URIs", Tim Keir's PR. Closed: the maintainers won't add registry-specific layouts.
- [yarnpkg/berry#7176](https://github.com/yarnpkg/berry/pull/7176) "Ignore cache misses prior to fetch step to allow mode=update-lockfile", the companion PR from the same write-up. Still open.

## What the change does

Commits:
- `feat(plugin-npm): per-registry npmTarballLayout`
  - Adds `npmRegistries.<url>.npmTarballLayout: npm | artifactory`, default `npm`. An unknown value fails config validation.
  - `NpmSemverFetcher.getLocatorUrl(locator, {configuration})` now needs the configuration. With `artifactory`, a scoped package's file name is `@scope%2fname-<v>.tgz`; unscoped packages don't change.
  - The write-time check (`isConventionalTarballUrl`, used by the semver and tag resolvers) and the fetch-time URL both use this one function, so they can't drift apart.
  - With `artifactory`, `<host>/artifactory/api/npm/…` and `<host>/api/npm/…` count as the same registry, because Artifactory leaves out `/artifactory` in the URLs it returns.
  - A mismatch still writes `__archiveUrl`, as before.
- `fix(plugin-npm): fall back to the npm tarball name`
  - Under a non-npm layout, the fetcher tries the layout URL and then the npm-layout URL, each with and without `%2f`.
  - The lockfile checksum still guards the content. See the known issues below.
- `fix(plugin-nm): delta direct fetch uses the npm fetcher's tarball URLs`
  - `install --delta`'s fetch queue (`delta/fetchQueue.ts`) called `getLocatorUrl(pkg)` without the configuration, which would throw at runtime. `npmModule` is untyped, so tsc didn't catch it.
  - The queue now downloads `NpmSemverFetcher.getFetchUrls(pkg, {configuration})` in order (it used to retry only the `%2f`-less form), so it and the fetcher can't drift apart. A test covers trying every URL in order.

## Turning it on (project `.yarnrc.yml`)

The per-registry `npmRegistries.<url>.npmTarballLayout` and the `enableNpmTarballLayout` opt-out from the first two PRs are replaced by one top-level setting:

```yaml
artifactoryLayoutRegistries:
  - 'https://packages.atlassian.com/api/npm/atlassian-npm'
  - 'https://packages.atlassian.com/artifactory/api/npm/atlassian-npm'
  # same for atlassian-npm-sox; not npm-remote, which returns npm-layout URLs
```

- The value is a list of registry URLs or `false` (the default). Entries match like `npmRegistries` keys: trailing slash and protocol don't matter.
- Only the project's own rc file (the one next to its lockfile) turns it on. A nested project with its own lockfile doesn't inherit it from a parent folder or the home folder, so its lockfile is left alone until it sets the list itself. Yarn concatenates lists across rc files, so a nested project that sets its own list also gets the parent's entries.
- Being top-level, it doesn't add an `npmRegistries` entry, so it never collides with auth fragments that define `npmRegistries`.
- A stock binary rejects the unknown key, so the rc change has to ship with the binary.
- Existing suffixes are never re-checked: the lockfile resolver trusts stored locators. A one-time migration strips them.

## Evidence

- **Unit tests:** 8 new cases in `plugin-npm/tests/NpmSemverFetcher.test.js`, 1 in `plugin-nm/tests/deltaHeadStart.test.ts`. The plugin-npm and plugin-nm suites pass (148 tests). tsc and eslint report nothing new against the base.
- **Local e2e against AFM** (`333de24e8a332`):
  - `__archiveUrl` count: 1,895 → 1. The one left, `@react-loosely-lazy/manifest@1.2.0`, really is stored in npm layout.
  - A clean-cache `install --immutable` downloads all 1,889 stripped entries with matching checksums, in both URL styles (`/api/npm` and `/artifactory/api/npm`), including `@atlassiansox` on sox.
- **CI branch** `jhuang7/archiveurl-layout-ci-test` (AFM, commit `3a3e0625`, bundle without the fallback): 28/32 pipelines passed.
  - jira, platform, confluence and help-center fetched 250–600 packages each from the network.
  - insights and dev-agents failed on the entries listed below.
  - volt installed, then failed a unit test (`agent-bench/pages/runs-page.test.tsx`) and Typecheck: not install-related.
  - cross-browser is paused on its manual Firefox + WebKit step, which never ran; it has no install result.

## Known issues before rollout

1. **Bare entries stored in npm layout** (42 on the November lockfile). Stock Yarn left them bare because the registry returned an npm-layout URL at the time. The new rule derives the doubled path, which returns 404. CI hit 4 of them, for example `@atlaskit/analytics-next-stable-react-context@1.0.1`. The fallback commit fixes these at fetch time; the migration pins them anyway.
2. **7 bare entries where `atlassian-npm` serves a different tarball on the doubled path.** Both paths return 200, but the bytes differ, so the fetch fails with YN0018 and the fallback doesn't help.
   - Affected: `@atlaspack/{diagnostic,events,markdown-ansi,domain-sharding}@2.14.4`, `@compiled/parcel-transformer-external@0.1.0`, `@compiled/utils@0.13.2`, `@react-loosely-lazy/babel-plugin@1.3.0`.
   - The packument's `dist.tarball` is the doubled URL, so comparing URLs misses them.
   - The migration below fetches the derived URL, checks it against the lockfile checksum, and pins `__archiveUrl` to the npm-layout URL on a mismatch.
3. **No unit test for the fallback.** It needs a mock registry and is covered only by the e2e runs.
4. **Cache file names change once.** The name embeds the locator hash, so each stripped package misses the cache and is fetched again once. The zip checksum stays the same.

## AFM migration (`scripts/migrate-tarball-layout.ts`, AFM side)

- For each npm entry in the scopes that route to atlassian-npm, Yarn itself (the repo's `yarnPath`, in a throwaway project with the repo's routing and the runner's own credentials) downloads the derived URL, given as an explicit archive URL so the fallback can't hide a miss, and checks it against the entry's checksum and integrity.
  - Match: the entry needs no `__archiveUrl`.
  - 404 or mismatch: an existing `__archiveUrl` is kept; a bare entry gets the npm-layout URL, which is then downloaded and checked the same way (a failure there stops the script).
- The rewrite touches only `resolution:` lines and dependency edges (virtual references included), never keys or `originalDescriptors`; `afm install --lockfile-only` then recomputes compact lines, virtual names and the 7 patch locators that embed an npm locator.
- `--check` changes nothing and exits 1 when a migration is due, for CI on lockfile changes.
- On master `14121423399f2`: 2,735 entries checked, 2,016 lose `__archiveUrl`, 59 bare ones get pinned (including the 7 of issue 2), 660 stay as they are; occurrences 2,318 → 99. `--check` on the result reports nothing left. Not yet run: `afm install --lockfile-only` on the result and a CI branch.

## Open items

- Decide whether to keep the fallback now that the migration pins npm-layout entries. Without it, a wrong derived URL fails loudly instead of being retried.
- AFM rollout in two PRs: the binary alone (no lockfile change), then the rc, the script and the migrated lockfile with a full control vs experiment CI run.

## Decisions from the fresh review

- Auth: a `npmRegistries` entry that sets no auth field no longer hides the top-level `npmAuthToken`/`npmAuthIdent`/`npmAlwaysAuth`. Only change for existing setups: an entry with an explicit `npmAlwaysAuth: false` and no token now falls back to top-level auth.
- The fallback retries only on a failed request, not on a checksum mismatch (the cache checks the checksum after the fetcher returns). A bare entry whose doubled path serves other bytes (the 7 known AFM versions) fails loudly with YN0018 if the rc is on but the lockfile is not migrated. Accepted: the rc and the migrated lockfile land in the same AFM commit, the migration pins those entries to npm-layout `__archiveUrl`, and `migrate-tarball-layout.ts --check` finds any regression.
