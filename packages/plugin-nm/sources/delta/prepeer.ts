// `install --delta`: Yarn's prepared package graph before the peer pass, kept from the bake (record `\0prepeer`)
// so the exact path (exact.ts) runs Yarn's resolver and preparePackage only for what tree A's copy cannot vouch
// for. What preparePackage reads besides a package:
//   - its original (the lockfile entry or, for a workspace, its manifest as AFM's install command leaves it);
//   - the root manifest's `resolutions` naming one of its dependencies (CorePlugin);
//   - for a workspace's `root:` ranges, those names in its product's manifest and the root manifest (AFM's
//     root-protocol.js reads both from disk);
//   - packageExtensions, the Yarn bundle (compat patches, normalisation) and the plugins able to change a package
//     (reduceDependency, package extensions, resolvers): one context key, all or nothing.
// A descriptor resolves as Project.resolveEverything resolves it: the lockfile first, else Yarn's resolver chain
// (a `workspace:` range is taken from tree A when that name's workspaces are the same).

import {Project, structUtils, Package, Descriptor, Locator, LocatorHash} from '@yarnpkg/core';
import {npath, ppath, PortablePath}                                     from '@yarnpkg/fslib';
import {parseSyml}                                                      from '@yarnpkg/parsers';
import crypto                                                           from 'crypto';
import fs                                                               from 'fs';

/** A meta object's own keys in order, `[key]` for a key whose value is undefined (JSON would drop it) */
type SMeta = Array<[string] | [string, any]>;

type SPkg = {l: string, v: string | null, lang: string, lt: string, c: string | null, d: Array<string>, p: Array<string>, dm: Array<[string, Array<[string | null, SMeta]>]>, pm: Array<[string, SMeta]>, b: Array<[string, string]>};

// The record is JSON. Yarn's Manifest.load gives every dependenciesMeta entry all of {built, optional, unplugged}
// (and every peerDependenciesMeta entry {optional}), undefined where the manifest has none; the peer pass copies
// them into the install state as they are. Kept as they are, so the exact path's install state is Yarn's
const serMeta = (meta: any): SMeta => Object.keys(meta).map(k => meta[k] === undefined ? [k] : [k, meta[k]]);
const deserMeta = (s: SMeta) => {
  const meta: any = {};
  for (const e of s)
    meta[e[0]] = e.length === 1 ? undefined : e[1];
  return meta;
};

export type PrePeerRecord = {
  context: string;
  workspaces: Array<string>;
  packages: Array<SPkg>;
  /** locator -> key of everything its preparation read */
  originals: Array<[string, string]>;
  /** descriptor -> locator */
  resolutions: Array<[string, string]>;
};

const ser = (pkg: Package): SPkg => ({
  l: structUtils.stringifyLocator(pkg),
  v: pkg.version,
  lang: pkg.languageName,
  lt: pkg.linkType,
  c: pkg.conditions ?? null,
  d: [...pkg.dependencies.values()].map(d => structUtils.stringifyDescriptor(d)),
  p: [...pkg.peerDependencies.values()].map(d => structUtils.stringifyDescriptor(d)),
  dm: [...pkg.dependenciesMeta].map(([k, m]) => [k, [...m].map(([r, meta]) => [r, serMeta(meta)] as [string | null, SMeta])] as [string, Array<[string | null, SMeta]>]),
  pm: [...pkg.peerDependenciesMeta].map(([k, meta]) => [k, serMeta(meta)] as [string, SMeta]),
  b: [...pkg.bin] as Array<[string, string]>,
});

