import {focusRecursiveUtils}               from '@yarnpkg/plugin-workspace-tools';

import {FetchContext, makeFetchContext}    from '../apply';
import {ruleHit}                           from '../rules';

import type {readChanges}                  from './changedFiles';
import {Guard, LockEntry, deferToReplay}   from './common';
import type {Base, From}                   from './context';
import {catFiles, git}                     from './git';
import {entryStartAt, parseEntry, unquote} from './lockfile';
import {absPathOf, localPathOf}            from './ranges';

export type ReadSourceDeltaInput =
  Base<`counts` | `cwd` | `lap` | `plugins` | `timings`>
  & From<typeof readChanges, `a` | `b` | `blobsOf` | `changed` | `fetchContextP` | `focusA` | `lockDeltaP` | `manifestBlobs`>;

// 2. Source delta: the lockfile entries and manifests that changed, focused classes, and local packages
// resolved again
export async function readSourceDelta(input: ReadSourceDeltaInput) {
  const {a, b, blobsOf, changed, counts, cwd, fetchContextP, focusA, lap, lockDeltaP, manifestBlobs, plugins, timings} = input;
  const manifestPaths = changed.filter(f => f.endsWith(`package.json`));
  const manifestBodiesP = (async () => {
    const ids = manifestPaths.flatMap(f => blobsOf.get(f)!);
    const wanted = ids.filter((x): x is string => x !== null);
    // the ones readChanges found (the state file's record, the checkout), the rest read here
    const bodies = await (async () => {
      const got = await Promise.all(wanted.map(id => manifestBlobs.get(id)));
      const rest = wanted.filter((_, k) => got[k] === undefined);
      counts.manifestBlobsFromGit = rest.length;
      const more = await catFiles(cwd, rest);
      let j = 0;
      return got.map(g => g === undefined ? more[j++] : g);
    })();
    // a blob git diff reported is in the trees: missing here (a partial clone) is not "the file is absent"
    const missing = bodies.indexOf(null);
    if (missing >= 0)
      throw new Guard(`cannot read blob ${wanted[missing]} that git diff reported (partial clone?)`, `missing-blob`);
    let k = 0;
    return ids.map(x => x === null ? null : bodies[k++]);
  })();
  manifestBodiesP.catch(() => {});
  // the lockfile side, worked out while readChanges walked the manifests (lockDelta.ts)
  const {lockA, lockB, indexA, indexB, changedEntriesA, changedEntriesB} = await lockDeltaP;
  // a turn first: the head start (headStart.ts), which waits for the same delta, queues its downloads and sends their
  // requests before the work below takes this thread
  await new Promise<void>(resolve => setImmediate(resolve));
  // the manifests, read meanwhile
  const manifests = new Map<string, {a: any, b: any}>();
  {
    const bodies = await manifestBodiesP;
    const parse = (body: Buffer | null) => body === null ? null : JSON.parse(body.toString(`utf8`));
    manifestPaths.forEach((f, k) => {
      const ma = parse(bodies[2 * k]);
      manifests.set(f, {a: ma, b: parse(bodies[2 * k + 1])});
    });
  }

  // A focused tree A (NM_DELTA_FOCUS): Yarn reads each workspace's manifest as focus-recursive edits it in memory
  // (focusRecursiveUtils.FocusClass), so every rule below reads that same view: A's side with A's classes here, B's side
  // with B's classes once the workspace set at B is known (below). The manifests as written are kept for that
  const focusRaw = new Map<string, {a: any, b: any}>();
  // focused: the class of each workspace added at B
  const focusAddedClass = new Map<string, focusRecursiveUtils.FocusClass>();
  if (focusA) {
    for (const [f, entry] of manifests) {
      focusRaw.set(f, entry);
      const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
      const cls = focusA.classes[p];
      // not a workspace at A: an added one gets its class below. A workspace whose class changes at B (worked
      // out below, from B's manifests) gets its B view again there
      if (cls === undefined)
        continue;
      manifests.set(f, {a: focusRecursiveUtils.focusView(entry.a, cls), b: focusRecursiveUtils.focusView(entry.b, cls)});
    }
  }

  counts.lockEntriesA = changedEntriesA.size;
  counts.lockEntriesB = changedEntriesB.size;

  // `file:` and `portal:` packages are resolved again on every install (their resolvers do not persist): a `file:`
  // package's resolution carries a hash of its packed files (FileResolver, TarballFileResolver), a portal's
  // package its manifest's dependencies and bins (PortalResolver). An entry that did not change at B is resolved
  // again the same way with Yarn's resolvers, only where that can change anything: a `file:` package inside the
  // project when git sees its files change, one outside it always, a portal always (a manifest read). A new
  // `file:` hash writes the package again from its new archive; a portal's new bins link it again. Dependencies
  // that differ from the lockfile's would need a new resolution: those fall back
  const localRewrite = new Map<string, {raw: string, entry: LockEntry}>(); // ident -> its resolution as Yarn makes it at B
  const localRelink = new Map<string, LockEntry>(); // portal ident -> its entry (bins changed)
  let fetchContext: FetchContext | null = null;
  {
    const {structUtils, ThrowReport} = require(`@yarnpkg/core`);
    const changedRaw = new Set([...changedEntriesB.values()].map(e => e.rawResolution));
    const files: Array<{raw: string, entry: LockEntry, rel: string | null}> = [];
    const portals: Array<{raw: string, entry: LockEntry}> = [];
    for (const protocol of [`@file:`, `@portal:`]) {
      for (let at = lockB.indexOf(protocol); at >= 0; at = lockB.indexOf(protocol, at + 1)) {
        const lineStart = lockB.lastIndexOf(10, at) + 1;
        if (lockB.toString(`utf8`, lineStart, lineStart + 15) !== `  resolution: "`)
          continue;
        const raw = lockB.toString(`utf8`, lineStart + 15, lockB.indexOf(34, lineStart + 15));
        if (changedRaw.has(raw))
          continue;
        if (absPathOf(raw, cwd) === null) {
          const why = `${raw}: a local package listed by a package that is not a workspace (not modelled)`;
          if (!deferToReplay(why, {lockfileStale: true, subcase: `local-from-non-workspace`}))
            throw new Guard(why, `local-from-non-workspace`);
          continue;
        }
        const start = entryStartAt(lockB, lineStart);
        if (start < 0)
          continue;
        const entry = parseEntry(lockB, start).entry;
        if (protocol === `@file:`)
          files.push({raw, entry, rel: localPathOf(raw, cwd)});
        else
          portals.push({raw, entry});
      }
    }
    const inside = files.filter(f => f.rel !== null).map(f => f.rel!);
    const touchedPaths = inside.length > 0
      ? git(cwd, [`diff`, `--no-renames`, `--name-only`, a, b, `--`, ...inside.map(x => `:(literal)${x}`)]).toString().split(`\n`).filter(x => x)
      : [];
    const touched = (rel: string) => touchedPaths.some(t => t === rel || t.startsWith(`${rel}/`));
    const candidates = files.filter(f => f.rel === null || touched(f.rel));
    counts.localPackages = files.length + portals.length;
    if (candidates.length > 0 || portals.length > 0) {
      const tl = Date.now();
      fetchContext = (await fetchContextP) ?? await makeFetchContext(cwd, plugins);
      const ctx = fetchContext;
      const report = new ThrowReport();
      const fetchOptions = {project: ctx.project, cache: ctx.cache, fetcher: ctx.fetcher, checksums: new Map(), report, cacheOptions: {}};
      const resolveOptions = {project: ctx.project, resolver: ctx.resolver, fetchOptions, report};
      const rangesOf = (m: Map<any, any>) => Object.fromEntries([...m.values()].map((d: any) => [structUtils.stringifyIdent(d), d.range]));
      const binOfEntry = (e: LockEntry) => Object.fromEntries(e.other.filter(o => o.startsWith(`bin:`)).map(o => {
        const kv = o.slice(4);
        const colon = kv.indexOf(`: `);
        return [unquote(kv.slice(0, colon)), unquote(kv.slice(colon + 2))];
      }));
      const sameDeps = (e: LockEntry, pkg: any) => {
        const same = (x: Record<string, string>, y: Record<string, string>) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());
        if (!same(e.dependencies, rangesOf(pkg.dependencies)) || !same(e.peerDependencies, rangesOf(pkg.peerDependencies))) {
          const why = `${e.rawResolution}: its manifest's dependencies changed without a lockfile update (Yarn would resolve them again)`;
          if (!deferToReplay(why, {lockfileStale: true, subcase: `local-deps-changed-no-lockfile`}))
            throw new Guard(why, `local-deps-changed-no-lockfile`);
        }
      };
      let resolved = 0;
      try {
        for (const f of candidates) {
          const descriptor = structUtils.parseDescriptor(f.entry.keys[0]);
          const [locator] = await ctx.resolver.getCandidates(descriptor, {}, resolveOptions);
          resolved++;
          const raw = structUtils.stringifyLocator(locator);
          if (raw === f.raw)
            continue;
          sameDeps(f.entry, await ctx.resolver.resolve(locator, resolveOptions));
          localRewrite.set(f.entry.resolution, {raw, entry: f.entry});
          ruleHit(`local-file-rehash`, f.entry.resolution);
        }
        for (const x of portals) {
          const pkg = await ctx.resolver.resolve(structUtils.parseLocator(x.raw), resolveOptions);
          resolved++;
          sameDeps(x.entry, pkg);
          const bin = Object.fromEntries([...pkg.bin.entries()]);
          if (JSON.stringify(Object.entries(bin).sort()) !== JSON.stringify(Object.entries(binOfEntry(x.entry)).sort())) {
            localRelink.set(x.entry.resolution, x.entry);
            ruleHit(`portal-bins-relink`, x.entry.resolution);
          }
        }
      } catch (error) {
        if (error instanceof Guard)
          throw error;
        throw new Guard(`could not resolve a local package again: ${error.message}`, `local-resolve-failed`);
      }
      counts.localResolved = resolved;
      timings.localResolveMs = Date.now() - tl;
    }
  }
  // the head start's context (headStart.ts) is apply's too
  if (fetchContext === null)
    fetchContext = await fetchContextP;
  lap(`sourceDeltaMs`);
  return {
    lockB, lockA, indexB, indexA, changedEntriesA, changedEntriesB, manifests, focusRaw, focusAddedClass, localRewrite,
    localRelink, fetchContext,
  };
}
