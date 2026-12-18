import fs                                                                                               from 'fs';
import path                                                                                             from 'path';
import {focusRecursiveUtils}                                                                            from '@yarnpkg/plugin-workspace-tools';

import {WalkGraph, WalkRecord, WalkKey, Entry, keyOf, wsrootKey, portalRootKey, descriptorOrder, nameOrder,
  identOfKey, sortedWorkspaceOrder, projectOrder, workspaceCwds, discoveryOrder, workspaceLikeKey, innerWorkspaces} from '../walk';
import type {ReplayRecord}                                                                              from '../hoistReplay';
import {nameOfIdent}                                                                                    from '../state';
import {Guard, LockEntry, workspaceDeps, lockfileStaleStop}                                             from './common';
import {peersOf}                                                                                        from './lockfile';

// Tree B's walk graph straight from B's lockfile and workspace manifests, the way buildPackageTree reads them
// (planner/replayB.ts rebuilds the hoister input from it): every workspace from its manifest as focus-recursive
// presents it, every package from its lockfile entry with the bake's peer names for the idents tree A has. Tree A's
// state gives only the workspace order rule and those peer names. A case it does not model throws a Guard (the
// replay path then takes tree B from Yarn's own resolution)
export async function lockGraphB(ctx: any): Promise<{g: WalkGraph, innerKeys: Map<number, Array<number>>, order: Array<string>, fbB: Map<string, Record<string, WalkKey>>, edgeEditsB: Map<string, Set<string>>}> {
  const {cwd, state, indexA, indexB, lookupB, descriptorFor, isCompatible, focusA, focusClassOfB, stateHeader, timings, counts} = ctx;
  const t0 = Date.now();
  const wr = state.get(`\u0000walk`) as WalkRecord | null;
  const rr = state.get(`\u0000replay`) as ReplayRecord | null;
  if (!wr?.ok || !rr?.ok)
    throw new Guard(`tree A's walk record or replay record is not usable`);
  const stale = lockfileStaleStop();
  if (stale !== null)
    throw new Guard(`Yarn reads a package from disk, not from the lockfile (${stale})`);
  if (!rr.wsPeersCleared)
    throw new Guard(`workspace peer dependencies reach the hoister (not modelled)`);
  if (wr.order === `sorted` && process.env.AFM_AP_YARN_STATE_DISABLE === `1`)
    throw new Guard(`the bake sorted workspaces (AFM's ap-yarn-state plugin) but AFM_AP_YARN_STATE_DISABLE is set`);
  const g = new WalkGraph(wr);
  const identsA = new Set(wr.keys.map(identOfKey));
  const selfDefault = stateHeader?.layoutSettings?.nmSelfReferences !== false;

  // workspaces at B: every `<name>@workspace:<path>` resolution of B's lockfile, with its manifest from B's checkout
  const wsNames: Map<string, string> = indexB.workspaceNames();
  // a workspace manifest at B without a lockfile entry: Yarn would resolve it again
  for (const [f, {b}] of ctx.manifests ?? new Map()) {
    const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
    if (b && f.endsWith(`package.json`) && ctx.wsAtB?.has(p) && !wsNames.has(p))
      throw new Guard(`${f}: a workspace with no entry in B's lockfile`);
  }
  const wsB = new Map<string, {path: string, name: string, patterns: Array<string>}>();
  const viewOf = new Map<string, any>();
  // read in parallel: on a fresh checkout the manifests are not in the page cache yet
  const texts = new Map<string, string | null>();
  const queue = [...wsNames.keys()];
  await Promise.all(Array.from({length: 64}, async () => {
    for (let p = queue.pop(); p !== undefined; p = queue.pop())
      texts.set(p, await fs.promises.readFile(path.join(cwd, p, `package.json`), `utf8`).catch(() => null));
  }));
  for (const [p, name] of wsNames) {
    let raw: any;
    try {
      raw = JSON.parse(texts.get(p) ?? ``);
    } catch {
      throw new Guard(`${p || `.`}/package.json cannot be read at B`);
    }
    const patterns = Array.isArray(raw.workspaces) ? raw.workspaces : Array.isArray(raw.workspaces?.packages) ? raw.workspaces.packages : [];
    wsB.set(p, {path: p, name, patterns});
    let cls: focusRecursiveUtils.FocusClass = `full`;
    if (focusA) {
      const c = focusClassOfB(p);
      if (c === null)
        throw new Guard(`focus: the workspace classes at B are not known`);
      cls = c;
    }
    viewOf.set(p, {cls, m: focusRecursiveUtils.focusView(raw, cls)});
  }

  timings.lockGraphManifestsMs = Date.now() - t0;
  const fbB = new Map<string, Record<string, WalkKey>>();
  const pending: Array<[WalkKey, LockEntry | null]> = [];
  const done = new Set<WalkKey>();
  const need = (k: WalkKey, e: LockEntry | null) => {
    if (!done.has(k)) {
      done.add(k);
      pending.push([k, e]);
    }
  };
  // plugin-compat's built-in patches: Yarn hashes them again on every install (PatchResolver persists no
  // resolution), so a lockfile written by another Yarn can hold an older hash. Tree A's bake has this Yarn's hash for
  // a version it holds; another version keeps the lockfile's only when A's lockfile agrees with the bake on all of them
  const COMPAT = `@optional!builtin<compat/`;
  const compatHashA = new Map<string, string>();
  for (const k of wr.keys) {
    const ident = identOfKey(k);
    const m = ident.includes(COMPAT) ? /^(.*)&hash=([0-9a-f]+)$/.exec(ident) : null;
    if (m)
      compatHashA.set(m[1], m[2]);
  }
  let lockAgreesA: boolean | null = null;
  const compatFixed = (e: LockEntry): LockEntry => {
    const m = e.resolution.includes(COMPAT) ? /^(.*)&hash=([0-9a-f]+)$/.exec(e.resolution) : null;
    if (!m)
      return e;
    const h = compatHashA.get(m[1]);
    if (h !== undefined)
      return h === m[2] ? e : {...e, resolution: `${m[1]}&hash=${h}`};
    lockAgreesA ??= [...compatHashA].every(([base, hash]) => {
      const name = nameOfIdent(base);
      return indexA.patchLine(name, `${base.slice(name.length + 1)}&hash=${hash}`) >= 0;
    });
    if (!lockAgreesA)
      throw new Guard(`${e.resolution}: a built-in patch tree A does not hold, and A's lockfile hashes built-in patches differently`);
    return e;
  };
  // a dependency's target at B, or null where Yarn drops the edge (a package for another platform)
  const resolved = new Map<string, LockEntry | null>();
  const targetOf = (wsPath: string | null, name: string, range: string, parent: string): LockEntry | null => {
    const d = descriptorFor(wsPath, name, range, parent);
    let e = resolved.get(d);
    if (e === undefined) {
      // (LockIndex trims its keys: a range written with a trailing space, `npm:^1.0.4 `, is listed trimmed)
      e = (lookupB(d) ?? (d.trim() !== d ? lookupB(d.trim()) : null)) as LockEntry | null;
      // a patch a root resolution gives is bound to the root workspace, not to the package that lists the range
      if (!e && !range.startsWith(`patch:`) && /::locator=[^&]*$/.test(d))
        e = lookupB(d.replace(/::locator=[^&]*$/, `::locator=${encodeURIComponent(rootLocator)}`)) as LockEntry | null;
      // a workspace the planner's lookup does not know (added at B): its lockfile entry names its path
      if (!e && d.startsWith(`workspace:`, d.indexOf(`@`, 1) + 1)) {
        const res = indexB.resolutionByKey(d);
        const at = res?.indexOf(`@workspace:`) ?? -1;
        if (res && at > 0 && wsNames.has(res.slice(at + `@workspace:`.length).replace(/^\.$/, ``)))
          e = {keys: [d], resolution: res, dependencies: {}, peerDependencies: {}, peerMeta: [], other: []} as any;
      }
      if (!e)
        throw new Guard(`${d} (from ${parent}) is not in the lockfile at B`);
      if (!isCompatible(e))
        e = null;
      else
        e = compatFixed(e);
      resolved.set(d, e);
    }
    return e;
  };

  const rootLocator = `${wsNames.get(``)}@workspace:.`;
  // (the root's own node is the root: its self reference points back at it)
  done.add(g.keys[g.root]);
  // a workspace's `$wsroot$` entries: its own name (its self reference) first, then its dependencies (descriptor order)
  for (const [p, {name}] of wsB) {
    const {cls, m} = viewOf.get(p);
    const ident = `${name}@workspace:${p || `.`}`;
    const l: Array<Entry> = [];
    if (cls !== `cleared` && (m.installConfig?.selfReferences ?? selfDefault))
      l.push({name, target: keyOf(name, ident), peer: false});
    const deps = [...workspaceDeps(m)].sort((x, y) => descriptorOrder(x[0], y[0]));
    for (const [dn, range] of deps) {
      const e = targetOf(p, dn, range, ident);
      if (e === null)
        continue;
      l.push({name: dn, target: keyOf(dn, e.resolution), peer: false});
      need(keyOf(dn, e.resolution), e);
    }
    need(keyOf(name, ident), null);
    g.set(p === `` ? g.keys[g.root] : wsrootKey(name, p), l);
    done.add(p === `` ? g.keys[g.root] : wsrootKey(name, p));
  }

  // packages: own entry, peers, then dependencies (descriptor order; a package with peers, by name)
  const entryByIdent = new Map<string, LockEntry>();
  timings.lockGraphWorkspacesMs = Date.now() - t0;
  while (pending.length > 0) {
    const [k, given] = pending.pop()!;
    const ident = identOfKey(k);
    if (ident.includes(`@workspace:`)) {
      g.set(k, []);
      continue;
    }
    const e = given ?? entryByIdent.get(ident);
    if (!e)
      throw new Guard(`${ident}: no lockfile entry at B`);
    entryByIdent.set(ident, e);
    const raw = e.rawResolution ?? e.resolution;
    const soft = /@(portal|link):/.test(raw);
    if (soft) {
      // a soft link's own node holds none of its dependencies; an internal portal's `$wsroot$` node holds them
      g.set(k, []);
      if (raw.includes(`@portal:`)) {
        const rk = portalRootKey(ident);
        if (!done.has(rk)) {
          done.add(rk);
          const l: Array<Entry> = [];
          for (const [dn, range] of Object.entries(e.dependencies).sort((x, y) => descriptorOrder(x[0], y[0]))) {
            const t = targetOf(null, dn, range, ident);
            if (t === null)
              continue;
            l.push({name: dn, target: keyOf(dn, t.resolution), peer: false});
            need(keyOf(dn, t.resolution), t);
          }
          g.set(rk, l);
        }
      }
      continue;
    }
    const own = nameOfIdent(ident);
    // the hoister's peer names: the bake's (its instances' names and fallbacks; AFM's plugins drop some declared ones)
    // for an ident tree A has, else the entry's with Configuration.normalizePackage's `@types` peers
    const pn = identsA.has(ident) ? [...new Set([...(rr.peers[ident] ?? []), ...Object.keys(rr.fb[ident] ?? {})])] : peersOf(e);
    const l: Array<Entry> = [{name: own, target: keyOf(own, ident), peer: false}];
    // an alias's own entry is the package under its real name: a node of its own
    need(keyOf(own, ident), e);
    for (const p of [...pn].sort(descriptorOrder))
      l.push({name: p, target: null, peer: true});
    const fb: Record<string, WalkKey> = {};
    const regs: Array<[string, string]> = [];
    for (const [dn, range] of Object.entries(e.dependencies)) {
      const t = targetOf(null, dn, range, ident);
      if (t === null)
        continue;
      const tk = keyOf(dn, t.resolution);
      need(tk, t);
      if (pn.includes(dn))
        fb[dn] = tk;
      else
        regs.push([dn, tk]);
    }
    regs.sort((x, y) => pn.length > 0 ? nameOrder(x[0], y[0]) : descriptorOrder(x[0], y[0]));
    for (const [dn, tk] of regs)
      l.push({name: dn, target: tk, peer: false});
    fbB.set(ident, fb);
    g.set(k, l);
  }
  counts.lockGraphKeys = done.size;
  timings.lockGraphPackagesMs = Date.now() - t0;

  let order: Array<string> | null;
  if (wr.order === `sorted`) {
    order = sortedWorkspaceOrder(wsB.keys());
  } else {
    const all = new Set(wsB.keys());
    order = projectOrder(wsB, w => workspaceCwds(w, all));
  }
  if (order === null)
    throw new Guard(`Yarn's workspace order at B is beyond walk.ts (a workspaces pattern it cannot match)`);
  const portals = new Map<string, WalkKey>();
  const disc = discoveryOrder(g, order, p => wsB.get(p)?.name, portals);
  const keyAt = (p: string) => workspaceLikeKey(p, x => wsB.get(x)?.name, portals) ?? wsrootKey(wsB.get(p)?.name ?? ``, p);
  const innerKeys = new Map<number, Array<number>>();
  for (const [p, l] of innerWorkspaces(disc))
    innerKeys.set(p === `` ? g.root : g.intern(keyAt(p)), l.map(c => g.intern(keyAt(c))));
  timings.lockGraphMs = Date.now() - t0;
  return {g, innerKeys, order, fbB, edgeEditsB: new Map()};
}