const deser = (s: SPkg): Package => {
  const dependencies = new Map();
  for (const d of s.d) {
    const desc = structUtils.parseDescriptor(d, true);
    dependencies.set(desc.identHash, desc);
  }
  const peerDependencies = new Map();
  for (const d of s.p) {
    const desc = structUtils.parseDescriptor(d, true);
    peerDependencies.set(desc.identHash, desc);
  }
  return {
    ...structUtils.parseLocator(s.l, true),
    version: s.v,
    languageName: s.lang,
    linkType: s.lt as any,
    conditions: s.c,
    dependencies,
    peerDependencies,
    dependenciesMeta: new Map(s.dm.map(([k, m]) => [k, new Map(m.map(([r, meta]) => [r, deserMeta(meta)]))])),
    peerDependenciesMeta: new Map(s.pm.map(([k, meta]) => [k, deserMeta(meta)])),
    bin: new Map(s.b) as any,
  };
};

const sha = (s: string | Buffer) => crypto.createHash(`sha256`).update(s).digest(`hex`);

/** Plugin sources that can change what preparePackage or a resolver gives */
const PREPARING_HOOKS = /reduceDependency|registerPackageExtensions|resolvers|normalizePackage|bindDescriptor/;

async function contextKey(project: Project) {
  const parts: Array<string> = [];
  const ext = await project.configuration.getPackageExtensions();
  for (const [identHash, byIdent] of ext)
    for (const [range, list] of byIdent)
      parts.push(JSON.stringify([identHash, range, list.map((e: any) => [e.type, e.selector ?? null, e.descriptor ? structUtils.stringifyDescriptor(e.descriptor) : null, e.key ?? null, e.value ?? null])]));
  // the running bundle (its compat patches and normalisation)
  try {
    parts.push(sha(fs.readFileSync(process.argv[1])));
  } catch {
    parts.push(`no bundle ${process.argv[1]}`);
  }
  // the settings (all of them: a setting can change normalisation or binding) and the plugins that can change a
  // package or a resolver
  let rc = ``;
  try {
    rc = fs.readFileSync(npath.fromPortablePath(ppath.join(project.cwd, `.yarnrc.yml` as PortablePath)), `utf8`);
  } catch {}
  parts.push(sha(rc));
  const plugins: Array<any> = (parseSyml(rc) as any)?.plugins ?? [];
  for (const p of plugins) {
    const path = typeof p === `string` ? p : p?.path;
    if (typeof path !== `string`)
      continue;
    let text = ``;
    try {
      text = fs.readFileSync(npath.fromPortablePath(ppath.resolve(project.cwd, path as PortablePath)), `utf8`);
    } catch {
      text = `unreadable`;
    }
    if (PREPARING_HOOKS.test(text))
      parts.push(`${path}:${sha(text)}`);
  }
  return sha(JSON.stringify(parts));
}

const makeOriginalKey = (project: Project) => {
  const byName = new Map<string, Array<string>>();
  for (const r of project.topLevelWorkspace.manifest.resolutions) {
    const name = (r.pattern as any).descriptor.fullName;
    let l = byName.get(name);
    if (!l)
      byName.set(name, l = []);
    l.push(JSON.stringify([r.pattern, r.reference]));
  }
  const rawCache = new Map<string, any>();
  const readRaw = (p: string) => {
    let v = rawCache.get(p);
    if (v === undefined) {
      try {
        v = JSON.parse(fs.readFileSync(p, `utf8`));
      } catch {
        v = null;
      }
      rawCache.set(p, v);
    }
    return v;
  };
  const top = npath.fromPortablePath(project.topLevelWorkspace.cwd);
  return (pkg: Package) => {
    const rel: Array<string> = [];
    for (const d of pkg.dependencies.values())
      for (const e of byName.get(structUtils.stringifyIdent(d)) ?? [])
        rel.push(e);
    const parts: Array<any> = [ser(pkg), rel];
    if (project.tryWorkspaceByLocator(pkg)) {
      const rootDeps = [...pkg.dependencies.values()].filter(d => d.range.startsWith(`root:`));
      if (rootDeps.length > 0) {
        const product = pkg.reference.replace(/^workspace:/, ``).split(`/`)[0];
        const rootRaw = readRaw(`${top}/package.json`);
        const productRaw = readRaw(`${top}/${product}/package.json`);
        const pick = (raw: any, r: string) => raw === null ? null : [raw.name ?? null, raw.resolutions?.[r] ?? null, raw.dependencies?.[r] ?? null, raw.devDependencies?.[r] ?? null];
        parts.push(rootDeps.map(d => {
          const r = structUtils.stringifyIdent(d);
          return [r, pick(rootRaw, r), pick(productRaw, r)];
        }));
      }
    }
    return sha(JSON.stringify(parts));
  };
};

