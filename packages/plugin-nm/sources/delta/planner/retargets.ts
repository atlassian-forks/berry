import {workspaceDeps, Guard, Use, stopIfPeerWithDefault} from './common';
import type {LockEntry}           from './common';
import {ruleHit}                   from '../rules';
import {devirt}                    from './lockfile';
import {hoisterIdentOf}            from '../placer';
import type {readChanges}          from './changedFiles';
import type {readSourceDelta}      from './sourceDelta';
import type {checkEntries}         from './entryChecks';
import type {seedChanges}          from './seeds';
import type {readManifestChanges}  from './manifestChanges';
import type {workingUses}          from './uses';
import type {peerDecisions}        from './peerDecisions';
import type {Base, From}           from './context';

export type RetargetUsesInput =
  Base<`counts`>
  & From<typeof readChanges, `focusA`>
  & From<typeof readSourceDelta, `changedEntriesB` | `focusRaw`>
  & From<typeof checkEntries,
    `checkSupportedEntry` | `descA` | `descB` | `isCompatible` | `isSoftEntry` | `isWorkspaceEntry`>
  & From<typeof seedChanges, `lookupB` | `retarget` | `userChanges`>
  & From<typeof readManifestChanges,
    `descriptorFor` | `productResolutionChanges` | `reResolveNames` | `wsChanges`>
  & From<typeof workingUses,
    `addSeed` | `chainOf` | `containersB` | `entryByResolutionB` | `getUses` | `noteUser` | `rec`>
  & From<typeof peerDecisions, `providerChanged` | `withPeers`>;

