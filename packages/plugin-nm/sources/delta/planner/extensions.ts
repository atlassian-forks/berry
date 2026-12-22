import {isDeepStrictEqual} from 'util';

import {Guard, LockEntry, recordedInTreeA}  from './common';
import {userPackageExtensions, CORE_CHANGE} from '../tooling';
import {entryStartAt, parseEntry}           from './lockfile';
import {ruleHit}                            from '../rules';
import {nameOfIdent, StateNameRecord}       from '../state';
import type {readChanges}                   from './changedFiles';
import type {readSourceDelta}               from './sourceDelta';
import type {openState}                     from './stateFile';
import type {Base, From}                    from './context';

export type FollowExtensionsInput =
  Base<`counts`>
  & From<typeof readChanges, `focusA` | `packageExtensionsChanged` | `rcA` | `rcB`>
  & From<typeof readSourceDelta, `changedEntriesA` | `changedEntriesB` | `focusRaw` | `indexA` | `indexB` | `lockA` | `lockB` | `manifests`>
  & From<typeof openState, `state`>;

// packageExtensions: the lockfile entries a changed extension picks, and B's and A's packages as Yarn extends
// them
export function followExtensions(input: FollowExtensionsInput) {
  const {
    changedEntriesA, changedEntriesB, counts, focusA, focusRaw, indexA, indexB, lockA, lockB, manifests, packageExtensionsChanged, rcA,
    rcB, state,
  } = input;
  // Package extensions (Configuration.normalizePackage): the lockfile holds packages as published, Yarn links
  // them with the extensions' dependencies, peer dependencies and peer meta added where the package lacks them
  const extensionRecord = state.get<Array<[string, string, Array<Array<any>>]>>(`\u0000extensions`);
  if (extensionRecord === null)
    throw new Guard(`state file has no package extensions record: bake tree A again with this build`, `state-no-extensions-record`);
  const extensionsByName = new Map<string, Array<[string, Array<Array<any>>]>>();
  for (const [ident, range, ops] of extensionRecord) {
    const l = extensionsByName.get(ident) ?? [];
    l.push([range, ops]);
    extensionsByName.set(ident, l);
  }
  // A .yarnrc.yml packageExtensions change (W11): B's list is the bake's with A's .yarnrc.yml extensions taken
  // out and B's put in where Yarn registers them (after the plugins', grouped by package); every lockfile entry a
  // changed selector picks, at A and at B, is a changed entry, A's extended with A's list and B's with B's
  let extensionsByNameA = extensionsByName;
  const pickedByExtensions = new Set<string>();
  if (packageExtensionsChanged) {
    const listA = userPackageExtensions(rcA);
    const listB = userPackageExtensions(rcB);
    const key = (x: any) => JSON.stringify(x);
    const recordB = [...extensionRecord];
    for (const ua of listA) {
      let at = -1;
      for (let k = recordB.length - 1; k >= 0 && at < 0; k--)
        if (key(recordB[k]) === key(ua))
          at = k;
      if (at < 0)
        throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions changed, and the bake's extensions do not hold A's ${ua[0]}@${ua[1]})`, `extensions-not-in-bake`);
      recordB.splice(at, 1);
    }
    for (const ub of listB) {
      let at = -1;
      for (let k = recordB.length - 1; k >= 0 && at < 0; k--)
        if (recordB[k][0] === ub[0])
          at = k;
      recordB.splice(at < 0 ? recordB.length : at + 1, 0, ub);
    }
    extensionsByNameA = new Map(extensionsByName);
    extensionsByName.clear();
    for (const [ident, range, ops] of recordB) {
      const l = extensionsByName.get(ident) ?? [];
      l.push([range, ops]);
      extensionsByName.set(ident, l);
    }
    const inA = new Set(listA.map(key));
    const inB = new Set(listB.map(key));
    const selectors = [...listA.filter(x => !inB.has(key(x))), ...listB.filter(x => !inA.has(key(x)))];
    const {semverUtils} = require(`@yarnpkg/core`);
    let picked = 0;
    for (const [buf, entries] of [[lockA, changedEntriesA], [lockB, changedEntriesB]] as const) {
      for (const [ident, range] of selectors) {
        const needle = `  resolution: "${ident}@`;
        for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) {
          if (buf[at - 1] !== 10)
            continue;
          const start = entryStartAt(buf, at);
          if (start < 0)
            continue;
          const {entry} = parseEntry(buf, start);
          const k = entry.keys.join(`, `);
          if (entry.version === undefined || entries.has(k) || !semverUtils.satisfiesWithPrereleases(entry.version, range))
            continue;
          entries.set(k, entry);
          pickedByExtensions.add(k);
          picked++;
        }
      }
    }
    counts.extensionSelectors = selectors.length;
    counts.extensionEntries = picked;
    ruleHit(`pkgext-change-followed`, selectors.map(x => x[0]).join(`,`) || `(no selector)`);
    counts.lockEntriesA = changedEntriesA.size;
    counts.lockEntriesB = changedEntriesB.size;
  }
  // (`hits` counts the `pkgext-applied` hits, for a memo to replay)
  const makeExtend = (byName: typeof extensionsByName, hits?: {n: number}) => {
    const extended = new WeakSet<LockEntry>();
    return <T extends LockEntry | null | undefined>(e: T): T => {
    if (!e || extended.has(e))
      return e;
    extended.add(e);
    const name = nameOfIdent(e.rawResolution ?? e.resolution);
    const list = byName.get(name);
    if (!list || e.version === undefined)
      return e;
    const {semverUtils} = require(`@yarnpkg/core`);
    for (const [range, ops] of list) {
      if (!semverUtils.satisfiesWithPrereleases(e.version, range))
        continue;
      if (ops.length > 0) {
        ruleHit(`pkgext-applied`, name);
        if (hits)
          hits.n++;
      }
      for (const op of ops) {
        if (op[0] === `m`) {
          if (!e.peerMeta.includes(op[1]))
            e.peerMeta.push(op[1]);
          continue;
        }
        const at = op[1].indexOf(`@`, 1);
        const dn = op[1].slice(0, at);
        const dr = op[1].slice(at + 1);
        if (op[0] === `d`) {
          // normalizeDependency: a semver range or a tag takes the default protocol
          if (!(dn in e.dependencies))
            e.dependencies[dn] = /^[a-z]+:/.test(dr) ? dr : `npm:${dr}`;
        } else if (!(dn in e.peerDependencies)) {
          e.peerDependencies[dn] = dr;
        }
      }
    }
    return e;
    };
  };
  // B's packages with B's extensions (every later read of B's lockfile), A's with A's
  const extendHits = {n: 0};
  const extend = makeExtend(extensionsByName, extendHits);
  const extendA = makeExtend(extensionsByNameA);
  // B's entry by key with B's extensions, parsed and extended once: callers only read it. Each lookup makes the
  // same rule hits as a fresh parse and extend would
  const extendedByKeyB = new Map<string, {e: LockEntry | null, hits: number, name: string}>();
  const entryByKeyExtB = (descriptor: string): LockEntry | null => {
    let m = extendedByKeyB.get(descriptor);
    if (m === undefined) {
      const e = indexB.entryByKey(descriptor);
      extendHits.n = 0;
      extend(e);
      m = {e, hits: extendHits.n, name: e ? nameOfIdent(e.rawResolution ?? e.resolution) : ``};
      extendedByKeyB.set(descriptor, m);
    } else {
      for (let k = 0; k < m.hits; k++) {
        ruleHit(`pkgext-applied`, m.name);
      }
    }
    return m.e;
  };
  for (const e of changedEntriesA.values())
    extendA(e);
  for (const e of changedEntriesB.values())
    extend(e);
  // An entry a changed extension picks keeps its ident: where the change touches peers (its own, or a dependency
  // it gains or loses that another of its dependencies peers on), Yarn makes other virtual copies of what is
  // already in the tree, which the placer does not follow for an unchanged ident (not handled yet)
  for (const k of pickedByExtensions) {
    const ea = changedEntriesA.get(k);
    const eb = changedEntriesB.get(k);
    if (!ea || !eb)
      continue;
    const what = eb.rawResolution ?? eb.resolution;
    if (JSON.stringify(Object.entries(ea.peerDependencies).sort()) !== JSON.stringify(Object.entries(eb.peerDependencies).sort()) || JSON.stringify([...ea.peerMeta].sort()) !== JSON.stringify([...eb.peerMeta].sort()))
      throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions change the peer dependencies of ${what})`, `extensions-change-peers`);
    const moved = [...new Set([...Object.keys(ea.dependencies), ...Object.keys(eb.dependencies)])].filter(n => ea.dependencies[n] !== eb.dependencies[n]);
    if (moved.length === 0)
      continue;
    for (const [dn, dr] of [...Object.entries(ea.dependencies), ...Object.entries(eb.dependencies)]) {
      if (moved.includes(dn))
        continue;
      const de = indexB.entryByKey(`${dn}@${dr}`) ?? indexA.entryByKey(`${dn}@${dr}`);
      if (de === null)
        throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions change ${what}, and its dependency ${dn}@${dr} is not in the lockfile)`, `extensions-dependency-not-in-lockfile`);
      const peers = new Set([...Object.keys(de.peerDependencies), ...de.peerMeta]);
      const hit = moved.find(n => peers.has(n));
      if (typeof hit !== `undefined`)
        throw new Guard(`${CORE_CHANGE}.yarnrc.yml (packageExtensions give ${what} ${hit}, which its dependency ${dn} peers on)`, `extensions-give-peer`);
    }
  }

  const pendingPeerGains: Array<{name: string, ident: string, guard: Guard}> = [];
  // A changed package that gains a dependency another of its dependencies peers on (a new version, or one an
  // unchanged packageExtensions selector picks only at B): Yarn's peer pass gives that sibling the new package
  // where its peer was missing (Project.ts resolvePeerDependencies, "parent's dependencies"), so its virtual copy
  // and everything it passes the peer on to change, while its ident and folder stay. The placer does not follow a
  // peer provision of an unchanged ident that was missing in tree A (1125-12+12h-rev: @post-office/shared-contracts
  // 100.0.1795074146928 gains graphql through .yarnrc.yml, @apollo/client peers on it, and Yarn nests graphql-tag
  // and @graphql-typed-document-node/core under shared-contracts). Losing such a dependency is followed (tree A's
  // peer uses show who read it). Not handled yet: the exact path stands in
  {
    // Prefer the versions replaced by this resolution when tree A's descriptors identify them.
    const rawOf = (f: string) => (focusA ? focusRaw : manifests).get(f)?.b;
    const pickOf = (m: any, n: string) => m?.resolutions?.[n] ?? m?.dependencies?.[n] ?? m?.devDependencies?.[n];
    // a workspace user's descriptor for the name at B, from its lockfile entry (and for `root:`, the product's and
    // the root's manifests as AFM's root: plugin reads them, when both are among the changed files); null: not known
    // B's entry for a key as written, parsed once (read only)
    const peeked = new Map<string, LockEntry | null>();
    const peekB = (key: string) => {
      let e = peeked.get(key);
      if (e === undefined) {
        e = indexB.entryByKey(key);
        peeked.set(key, e);
      }
      return e;
    };
    const wsDescriptorAtB = (u: string, c: string, name: string): string | null => {
      if (!u.includes(`$wsroot$@`))
        return null;
      const range = peekB(u.replace(`$wsroot$@`, `@`))?.dependencies[name];
      if (range === undefined)
        return null;
      let r: string | undefined = range;
      if (r.startsWith(`root:`)) {
        const product = c.split(`/`)[0];
        const pm = c === `` ? undefined : rawOf(`${product}/package.json`);
        const rm = rawOf(`package.json`);
        if ((c !== `` && pm === undefined) || rm === undefined || rm?.resolutions?.[name] !== undefined)
          return null;
        r = pickOf(pm, name) ?? pickOf(rm, name);
        if (r === undefined)
          return null;
      }
      return `${name}@${/^[a-z]+:/.test(r) ? r : `npm:${r}`}`;
    };
    // a key's resolution as written at B (null: no entry), and its extended entry at A (read only here)
    const rawResolutionB = (key: string) => indexB.rawResolutionByKey(key);
    const extendedA = new Map<string, LockEntry | null>();
    const extendedEntryA = (key: string) => {
      let e = extendedA.get(key);
      if (e === undefined) {
        e = extendA(indexA.entryByKey(key));
        extendedA.set(key, e);
      }
      return e;
    };
    const replacedAt = (name: string, what: string): Array<LockEntry> | null => {
      const out = new Map<string, LockEntry>();
      for (const x of state.get<StateNameRecord>(name)?.uses ?? []) {
        if (x.peer || x.self)
          continue;
        if (!x.r)
          return null;
        const rb = rawResolutionB(x.r);
        if (rb !== null && rb !== what)
          continue;
        if (rb === null) {
          const d = wsDescriptorAtB(x.u, x.c, name);
          const r = d === null ? null : rawResolutionB(d);
          if (r !== null && r !== what)
            continue;
        }
        const ea = extendedEntryA(x.r);
        if (ea === null)
          return null;
        out.set(ea.rawResolution ?? ea.resolution, ea);
      }
      if (out.size === 0)
        return null;
      ruleHit(`gained-against-replaced`, name);
      return [...out.values()];
    };
    // Git can report an unchanged entry as removed and reinserted when a neighbouring key moves.
    const fallbackCandidate = (ea: LockEntry) => {
      const eb = changedEntriesB.get(ea.keys.join(`, `));
      if (!eb || !isDeepStrictEqual(ea, eb))
        return true;
      const record = state.get<StateNameRecord>(nameOfIdent(ea.rawResolution ?? ea.resolution));
      if (record === null || record.uses.some(x => x.i === ea.resolution) || record.folders.some(f => f.i === ea.resolution))
        return true;
      ruleHit(`gained-unchanged-unused`, ea.resolution);
      return false;
    };
    const byNameA = new Map<string, Array<LockEntry>>();
    for (const e of changedEntriesA.values()) {
      const n = nameOfIdent(e.rawResolution ?? e.resolution);
      const l = byNameA.get(n) ?? [];
      l.push(e);
      byNameA.set(n, l);
    }
    for (const [k, eb] of changedEntriesB) {
      if (pickedByExtensions.has(k))
        continue;
      const what = eb.rawResolution ?? eb.resolution;
      // (workspaces: their manifest changes are followed above)
      if (what.includes(`@workspace:`))
        continue;
      const name = nameOfIdent(what);
      const sameName = byNameA.get(name);
      if (!sameName)
        continue;
      // the same package at A when it is there (its entry changed for another reason): another version's
      // dependencies are not what this one gains
      const same = sameName.filter(ea => (ea.rawResolution ?? ea.resolution) === what);
      const replaced = same.length > 0 ? same : replacedAt(name, what);
      const olds = replaced ?? sameName.filter(fallbackCandidate);
      const gained = Object.keys(eb.dependencies).filter(dn => olds.some(ea => !(dn in ea.dependencies)));
      if (gained.length === 0)
        continue;
      for (const [dn, dr] of Object.entries(eb.dependencies)) {
        if (gained.includes(dn))
          continue;
        // the dependency's entry; when its key is not in the lockfile as written (a root resolutions entry
        // rewrites it, say), every entry of the name at B: any of them peering on a gained name stops
        const de = extend(indexB.entryByKey(`${dn}@${dr}`));
        const candidates: Array<LockEntry> = de ? [de] : [];
        if (!de) {
          for (const at of indexB.resolutionLinesStartingWith(`${dn}@`)) {
            const start = entryStartAt(lockB, at);
            if (start >= 0)
              candidates.push(extend(parseEntry(lockB, start).entry));
          }
          if (candidates.length === 0)
            throw new Guard(`${what} gains ${gained.join(`, `)}, and its dependency ${dn}@${dr} is not in the lockfile at HEAD`, `gained-dependency-not-in-lockfile-b`);
        }
        const peers = new Set(candidates.flatMap(e => [...Object.keys(e.peerDependencies), ...e.peerMeta]));
        const hit = gained.find(n => peers.has(n));
        if (typeof hit !== `undefined`) {
          // a name tree A does not hold at all (focused: only other products use it): Yarn makes its virtual copies
          // as for any package new to the tree, and versions used elsewhere are not what it gains (ci-gain-volt:
          // volt's new @atlassian/viz-platform-embed 1025.1.0 against jira's 755.0.0, which lacks react-intl)
          const recorded = recordedInTreeA(state, name);
          if (recorded === false) {
            ruleHit(`gained-new-to-tree`, what);
            break;
          }
          const subcase = recorded === null ? `gained-name-unknown` : same.length > 0 ? `gained-same-version-at-a` : `gained-other-version-at-a`;
          const guard = new Guard(`${what} gains ${hit}, which its dependency ${dn} peers on (Yarn gives ${dn} another virtual copy; not modelled)`, subcase);
          const prior = changedEntriesA.get(k)?.rawResolution;
          const archiveChange = prior !== undefined && (prior.startsWith(`${what}::__archiveUrl=`) || what.startsWith(`${prior}::__archiveUrl=`));
          // Focus and singleton overrides can leave a registry version unused. Check after placement.
          if (replaced === null && recorded && (focusA || archiveChange) && what.startsWith(`${name}@npm:`) && eb.keys.every(key => nameOfIdent(key) === name)) {
            pendingPeerGains.push({name, ident: eb.resolution, guard});
            break;
          }
          throw guard;
        }
      }
    }
  }

  // A package that stays (same resolution at A and B) while its peer dependencies change: Yarn makes other
  // virtual copies of it and moves what its peers decide (a portal's edited manifest, an extension), which the
  // placer does not follow for an unchanged ident. A registry, git or tarball package cannot change its manifest
  // without a new resolution, and a `file:` package's resolution carries a hash of its files; a `link:` package
  // has no peers. Workspaces' peers are not in the lockfile (their manifests, below)
  {
    const peerSig = (e: LockEntry) => JSON.stringify([Object.entries(e.peerDependencies).sort(), [...e.peerMeta].sort()]);
    const byRawA = new Map<string, LockEntry>();
    for (const e of changedEntriesA.values())
      byRawA.set(e.rawResolution ?? e.resolution, e);
    for (const eb of changedEntriesB.values()) {
      const raw = eb.rawResolution ?? eb.resolution;
      const ea = byRawA.get(raw);
      if (ea && peerSig(ea) !== peerSig(eb))
        throw new Guard(`peer dependencies of ${raw} changed without a new resolution (Yarn makes other virtual copies of it; not modelled)`, `peers-changed-same-resolution`);
    }
  }
  // the names a packageExtension at B applies to (it can add peers the lockfile does not list)
  const extendedNames = new Set(extensionsByName.keys());
  return {extend, entryByKeyExtB, extendedNames, pendingPeerGains};
}