/** The bake: what Project.resolveEverything prepared, before the peer pass changes it */
export async function capturePrePeer(project: Project, allDescriptors: Map<any, Descriptor>, allResolutions: Map<any, LocatorHash>, allPackages: Map<any, Package>, originalPackages: Map<any, Package>): Promise<PrePeerRecord> {
  const key = makeOriginalKey(project);
  return {
    context: await contextKey(project),
    workspaces: project.workspaces.map(w => structUtils.stringifyLocator(w.anchoredLocator)),
    packages: [...allPackages.values()].map(ser),
    originals: [...originalPackages.values()].map(p => [structUtils.stringifyLocator(p), key(p)] as [string, string]),
    resolutions: [...allResolutions].map(([dh, lh]) => [structUtils.stringifyDescriptor(allDescriptors.get(dh)!), structUtils.stringifyLocator(allPackages.get(lh)!)] as [string, string]),
  };
}

export type PrePeerCounts = Record<string, number>;

/** B's pre-peer graph from tree A's record; null when the context differs (Yarn's loop runs instead) */
export async function patchPrePeer(project: Project, resolver: any, resolveOptions: any, base: PrePeerRecord, counts: PrePeerCounts) {
  if (base.context !== await contextKey(project)) {
    counts.prePeerContextChanged = 1;
    return null;
  }
  const basePkgs = new Map(base.packages.map(p => [p.l, p]));
  const baseOrig = new Map(base.originals);
  const baseRes = new Map(base.resolutions);
  const originalKey = makeOriginalKey(project);
  const wsByIdent = (list: Array<string>) => {
    const m = new Map<string, string>();
    for (const l of list) {
      const at = l.indexOf(`@`, 1);
      m.set(l.slice(0, at), `${m.get(l.slice(0, at)) ?? ``}|${l}`);
    }
    return m;
  };
  const wsA = wsByIdent(base.workspaces);
  const wsB = wsByIdent(project.workspaces.map(w => structUtils.stringifyLocator(w.anchoredLocator)));

  const allDescriptors = new Map<any, Descriptor>();
  const allResolutions = new Map<any, LocatorHash>();
  const allPackages = new Map<any, Package>();
  const originalPackages = new Map<any, Package>();
  const resolutionDependencies = new Set<LocatorHash>();
  const c = {prePeerReused: 0, prePeerPrepared: 0, prePeerViaLockfile: 0, prePeerViaBaseWorkspace: 0, prePeerViaResolver: 0};
  const seenD = new Map<any, Promise<Package>>();
  const seenL = new Map<any, Promise<Package>>();
  const topLocator = project.topLevelWorkspace.anchoredLocator;
  const queue: Array<Promise<unknown>> = [];

  const resolveLocator = (locator: Locator): Promise<Package> => {
    let p = seenL.get(locator.locatorHash);
    if (!p) {
      p = (async () => {
        const orig = await resolver.resolve(locator, resolveOptions);
        originalPackages.set(orig.locatorHash, orig);
        const key = structUtils.stringifyLocator(orig);
        const b = basePkgs.get(key);
        let pkg: Package;
        if (b && baseOrig.get(key) === originalKey(orig)) {
          pkg = deser(b);
          c.prePeerReused++;
        } else {
          pkg = await project.preparePackage(orig, {resolver, resolveOptions});
          c.prePeerPrepared++;
        }
        allPackages.set(pkg.locatorHash, pkg);
        // as Project.resolveEverything: dependencies are queued, not awaited (cycles)
        queue.push(Promise.all([...pkg.dependencies.values()].map(d => resolveDescriptor(d))));
        return pkg;
      })();
      seenL.set(locator.locatorHash, p);
    }
    return p;
  };

  const resolveDescriptor = (descriptor: Descriptor): Promise<Package> => {
    let p = seenD.get(descriptor.descriptorHash);
    if (!p) {
      allDescriptors.set(descriptor.descriptorHash, descriptor);
      p = (async () => {
        const alias = project.resolutionAliases.get(descriptor.descriptorHash);
        if (typeof alias !== `undefined`) {
          const pkg = await resolveDescriptor(project.storedDescriptors.get(alias)!);
          allResolutions.set(descriptor.descriptorHash, pkg.locatorHash);
          return pkg;
        }
        const resolvedDeps: Record<string, Package> = {};
        for (const [name, dep] of Object.entries<Descriptor>(resolver.getResolutionDependencies(descriptor, resolveOptions))) {
          const bound = resolver.bindDescriptor(dep, topLocator, resolveOptions);
          resolvedDeps[name] = await resolveDescriptor(bound);
          resolutionDependencies.add(resolvedDeps[name].locatorHash);
        }
        let locator: Locator;
        const stored = project.storedResolutions.get(descriptor.descriptorHash);
        const storedPkg = stored ? project.originalPackages.get(stored) : undefined;
        const descStr = structUtils.stringifyDescriptor(descriptor);
        if (storedPkg) {
          c.prePeerViaLockfile++;
          locator = storedPkg;
        } else if (descriptor.range.startsWith(`workspace:`) && baseRes.has(descStr) && wsA.get(structUtils.stringifyIdent(descriptor)) === wsB.get(structUtils.stringifyIdent(descriptor))) {
          c.prePeerViaBaseWorkspace++;
          locator = structUtils.parseLocator(baseRes.get(descStr)!, true);
        } else {
          c.prePeerViaResolver++;
          locator = (await resolver.getCandidates(descriptor, resolvedDeps, resolveOptions))[0];
        }
        allResolutions.set(descriptor.descriptorHash, locator.locatorHash);
        return await resolveLocator(locator);
      })();
      seenD.set(descriptor.descriptorHash, p);
    }
    return p;
  };

  queue.push(...project.workspaces.map(w => resolveDescriptor(w.anchoredDescriptor)));
  while (queue.length > 0) {
    const copy = [...queue];
    queue.length = 0;
    await Promise.all(copy);
  }
  Object.assign(counts, c);
  return {allDescriptors, allResolutions, allPackages, originalPackages, resolutionDependencies};
}

/** Two pre-peer graphs as Yarn would hand them to the peer pass (packages with their dependency order, resolutions) */
export function diffPrePeer(a: {allDescriptors: Map<any, Descriptor>, allResolutions: Map<any, any>, allPackages: Map<any, Package>}, b: typeof a) {
  let diffs = 0;
  const pk = (m: Map<any, Package>) => new Map([...m.values()].map(p => [structUtils.stringifyLocator(p), JSON.stringify(ser(p))]));
  const pa = pk(a.allPackages);
  const pb = pk(b.allPackages);
  for (const [k, v] of pa)
    if (pb.get(k) !== v)
      diffs++;
  for (const k of pb.keys())
    if (!pa.has(k))
      diffs++;
  const rk = (m: typeof a) => new Map([...m.allResolutions].map(([dh, lh]) => [structUtils.stringifyDescriptor(m.allDescriptors.get(dh)!), String(lh)]));
  const ra = rk(a);
  const rb = rk(b);
  for (const [k, v] of ra)
    if (rb.get(k) !== v)
      diffs++;
  for (const k of rb.keys())
    if (!ra.has(k))
      diffs++;
  return diffs;
}