// `root:` follows, re-resolution and descriptor retargets on unchanged users
export function retargetUses(input: RetargetUsesInput) {
  const {
    addSeed, chainOf, changedEntriesB, checkSupportedEntry, containersB, counts, descA, descB, descriptorFor,
    entryByResolutionB, focusA, focusRaw, getUses, isCompatible, isSoftEntry, isWorkspaceEntry, lookupB, noteUser, productResolutionChanges,
    providerChanged, reResolveNames, rec, retarget, userChanges, withPeers, wsChanges,
  } = input;
  // The descriptors regular uses were rewritten from and to (`root:` follows, re-resolution): Yarn gives a virtual
  // package's peer its provider's descriptor, so a peer use of a descriptor that is gone at B follows its
  // provider's rewrite when every regular use of that descriptor took the same one (retarget below)
  const rewrittenTo = new Map<string, Set<string>>();
  const noteRewrite = (from: string | undefined, to: string) => {
    if (from === undefined)
      return;
    let s = rewrittenTo.get(from);
    if (!s) {
      s = new Set();
      rewrittenTo.set(from, s);
    }
    s.add(to);
  };

  // `root:` users follow the product manifest, then the root manifest
  const followNames = new Map<string, Set<string>>();
  for (const [wsPath, changes] of wsChanges)
    followNames.set(wsPath, new Set(changes.keys()));
  // focused: AFM's root: plugin reads the product's package.json as written (getProductManifest), whatever the
  // product's class (a cleared product's dependencies are empty in the focused view)
  if (focusA) {
    for (const [f, r] of focusRaw) {
      const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
      if (p.includes(`/`) || r.a === null || r.b === null)
        continue;
      const da = workspaceDeps(r.a);
      const db = workspaceDeps(r.b);
      for (const n of new Set([...da.keys(), ...db.keys()])) {
        if (da.get(n) === db.get(n))
          continue;
        let names = followNames.get(p);
        if (!names)
          followNames.set(p, names = new Set());
        if (!names.has(n)) {
          names.add(n);
          ruleHit(`focus-root-follow-written`, `${p || `<root>`} ${n}`);
        }
      }
    }
  }
  for (const [wsPath, names] of followNames) {
    const isRoot = wsPath === ``;
    const isProduct = !isRoot && !wsPath.includes(`/`);
    if (!isRoot && !isProduct)
      continue;
    for (const name of names) {
      addSeed(name);
      const uses = getUses(name);
      for (const x of uses) {
        if (!x.root || x.peer)
          continue;
        if (isProduct && !(x.c === wsPath || x.c.startsWith(`${wsPath}/`)))
          continue;
        const descriptor = descriptorFor(x.c, name, `root:*`, x.u);
        noteRewrite(x.r, descriptor);
        if (descriptor === x.r)
          continue;
        ruleHit(`root-range-follow`, name);
        const entry = lookupB(descriptor);
        if (!entry)
          throw new Guard(`${descriptor} (root: for ${x.c}) is not in the lockfile at HEAD`, `root-dep-missing`);
        const known = (rec(name)?.folders ?? []).some(fo => devirt(fo.loc) === entry.resolution) || uses.some(y => y.i === entry.resolution);
        if (!known) {
          checkSupportedEntry(entry);
          if (!userChanges.has(entry.resolution))
            userChanges.set(entry.resolution, {from: null, to: entry});
        } else if (entry.resolution !== x.i) {
          stopIfPeerWithDefault(entry, x.u);
        }
        const oldEntry = descA.get(x.r ?? ``) ?? (x.r ? lookupB(x.r) : null);
        x.r = descriptor;
        x.i = entry.resolution;
        x.dm = undefined;
        x.mmb = undefined;
        x.rm = undefined;
        x.ph = undefined;
        withPeers(x, name, entry, oldEntry);
        noteUser(x.u);
        providerChanged(x.c, x.u, name);
      }
    }
  }

  // Re-resolution (resolutions edits, singleton flips): every use of the name takes its range from
  // its user's lockfile entry at B (workspaces too: their entries list their dependencies) and goes
  // through the resolution step again
  const reResolve = (name: string, only?: (x: Use) => boolean) => {
    addSeed(name);
    for (const x of getUses(name)) {
      if (x.peer || (only && !only(x)))
        continue;
      const userRes = x.u.replace(`$wsroot$@`, `@`);
      // a workspace's link to itself is not a dependency
      if (userRes === x.i)
        continue;
      // a user that goes at B (its own resolution was bumped too, say by the same resolutions edit) has no
      // entry there: placement drops its uses, and the package replacing it reads its ranges from its own entry
      const userChange = userChanges.get(userRes) ?? userChanges.get(hoisterIdentOf(userRes));
      if (userChange && userChange.from !== null && userChange.to === null)
        continue;
      const ue = entryByResolutionB(userRes);
      const range = ue?.dependencies[name];
      if (range === undefined)
        throw new Guard(`${name}: no range for it in ${userRes}'s lockfile entry`, `no-range`);
      const descriptor = descriptorFor(containersB.get(x.c)?.[2] ? x.c : null, name, range, x.u);
      noteRewrite(x.r, descriptor);
      if (descriptor === x.r)
        continue;
      const entry = lookupB(descriptor);
      if (!entry)
        throw new Guard(`${descriptor} (re-resolved for ${x.u}) is not in the lockfile at HEAD`, `re-resolved-missing`);
      const isWs = isWorkspaceEntry(entry);
      const known = isWs || (rec(name)?.folders ?? []).some(fo => devirt(fo.loc) === entry.resolution) || getUses(name).some(y => y.i === entry.resolution);
      if (!known) {
        checkSupportedEntry(entry);
        if (!userChanges.has(entry.resolution))
          userChanges.set(entry.resolution, {from: null, to: entry});
      } else if (!isWs && entry.resolution !== x.i) {
        stopIfPeerWithDefault(entry, x.u);
      }
      const oldEntry = descA.get(x.r ?? ``) ?? (x.r ? lookupB(x.r) : null);
      x.r = descriptor;
      x.i = entry.resolution;
      if (isWs || isSoftEntry(entry))
        x.soft = 1;
      else
        x.soft = undefined;
      x.dm = undefined;
      x.mmb = undefined;
      x.rm = undefined;
      x.ph = undefined;
      if (!isWs)
        withPeers(x, name, entry, oldEntry);
      noteUser(x.u);
    }
  };
  for (const name of reResolveNames)
    reResolve(name);
  for (const [product, names] of productResolutionChanges)
    for (const name of names)
      reResolve(name, x => !!x.root && (x.c === product || x.c.startsWith(`${product}/`)));

  // Descriptor retargets on unchanged users
  const peerChanged = new Set<string>();
  // B's changed lockfile entries by resolution (the first one, as entryByResolutionB takes it), built on first use
  let changedByResB: Map<string, LockEntry> | null = null;
  const changedEntryB = (res: string) => {
    if (changedByResB === null) {
      changedByResB = new Map();
      for (const e of changedEntriesB.values())
        if (!changedByResB.has(e.resolution))
          changedByResB.set(e.resolution, e);
    }
    return changedByResB.get(res);
  };
  for (const [descriptor, to] of retarget) {
    const name = descriptor.slice(0, descriptor.indexOf(`@`, 1));
    // Yarn never links a package for another platform: a retarget that crosses that line drops or adds a folder
    // and its dependencies, which this pass does not do (userChanges skips such a package the same way)
    const entryA = descA.get(descriptor) ?? null;
    const entryB = descB.get(descriptor) ?? null;
    if (entryA !== null && entryB !== null && isCompatible(entryA) !== isCompatible(entryB))
      throw new Guard(`${descriptor} retargets from ${entryA.resolution} to ${entryB.resolution}, and only ${isCompatible(entryB) ? `the new` : `the old`} one is for this platform`, `retarget-platform-changes`);
    // a package's dependency on its own name that resolved to itself: tree A has no use for it (hoist.ts drops the
    // self edge), and at B Yarn nests the new target in the package's folder: not modelled. Looked up at B only when
    // tree A's entry or B's changed one lists the name (B's entry of the package is a changed one: its keys change)
    const self = entryA?.resolution;
    if (self && to !== null && to !== self && (entryA!.dependencies[name] !== undefined || changedEntryB(self)?.dependencies[name] !== undefined)) {
      counts.selfRefLookups = (counts.selfRefLookups ?? 0) + 1;
      const selfRange = entryByResolutionB(self)?.dependencies[name];
      if (selfRange !== undefined && descriptorFor(null, name, selfRange, self) === descriptor) {
        throw new Guard(`${descriptor}: ${self}'s dependency on its own name retargets from itself to ${to}`, `self-reference-retarget`);
      }
    }
    const r = rec(name);
    if (!r)
      continue;
    if (!r.uses.some(x => x.r === descriptor))
      continue;
    addSeed(name);
    if (entryB !== null && to !== null && !userChanges.has(to))
      stopIfPeerWithDefault(entryB, `the users of ${descriptor}`);
    const uses = getUses(name);
    for (const x of uses) {
      if (x.r !== descriptor)
        continue;
      const userChange = userChanges.get(x.u);
      if (userChange && userChange.to === null)
        continue;
      if (x.peer) {
        // a peer use takes what its provider resolves: the first folder up with a regular use of the name
        let prov: string | null = to;
        if (prov === null) {
          for (const c of chainOf(x.c).slice(1)) {
            const y = uses.find(z => !z.peer && z.c === c);
            if (y) {
              prov = y.i;
              break;
            }
          }
        }
        // no provider in the folder chain (a hoisted user whose provider is a workspace elsewhere): the
        // descriptor Yarn gave the peer is its provider's, which a resolutions edit or a `root:` follow
        // rewrote; when every regular use of it took the same descriptor, so did the provider
        if (prov === null && to === null) {
          const tos = rewrittenTo.get(descriptor);
          const e = tos && tos.size === 1 ? lookupB([...tos][0]) : null;
          if (e) {
            ruleHit(`peer-follows-rewrite`, name);
            prov = e.resolution;
          }
        }
        if (prov !== null && prov !== x.i) {
          ruleHit(`retarget-peer-use`, name);
          x.i = prov;
          noteUser(x.u);
        }
        continue;
      }
      if (to === null)
        throw new Guard(`${descriptor} no longer resolves but ${x.u} still uses it`, lookupB(descriptor) ? `descriptor-in-lockfile-b` : `descriptor-not-in-lockfile-b`);
      const before = JSON.stringify([x.pn ?? [], x.pr ?? {}]);
      noteUser(x.u);
      // tree A's refusals belong to the old ident: the ones its dependencies explain are carried (carriedOf)
      if (!x.rm && x.mmb && x.mmb.length > 0 && x.i !== to)
        x.rm = {i: x.i, mmb: x.mmb};
      x.i = to;
      x.dm = undefined;
      x.mmb = undefined;
      const phA = x.ph;
      x.ph = undefined;
      withPeers(x, name, descB.get(descriptor) ?? null, descA.get(descriptor) ?? null);
      if (process.env.NM_DELTA_TRACE?.split(`,`).includes(name))
        process.stderr.write(`[nm-delta trace ${name}] retarget ${x.u} at ${x.c || `<root>`} -> ${to}: peers ${before} -> ${JSON.stringify([x.pn ?? [], x.pr ?? {}])}; ph ${phA ?? `-`}\n`);
      if (JSON.stringify([x.pn ?? [], x.pr ?? {}]) !== before) {
        // Tree A's peer check passed above the folder that B's peer decisions name for the retargeted use:
        // hoist.ts checks the peer along the path it walks to the user's node, and a node shared by several
        // parents (adminhub 1002-0230-rw-6cc422: post-office's @apollo/client instance, also reached through
        // workspaces that list it as `root:*` and not graphql) is checked along the first path, not along the
        // folder chain. Without tree A's record the placer would refuse what Yarn let through
        if (phA !== undefined && x.pr) {
          const chain = chainOf(x.c);
          const top = chain.indexOf(phA);
          for (const [pname, spec] of Object.entries(x.pr)) {
            const [kind, js] = spec.split(`|`);
            const j = Number(js);
            if (kind === `t` && j >= 0 && top > j)
              throw new Guard(`${name}: peer check of ${x.u} at ${x.c || `<root>`} (${pname}): tree A's passed up to ${phA || `<root>`}, above ${chain[j] || `<root>`} that B's peer decisions name`, `peer-check-passed-above`);
          }
        }
        peerChanged.add(name);
      } else if (phA !== undefined) {
        // hoist.ts's peer check reads only the target's peer names and the nodes the user's path resolves them
        // to, never the target's version: with the same peer names decided at the same folders as the same
        // idents, the check passes as far as it did in tree A (@babel/plugin-transform-optional-chaining 7.28.6
        // -> 7.29.7 for confluence's jscodeshift, whose own @babel/core 7.29.7 Yarn let it pass to the root).
        // A peer whose folders move later is checked again (phStands)
        x.ph = phA;
        ruleHit(`peer-record-kept-on-retarget`, name);
      }
    }
  }
}
