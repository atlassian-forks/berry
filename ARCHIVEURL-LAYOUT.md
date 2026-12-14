# `npmTarballLayout`: drop Artifactory `__archiveUrl` suffixes

Branch `jhuang7/artifactory-tarball-layout`, on top of `custom/4.17.1-all-perf-fixes`. This file gives the reviewer context and is not part of any package. Delete it before merging if you prefer.

## Problem

AFM's `yarn.lock` has about 1,890 entries like `@atlaskit/foo@npm:1.2.3::__archiveUrl=<encoded URL>`. That is 1.3% of the raw file and 345 KB.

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
  - `install --delta` with `nmDeltaDirectExtract` called `getLocatorUrl(pkg)` without the configuration, which would throw at runtime. `npmModule` is untyped, so tsc didn't catch it.
  - That path and the fetcher now share `NpmSemverFetcher.getFetchUrls`.

## Turning it on (project `.yarnrc.yml`)

```yaml
npmRegistries:
  'https://packages.atlassian.com/api/npm/atlassian-npm':
    npmTarballLayout: artifactory
  'https://packages.atlassian.com/artifactory/api/npm/atlassian-npm':
    npmTarballLayout: artifactory
  # same for atlassian-npm-sox; not npm-remote, which returns npm-layout URLs
```

- These keys merge field by field with the auth tokens in the home rc.
- The stock 4.17.1 binary rejects the unknown key, so the rc change has to ship with the binary.
- Existing suffixes are never re-checked: the lockfile resolver trusts stored locators. A one-time migration strips them.

## Evidence

- **Unit tests:** 8 new cases in `plugin-npm/tests/NpmSemverFetcher.test.js`. The plugin-npm and plugin-nm suites pass (44 tests).
- **Local e2e against AFM** (`333de24e8a332`):
  - `__archiveUrl` count: 1,895 → 1. The one left, `@react-loosely-lazy/manifest@1.2.0`, really is stored in npm layout.
  - A clean-cache `install --immutable` downloads all 1,889 stripped entries with matching checksums, in both URL styles (`/api/npm` and `/artifactory/api/npm`), including `@atlassiansox` on sox.
- **CI branch** `jhuang7/archiveurl-layout-ci-test` (AFM, commit `3a3e0625`, bundle without the fallback): 28/32 pipelines passed.
  - jira, platform, confluence and help-center fetched 250–600 packages each from the network.
  - insights and dev-agents failed on the entries listed below.
  - The volt failure is not install-related; whether it also fails on master wasn't checked.
  - cross-browser was still running.

## Known issues before rollout

1. **42 bare entries are stored in npm layout.** Stock Yarn left them bare because the registry returned an npm-layout URL at the time. The new rule derives the doubled path, which returns 404. CI hit 4 of them, for example `@atlaskit/analytics-next-stable-react-context@1.0.1`. The fallback commit fixes these.
2. **7 bare entries where `atlassian-npm` serves a different tarball on the doubled path.** Both paths return 200, but the bytes differ, so the fetch fails with YN0018 and the fallback doesn't help.
   - Affected: `@atlaspack/{diagnostic,events,markdown-ansi,domain-sharding}@2.14.4`, `@compiled/parcel-transformer-external@0.1.0`, `@compiled/utils@0.13.2`, `@react-loosely-lazy/babel-plugin@1.3.0`.
   - The packument's `dist.tarball` is the doubled URL, so comparing URLs misses them.
   - The migration has to fetch the derived URL, compare the result with the lockfile checksum, and pin `__archiveUrl` to the npm-layout URL on a mismatch.
3. **No unit test for the fallback.** It needs a mock registry and is covered only by the e2e runs.
4. **Cache file names change once.** The name embeds the locator hash, so each stripped package misses the cache and is fetched again once. The zip checksum stays the same.

## Open items

- A migration script that compares content as described in issue 2, plus a `--check` mode that gates lockfile changes in CI.
- Decide whether to keep the fallback once the migration pins the 42 entries. Without it, a wrong derived URL fails loudly instead of being retried.
- One AFM PR carrying the binary, the rc and the migrated lockfile, after a full `afm install` and CI.
