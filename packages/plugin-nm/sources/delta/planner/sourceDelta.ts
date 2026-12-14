import {focusRecursiveUtils}                                 from '@yarnpkg/plugin-workspace-tools';
import {catFiles, git}                                       from './git';
import {Guard, LockEntry}                                    from './common';
import {LockIndex, Lines, entryStartAt, parseEntry, unquote} from './lockfile';
import {FetchContext, makeFetchContext}                      from '../apply';
import {absPathOf, localPathOf}                              from './ranges';
import {focusModelOf}                                        from '../focus';
import {ruleHit}                                             from '../rules';
import type {readChanges}                                    from './changedFiles';
import type {Base, From}                                     from './context';

export type ReadSourceDeltaInput =
  Base<`counts` | `cwd` | `lap` | `plugins` | `timings`>
  & From<typeof readChanges, `a` | `b` | `blobsOf` | `changed` | `focusA` | `lockAP` | `lockBP` | `lockDiffP` | `manifestBlobs`>;

// 2. Source delta: the lockfile entries and manifests that changed, focused classes, and local packages
// resolved again
export async function readSourceDelta(input: ReadSourceDeltaInput) {
  const {a, b, blobsOf, changed, counts, cwd, focusA, lap, lockAP, lockBP, lockDiffP, manifestBlobs, plugins, timings} = input;
  const manifestPaths = changed.filter(f => f.endsWith(`package.json`));
  const manifestBodiesP = (async () => {
    const ids = manifestPaths.flatMap(f => blobsOf.get(f)!);
    const wanted = ids.filter((x): x is string => x !== null);
    // the ones the manifest walk read already, the rest (and all of them when a prefetch failed) read here
    const bodies = await (async () => {
      const pre = wanted.map(id => manifestBlobs.get(id));
      const rest = wanted.filter((_, k) => pre[k] === undefined);
      let got: Array<Buffer | null>;
      try {
        got = await Promise.all(pre.map(p => p ?? null));
      } catch {
        return await catFiles(cwd, wanted);
      }
      const more = await catFiles(cwd, rest);
      let j = 0;
      return got.map((g, k) => pre[k] === undefined ? more[j++] : g);
    })();
    // a blob git diff reported is in the trees: missing here (a partial clone) is not "the file is absent"
    const missing = bodies.indexOf(null);
    if (missing >= 0)
      throw new Guard(`cannot read blob ${wanted[missing]} that git diff reported (partial clone?)`);
    let k = 0;
    return ids.map(x => x === null ? null : bodies[k++]);
  })();
  manifestBodiesP.catch(() => {});
  const lockB = await lockBP;
  const lockAView = changed.includes(`yarn.lock`) ? await lockAP : lockB;
  // a lockfile whose file changed only its format (fullFormatView) reads the same at A and B
  const lockA = lockAView.equals(lockB) ? lockB : lockAView;
  const lockChanged = lockA !== lockB;
  const indexB = new LockIndex(lockB);
  // A's keys, indexed on first use (a dependency of a package a changed extension picks that B no longer lists)
  const indexA = lockA === lockB ? indexB : new LockIndex(lockA);
  // the install's selection, one model for both kinds (focus.ts): the stages below read only this. A whole-repo
  // bake's model reads A's workspaces from lockfile A when first needed
  const focus = focusModelOf(focusA, () => indexA.workspaceNames().keys());
  const changedEntriesA = new Map<string, LockEntry>();
  const changedEntriesB = new Map<string, LockEntry>();
  if (lockChanged) {
    const diff = (await lockDiffP).toString(`utf8`);
    // the lockfile's blob changed, so git must print at least one hunk: none means the diff text is not
    // git's own (an attribute, a driver or a setting git still applied) and nothing below can be trusted
    if (!/^@@ /m.test(diff))
      throw new Guard(`yarn.lock changed between A and B but git diff printed no hunks`);
    const linesA = new Lines(lockA);
    const linesB = new Lines(lockB);
    const startsA = new Set<number>();
    const startsB = new Set<number>();
    for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const [oa, ca, ob, cb] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      for (let l = oa; l < oa + ca; l++) {
        const s = entryStartAt(lockA, linesA.offsetOf(l));
        if (s >= 0)
          startsA.add(s);
      }
      for (let l = ob; l < ob + cb; l++) {
        const s = entryStartAt(lockB, linesB.offsetOf(l));
        if (s >= 0)
          startsB.add(s);
      }
      // a pure insertion or deletion also touches the entry it lands in
      if (ca === 0) {
        const s = entryStartAt(lockA, linesA.offsetOf(Math.max(1, oa)));
        if (s >= 0)
          startsA.add(s);
      }
      if (cb === 0) {
        const s = entryStartAt(lockB, linesB.offsetOf(Math.max(1, ob)));
        if (s >= 0)
          startsB.add(s);
      }
    }
    for (const s of startsA) {
      const {entry} = parseEntry(lockA, s);
      if (entry.resolution)
        changedEntriesA.set(entry.keys.join(`, `), entry);
    }
    for (const s of startsB) {
      const {entry} = parseEntry(lockB, s);
      if (entry.resolution)
        changedEntriesB.set(entry.keys.join(`, `), entry);
    }
  }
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

  // Yarn reads each workspace's manifest as focus-recursive edits it in memory (focusRecursiveUtils.FocusClass), so
  // every rule below reads that same view: A's side with A's classes here, B's side with B's classes once the
  // workspace set at B is known (below). A whole-repo install has every workspace `full`, whose view is the
  // manifest. The manifests as written are kept: some rules read them below
  const focusRaw = new Map<string, {a: any, b: any}>();
  // the class of each workspace added at B
  const focusAddedClass = new Map<string, focusRecursiveUtils.FocusClass>();
  for (const [f, entry] of manifests) {
    focusRaw.set(f, entry);
    const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
    const cls = focus.classA(p);
    // not a workspace at A: an added one gets its class below. A workspace whose class changes at B (worked
    // out below, from B's manifests) gets its B view again there
    if (cls === undefined)
      continue;
    manifests.set(f, {a: focusRecursiveUtils.focusView(entry.a, cls), b: focusRecursiveUtils.focusView(entry.b, cls)});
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
        if (absPathOf(raw, cwd) === null)
          throw new Guard(`${raw}: a local package listed by a package that is not a workspace (not modelled)`);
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
      fetchContext = await makeFetchContext(cwd, plugins);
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
        if (!same(e.dependencies, rangesOf(pkg.dependencies)) || !same(e.peerDependencies, rangesOf(pkg.peerDependencies)))
          throw new Guard(`${e.rawResolution}: its manifest's dependencies changed without a lockfile update (Yarn would resolve them again)`);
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
        throw new Guard(`could not resolve a local package again: ${error.message}`);
      }
      counts.localResolved = resolved;
      timings.localResolveMs = Date.now() - tl;
    }
  }
  lap(`sourceDeltaMs`);
  return {
    lockB, lockA, indexB, indexA, focus, changedEntriesA, changedEntriesB, manifests, focusRaw, focusAddedClass, localRewrite,
    localRelink, fetchContext,
  };
}
