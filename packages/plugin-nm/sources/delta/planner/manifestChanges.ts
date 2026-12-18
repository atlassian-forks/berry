import {parseResolution}                                        from '@yarnpkg/parsers';
import querystring                                              from 'querystring';
import {focusRecursiveUtils}                                    from '@yarnpkg/plugin-workspace-tools';
import {git, catFiles}                                          from './git';
import {ruleHit}                                                from '../rules';
import {Guard, workspaceDeps, DEP_FIELDS, deferToReplay, stopOrDefer} from './common';
import {isRangeWritten, BOUND_PROTOCOL, FILE_PATH, bindRange}   from './ranges';
import {nameOfIdent, StateNameRecord}                           from '../state';
import {devirt}                                                 from './lockfile';
import {workspacePatterns, FocusUnsupported, workspaceChildren} from '../focus';
import type {readChanges}                                       from './changedFiles';
import type {readSourceDelta}                                   from './sourceDelta';
import type {openState}                                         from './stateFile';
import type {seedChanges}                                       from './seeds';
import type {Base, From}                                        from './context';

export type ReadManifestChangesInput =
  Base<`cwd` | `result`>
  & From<typeof readChanges, `a` | `b` | `focusA` | `stateHeader` | `topManifestsP`>
  & From<typeof readSourceDelta, `focusAddedClass` | `focusRaw` | `indexB` | `manifests`>
  & From<typeof openState, `state`>
  & From<typeof seedChanges,
    `focusSingletonsB` | `singletonsB` | `wsAdded` | `wsAtA` | `wsAtB` | `wsPathB` | `wsPathOf` | `wsRecordAt` |
    `wsRemoved`>;

// Manifest changes per workspace, root `resolutions`, Yarn's reduceDependency order and, for a focused tree,
// B's classes
export async function readManifestChanges(input: ReadManifestChangesInput) {
  const {
    a, b, cwd, focusA, focusAddedClass, focusRaw, focusSingletonsB, indexB, manifests, result, singletonsB, state,
    stateHeader, topManifestsP, wsAdded, wsAtA, wsAtB, wsPathB, wsPathOf, wsRecordAt, wsRemoved,
  } = input;
  // Manifest changes per workspace: name -> {from, to} descriptors (before root:)
  const topManifests = await topManifestsP;
  const rootBody = topManifests.get(``);
  if (!rootBody)
    throw new Error(`git cat-file blob ${b}:package.json failed: no root manifest`);
  const rootManifestB = JSON.parse(rootBody.toString(`utf8`));
  const productManifests = new Map<string, any>();
  const productManifest = (product: string) => {
    if (!productManifests.has(product)) {
      let m = null;
      try {
        // prefetched (top-level folders), else one of the changed manifests, else read now
        const changedB = manifests.get(`${product}/package.json`);
        const body = topManifests.has(product) ? topManifests.get(product) : undefined;
        if (body !== undefined)
          m = body === null ? null : JSON.parse(body.toString(`utf8`));
        else if (changedB !== undefined)
          m = changedB.b;
        else
          m = JSON.parse(git(cwd, [`cat-file`, `blob`, `${b}:${product}/package.json`]).toString(`utf8`));
      } catch {}
      productManifests.set(product, m);
    }
    return productManifests.get(product);
  };
  const toDescriptor = (wsPath: string, name: string, range: string) => {
    let r = range;
    if (r.startsWith(`root:`)) {
      ruleHit(`root-protocol-range`, name);
      const product = wsPath.split(`/`)[0];
      const pm = productManifest(product) ?? {};
      const pick = (m: any) => m?.resolutions?.[name] ?? m?.dependencies?.[name] ?? m?.devDependencies?.[name];
      r = pick(pm) ?? rootManifestB.resolutions?.[name] ?? rootManifestB.dependencies?.[name] ?? rootManifestB.devDependencies?.[name];
      if (!r) {
        stopOrDefer(`root: dependency ${name} of ${wsPath} does not resolve`, `root-no-resolution`);
        return `${name}@${range}`;
      }
    }
    if (r.startsWith(`workspace:`))
      return `${name}@${r}`;
    // a patch over an npm range, keyed as written (descriptorFor adds the `::locator=` binding of a path
    // relative to its parent)
    if (r.startsWith(`patch:`) && /^patch:[^#]*@npm(:|%3A)[^#]*#/.test(r))
      return `${name}@${r}`;
    if (r.startsWith(`patch:`)) {
      stopOrDefer(`${wsPath}: ${name}@${r} is a patch over a package that is not from npm (not modelled)`, `patch-over-non-npm`);
      return `${name}@${r}`;
    }
    // `link:`, `portal:`, `file:` and `exec:` ranges (and bare paths) are bound to their user in descriptorFor
    if (!isRangeWritten(r))
      r = `npm:${r}`;
    return `${name}@${r}`;
  };
  const rootLocatorB = `${rootManifestB.name}@workspace:.`;

  // Root `resolutions` (D1): Yarn's CorePlugin reduceDependency rewrites a dependency's range when a
  // pattern matches its name, optional range and optional parent; the lockfile only keys the result
  const npmRange = (r: string) => /^[a-z]+:/.test(r) ? r : `npm:${r}`;
  const resolutionsB = new Map<string, Array<{range: string | null, from: string | null, fromRange: string | null, reference: string}>>();
  for (const [key, reference] of Object.entries<string>(rootManifestB.resolutions ?? {})) {
    const pattern = parseResolution(key);
    const list = resolutionsB.get(pattern.descriptor.fullName) ?? [];
    list.push({range: pattern.descriptor.description ?? null, from: pattern.from?.fullName ?? null, fromRange: pattern.from?.description ?? null, reference});
    resolutionsB.set(pattern.descriptor.fullName, list);
  }
  const resolveB = (descriptor: string, parent: string): string => {
    const at = descriptor.indexOf(`@`, 1);
    const name = descriptor.slice(0, at);
    const range = descriptor.slice(at + 1);
    for (const c of resolutionsB.get(name) ?? []) {
      if (c.from !== null && c.from !== nameOfIdent(parent))
        continue;
      // CorePlugin: the parent's locator must equal `from@<description>` (normalised like a locator)
      if (c.fromRange !== null && parent.slice(parent.indexOf(`@`, 1) + 1).replace(/^virtual:[^#]*#/, ``) !== npmRange(c.fromRange))
        continue;
      if (c.range !== null && npmRange(c.range) !== range)
        continue;
      ruleHit(`root-resolution-rewrite`, name);
      // CorePlugin binds a resolution to the top-level workspace
      if (BOUND_PROTOCOL.test(c.reference) || FILE_PATH.test(c.reference))
        return `${name}@${bindRange(name, c.reference, rootLocatorB)}`;
      if (c.reference.startsWith(`.`)) {
        stopOrDefer(`resolution for ${name} is not a range Yarn takes (${c.reference})`, `resolution-not-range`);
        return `${name}@${c.reference}`;
      }
      if (/^(patch|workspace):/.test(c.reference))
        return `${name}@${c.reference}`;
      return `${name}@${npmRange(c.reference)}`;
    }
    // focus-recursive's in-memory singleton resolutions come after the manifest's own: `workspace:^` for every
    // singleton in a global install; in a focused one what the bake recorded (the product's own workspaces
    // `workspace:^`, others the product's range or nothing)
    // (CorePlugin matches a name-only pattern on any range, `workspace:` ones included: a dependency already on a
    // `workspace:` range keeps it where the singleton's resolution is `workspace:^` too, as in a global install)
    if (singletonsB.has(name) && (!range.startsWith(`workspace:`) || focusA)) {
      const reference = focusA ? (focusSingletonsB[name] ?? null) : `workspace:^`;
      if (reference === null)
        return descriptor;
      if (reference.startsWith(`workspace:`)) {
        if (range.startsWith(`workspace:`))
          return descriptor;
        ruleHit(`singleton-workspace-range`, name);
        return `${name}@workspace:^`;
      }
      if (range.startsWith(`workspace:`))
        ruleHit(`singleton-product-range-over-workspace`, name);
      ruleHit(`singleton-product-range`, name);
      if (/^(patch|workspace):/.test(reference) || BOUND_PROTOCOL.test(reference) || FILE_PATH.test(reference) || reference.startsWith(`.`)) {
        stopOrDefer(`focus: singleton ${name} resolves to ${reference} from the product (not modelled)`, `focus-singleton-not-npm`);
        return descriptor;
      }
      return `${name}@${npmRange(reference)}`;
    }
    return descriptor;
  };

  // Yarn's reduceDependency order for one dependency: the core resolutions (manifest's, then
  // focus-recursive's singletons) on the range as written; plugin-compat's built-in patch for
  // typescript, resolve and fsevents; then AFM's `root:` plugin on what is still `root:` (for
  // `resolve` it re-resolves from the range as written, dropping the patch)
  const COMPAT = new Set([`typescript`, `resolve`, `fsevents`]);
  const encodeUnsafe = (x: string) => x.replaceAll(`%`, `%25`).replaceAll(`:`, `%3A`).replaceAll(`#`, `%23`);
  // PatchResolver.bindDescriptor: a patch whose path is relative (not `~/`, absolute or builtin) is bound to the
  // package that depends on it (structUtils.bindDescriptor: `::locator=<parent>`, unless the range has params)
  const bindPatch = (descriptor: string, parent: string) => {
    const r = descriptor.slice(descriptor.indexOf(`@`, 1) + 1);
    if (!r.startsWith(`patch:`) || r.includes(`::`))
      return descriptor;
    const selector = /^patch:[^#]*#(.*)$/.exec(r)?.[1] ?? ``;
    const relative = selector.split(`&`).some(p => {
      const q = p.slice(p.lastIndexOf(`!`) + 1);
      return !/^builtin<[^>]+>$/.test(q) && !q.startsWith(`~/`) && !q.startsWith(`/`);
    });
    if (!relative)
      return descriptor;
    const locator = parent.replace(`$wsroot$@`, `@`);
    // a package's own dependencies come bound from its lockfile entry; only a workspace's are bound here
    if (!locator.includes(`@workspace:`)) {
      stopOrDefer(`${descriptor}: a patch relative to ${locator}, which is not a workspace`, `patch-relative-non-workspace`);
      return descriptor;
    }
    ruleHit(`patch-bound-to-workspace`, descriptor.slice(0, descriptor.indexOf(`@`, 1)));
    return `${descriptor}::${querystring.stringify({locator})}`;
  };
  const descriptorFor = (wsPath: string | null, name: string, range: string, parent: string): string => bindPatch(descriptorForUnbound(wsPath, name, range, parent), parent);
  const descriptorForUnbound = (wsPath: string | null, name: string, range: string, parent: string): string => {
    const raw = isRangeWritten(range) ? range : `npm:${range}`;
    const d1 = resolveB(`${name}@${raw}`, parent);
    // Project.resolveEverything binds what is left to the package that lists it (a resolution is bound already)
    const bind = (x: string) => bindRange(name, x, parent.replace(`$wsroot$@`, `@`));
    let r = d1.slice(name.length + 1);
    const rootOf = (x: string) => {
      if (wsPath === null) {
        stopOrDefer(`${parent}: root: dependency ${name} outside a workspace`, `root-outside-workspace`);
        return x;
      }
      return resolveB(toDescriptor(wsPath, name, x), parent).slice(name.length + 1);
    };
    if (COMPAT.has(name) && !r.startsWith(`patch:`) && !r.startsWith(`workspace:`)) {
      ruleHit(`compat-patch-builtin`, name);
      if (r.startsWith(`root:`)) {
        if (name === `resolve`)
          return `${name}@${rootOf(r)}`;
        stopOrDefer(`${wsPath}: root: ${name} without a root resolution (compat patch over root:)`, `root-compat-patch`);
      }
      return `${name}@patch:${encodeUnsafe(`${name}@${r}`)}#${encodeUnsafe(`optional!builtin<compat/${name}>`)}`;
    }
    if (r.startsWith(`root:`))
      return `${name}@${bind(rootOf(r))}`;
    return `${name}@${bind(r)}`;
  };

  const binChangedWorkspaces = new Map<string, string>(); // name -> path
  // the root's dependenciesMeta at A, when it changed
  let dependenciesMetaA: Record<string, any> | null = null;
  const scriptsB = new Map<string, {name: string, before: Array<string>, after: Array<string>}>(); // path -> install scripts at A and B
  // workspace folder -> bin names its own node_modules/.bin may gain or lose (Yarn links a workspace's own bins there)
  const wsSelfBins = new Map<string, Set<string>>();
  // focused: a workspace's class at B (set below). Yarn links a workspace's own bins into its node_modules/.bin
  // through its self-reference (createBinSymlinkMap: the bins of a node's children), which a cleared workspace
  // does not have (selfReferences: false)
  let focusClassAtB: ((p: string) => focusRecursiveUtils.FocusClass) | null = null;
  const ownBinsAtB = (p: string) => focusClassAtB === null || focusClassAtB(p) !== `cleared`;
  // focused: workspaces (path -> name) that stop being cleared at B and so get their self-reference back
  // (focus-recursive's selfReferences: false goes with the class); planned with the manifest edits below
  const selfRefGained = new Map<string, string>();
  // focused: workspaces (path -> name) that become cleared at B and so lose their self-reference
  const selfRefLost = new Map<string, string>();
  // focused: a workspace that starts linking to itself takes its name's root slot only if nothing else holds the
  // name; where tree A holds other packages of that name (an npm copy of a published workspace), Yarn's choice
  // between them is not modelled here
  const otherCopiesOfName = (name: string, self: string) => {
    const r = state.get<StateNameRecord>(name);
    return !!r && ((r.folders ?? []).some((fo: any) => devirt(fo.loc) !== self) || (r.uses ?? []).some((x: any) => !x.peer && x.i !== self));
  };
  const binNamesOf = (raw: any) => {
    const out = new Set<string>();
    if (typeof raw?.bin === `string` && typeof raw?.name === `string`)
      out.add(raw.name.replace(/^@[^/]+\//, ``));
    else if (raw?.bin && typeof raw.bin === `object`)
      for (const k of Object.keys(raw.bin))
        out.add(k);
    return out;
  };
  const wsChanges = new Map<string, Map<string, {from: string | null, to: string | null}>>();
  const reResolveNames = new Set<string>();
  const productResolutionChanges = new Map<string, Set<string>>();
  const productResolutionNames = (product: string) => {
    let s = productResolutionChanges.get(product);
    if (!s) {
      s = new Set();
      productResolutionChanges.set(product, s);
    }
    return s;
  };
  // focused: B's classes and singleton resolutions, as focus-recursive works them out on B's manifests (focus.ts).
  // A workspace that stays installed and changes class is planned as a change of its dependencies; a cleared one
  // that gets installed gains its dependencies, its self-reference and its own bins (below, and with the manifest
  // edits); an installed one that becomes cleared stops (installConfig changed). A singleton whose resolution
  // changes is resolved again, as a flip is: the rules are the global install's, on the focused view
  if (focusA) {
    const productPath = focusA.productPaths[focusA.products[0]];
    const productPathsAll = Object.values(focusA.productPaths);
    const fileOf = (p: string) => p === `` ? `package.json` : `${p}/package.json`;
    // the manifests of the root's closure at A, read in one batch: the closure at B is walked through them
    const closureBodies = new Map<string, any>();
    {
      const paths = [...focusA.closure].filter(p => !focusRaw.has(fileOf(p)));
      const bodies = await catFiles(cwd, paths.map(p => `${b}:${fileOf(p)}`)).catch(() => paths.map(() => null));
      paths.forEach((p, k) => {
        const body = bodies[k];
        if (body)
          closureBodies.set(p, JSON.parse(body.toString(`utf8`)));
      });
    }
    const rawAt = (p: string, side: `a` | `b`): any => {
      const r = focusRaw.get(fileOf(p));
      if (r !== undefined)
        return r[side];
      if (p === `` && side === `b`)
        return rootManifestB;
      if (side === `b` && closureBodies.has(p))
        return closureBodies.get(p);
      try {
        return JSON.parse(git(cwd, [`cat-file`, `blob`, `${side === `a` ? a : b}:${fileOf(p)}`]).toString(`utf8`));
      } catch {
        return null;
      }
    };
    // a side's children come from its `workspaces` patterns: A's as the bake recorded them, B's where a manifest
    // changed
    const patternsAt = (side: `a` | `b`) => (p: string): Array<string> => {
      const r = focusRaw.get(fileOf(p));
      return r !== undefined ? workspacePatterns(r[side]) : focusA.globs[p] ?? [];
    };
    const asGuard = <T>(fn: () => T): T => {
      try {
        return fn();
      } catch (e) {
        if (e instanceof FocusUnsupported)
          throw new Guard(e.message, e.subcase);
        throw e;
      }
    };
    // tree A's classes must follow the selection worked out from A's own patterns and closure, or B's cannot be
    // worked out with it
    const closureA = new Set(focusA.closure);
    const childrenA = workspaceChildren(Object.keys(focusA.classes), patternsAt(`a`));
    const classAtA = asGuard(() => focusRecursiveUtils.selectFocus(productPathsAll, closureA, focusRecursiveUtils.recursiveChildren(childrenA)));
    for (const [p, c] of Object.entries(focusA.classes))
      if (classAtA(p) !== c)
        stopOrDefer(`focus: tree A's class of ${p || `.`} (${c}) does not follow focus-recursive's selection (${classAtA(p)})`, `focus-class-at-a-mismatch`);
    // the root's closure at B (getRecursiveWorkspaceDependencies: `dependencies`, optional ones among them, on
    // `workspace:` ranges; the bake checks enableTransparentWorkspaces is off)
    const closureB = new Set<string>();
    const queue = [``];
    while (queue.length > 0) {
      const m = rawAt(queue.pop()!, `b`);
      for (const [n, r] of Object.entries<any>({...m?.dependencies, ...m?.optionalDependencies})) {
        if (typeof r !== `string` || !r.startsWith(`workspace:`))
          continue;
        let wp = wsPathB(n);
        if (wp === null) {
          const e = indexB.entryByKey(`${n}@${r}`);
          wp = e?.resolution.includes(`@workspace:`) ? wsPathOf(e.resolution) : null;
        }
        if (wp === null) {
          stopOrDefer(`focus: the root's closure reaches ${n}@${r}, a workspace not found at B`, `focus-closure-workspace-missing`);
          continue;
        }
        if (wp === `` || closureB.has(wp))
          continue;
        closureB.add(wp);
        queue.push(wp);
      }
    }
    const removedPaths = new Set(wsRemoved.map(w => w.path));
    // B's workspaces, by path, with their names: every workspace has a lockfile entry (`<name>@workspace:<path>`)
    const wsNamesB = indexB.workspaceNames();
    const wsPathsB = [...wsNamesB.keys()];
    const childrenB = workspaceChildren(wsPathsB, patternsAt(`b`));
    const classAtB = asGuard(() => focusRecursiveUtils.selectFocus(productPathsAll, closureB, focusRecursiveUtils.recursiveChildren(childrenB)));
    focusClassAtB = classAtB;
    for (const w of wsAdded) {
      const cls = classAtB(w.path);
      focusAddedClass.set(w.path, cls);
      const r = focusRaw.get(fileOf(w.path));
      if (r)
        manifests.set(fileOf(w.path), {a: r.a, b: focusRecursiveUtils.focusView(r.b, cls)});
    }
    // a workspace that stays and changes class (a closure change, or a product's patterns or children changed)
    for (const [p, ca] of Object.entries(focusA.classes)) {
      if (removedPaths.has(p) || !wsNamesB.has(p))
        continue;
      const cb = classAtB(p);
      if (cb === ca)
        continue;
      // the rules plan a dependency change only for a workspace tree A holds a folder of. A cleared one that tree A
      // holds nothing of (no folder, no link to it: no dependencies, no self-reference) and that gets installed at B
      // is, to tree A, a workspace added at B: planned as one (a container, its dependencies' uses, its own name)
      if (!wsAtA.has(p)) {
        const rb = rawAt(p, `b`);
        if (ca === `cleared` && cb !== `cleared` && typeof rb?.name === `string` && !wsAtB.has(p) && !wsAdded.some(w => w.path === p) && !wsRemoved.some(w => w.name === rb.name)) {
          if (otherCopiesOfName(rb.name, `${rb.name}@workspace:${p || `.`}`)) {
            stopOrDefer(`focus: ${p} becomes ${cb} at B, and tree A holds other packages named ${rb.name}`, `focus-class-name-taken`);
            continue;
          }
          wsAdded.push({path: p, name: rb.name});
          wsAtB.set(p, {name: rb.name});
          focusAddedClass.set(p, cb);
          manifests.set(fileOf(p), {a: null, b: focusRecursiveUtils.focusView(rb, cb)});
          ruleHit(`focus-ws-installed-unrecorded`, `${p} ${ca} -> ${cb}`);
          continue;
        }
        // a workspace tree A holds whose own manifest and lockfile entry stay (a product's patterns or the closure
        // changed): its class change is a manifest change like any other
        const rec = wsRecordAt(p);
        if (rec && wsNamesB.get(p) === rec.name && !wsAdded.some(w => w.path === p) && !wsRemoved.some(w => w.path === p)) {
          wsAtA.set(p, {name: rec.name});
          wsAtB.set(p, {name: rec.name});
          ruleHit(`focus-class-changed-manifest-kept`, `${p} ${ca} -> ${cb}`);
          manifests.set(fileOf(p), {a: focusRecursiveUtils.focusView(rawAt(p, `a`), ca), b: focusRecursiveUtils.focusView(rawAt(p, `b`), cb)});
          continue;
        }
        const why = `focus: ${p} becomes ${cb} at B, and tree A has no record of it`;
        if (!deferToReplay(why, {subcase: `focus-class-unrecorded`}))
          throw new Guard(why, `focus-class-unrecorded`);
        continue;
      }
      ruleHit(`focus-class-changed`, `${p} ${ca} -> ${cb}`);
      manifests.set(fileOf(p), {a: focusRecursiveUtils.focusView(rawAt(p, `a`), ca), b: focusRecursiveUtils.focusView(rawAt(p, `b`), cb)});
    }
    // singletons at B: A's, less those whose workspace B no longer has (a removed or renamed one, cleared ones
    // included), and as each changed workspace manifest at B says (an added or renamed one, a flip). Only
    // workspaces count: a fixture's manifest is not read by Yarn
    const pathOfNameB = new Map<string, string>();
    for (const [p, n] of wsNamesB)
      pathOfNameB.set(n, p);
    const singletonAtB = new Set([...state.get<Array<string>>(`\u0000singletons`) ?? [], ...Object.keys(focusA.singletons)].filter(n => pathOfNameB.has(n)));
    for (const [f, {b: mb}] of focusRaw) {
      const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
      const n = wsNamesB.get(p);
      if (n === undefined || !mb)
        continue;
      if (focusRecursiveUtils.isSingletonManifest(mb))
        singletonAtB.add(n);
      else
        singletonAtB.delete(n);
    }
    singletonsB.clear();
    for (const n of singletonAtB)
      singletonsB.add(n);
    // every singleton's resolution at B, worked out again on each run and compared with A's
    const productChildrenB = new Set(childrenB(productPath));
    const productB = rawAt(productPath, `b`);
    for (const n of Object.keys(focusSingletonsB))
      delete focusSingletonsB[n];
    // focusRecursiveUtils.singletonReference with the product's ranges merged once
    const rangesB: Record<string, any> = {...productB?.dependencies, ...productB?.devDependencies};
    for (const n of singletonAtB) {
      const key = pathOfNameB.get(n) ?? null;
      focusSingletonsB[n] = key !== null && productChildrenB.has(key) ? `workspace:^` : rangesB[n] ?? null;
    }
    for (const n of new Set([...Object.keys(focusA.singletons), ...singletonAtB])) {
      const before = focusA.singletons[n];
      const after = singletonAtB.has(n) ? focusSingletonsB[n] : undefined;
      // an added workspace is planned with its resolution as it is at B
      if (before === after || wsAdded.some(w => w.name === n))
        continue;
      reResolveNames.add(n);
      ruleHit(`focus-singleton-reresolve`, n);
    }
  }
  for (const [f, {a: ma, b: mb}] of manifests) {
    const wsPath = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
    // only workspaces matter to an install: a manifest without a workspace entry (fixtures,
    // examples) is not read by Yarn; added, removed, moved and renamed workspaces are below
    const atA = wsAtA.get(wsPath);
    const atB = wsAtB.get(wsPath);
    if (atA === undefined || atB === undefined || atA.name !== atB.name || ma === null || mb === null)
      continue;
    // a portal's folder has a workspace-like record, but Yarn reads its manifest as a package's (resolved again
    // every install, above), and leaves its old own bins
    if (wsRecordAt(wsPath)?.ident.includes(`$wsroot$@portal:`))
      continue;
    if (focusRecursiveUtils.isSingletonManifest(ma) !== focusRecursiveUtils.isSingletonManifest(mb)) {
      if (focusRecursiveUtils.isSingletonManifest(mb))
        singletonsB.add(atB.name);
      else
        singletonsB.delete(atB.name);
      reResolveNames.add(atB.name);
      ruleHit(`singleton-flip-reresolve`, atB.name);
    }
    if (wsPath === `` || !wsPath.includes(`/`)) {
      // root resolutions (every user) and product resolutions (read by `root:` in the product)
      const keys = new Set([...Object.keys(ma.resolutions ?? {}), ...Object.keys(mb.resolutions ?? {})]);
      for (const k of keys)
        if (ma.resolutions?.[k] !== mb.resolutions?.[k]) {
          (wsPath === `` ? reResolveNames : productResolutionNames(wsPath)).add(parseResolution(k).descriptor.fullName);
          ruleHit(wsPath === `` ? `root-resolutions-reresolve` : `product-resolutions-reresolve`, parseResolution(k).descriptor.fullName);
        }
    }
    for (const field of [`installConfig`, `os`, `cpu`, `libc`] as const) {
      if (JSON.stringify(ma[field]) === JSON.stringify(mb[field]))
        continue;
      // focused: a cleared workspace that becomes runtime or full at B loses focus-recursive's selfReferences:
      // false, its only installConfig change; Yarn then links it to itself (into the root, as for an added one)
      // and gives its own bins to its node_modules/.bin. The other way (a workspace becoming cleared) still stops
      if (field === `installConfig` && focusA && focusA.classes[wsPath] === `cleared` && focusClassAtB !== null && focusClassAtB(wsPath) !== `cleared` && typeof mb.name === `string`) {
        const rest = (m: any) => JSON.stringify(Object.entries(m.installConfig ?? {}).filter(([k]) => k !== `selfReferences`).sort());
        const selfOf = (m: any) => m.installConfig?.selfReferences ?? (stateHeader.layoutSettings?.nmSelfReferences !== false);
        if (rest(ma) === rest(mb) && !selfOf(ma)) {
          if (selfOf(mb)) {
            selfRefGained.set(wsPath, mb.name);
            const names = binNamesOf(mb);
            if (names.size > 0)
              wsSelfBins.set(wsPath, new Set([...(wsSelfBins.get(wsPath) ?? []), ...names]));
            ruleHit(`focus-ws-self-reference-gained`, wsPath);
          }
          continue;
        }
      }
      // focused: the other way, an installed workspace that becomes cleared gains selfReferences: false, its only
      // installConfig change; Yarn drops its link to itself and its own bins from its node_modules/.bin
      if (field === `installConfig` && focusA && focusA.classes[wsPath] !== undefined && focusA.classes[wsPath] !== `cleared` && focusClassAtB !== null && focusClassAtB(wsPath) === `cleared` && typeof ma.name === `string`) {
        const rest = (m: any) => JSON.stringify(Object.entries(m.installConfig ?? {}).filter(([k]) => k !== `selfReferences`).sort());
        const selfOf = (m: any) => m.installConfig?.selfReferences ?? (stateHeader.layoutSettings?.nmSelfReferences !== false);
        if (rest(ma) === rest(mb) && !selfOf(mb)) {
          if (selfOf(ma)) {
            selfRefLost.set(wsPath, ma.name);
            const names = binNamesOf(ma);
            if (names.size > 0)
              wsSelfBins.set(wsPath, new Set([...(wsSelfBins.get(wsPath) ?? []), ...names]));
            ruleHit(`focus-ws-self-reference-lost`, wsPath);
          }
          continue;
        }
      }
      const why = `${f}: ${field} changed`;
      if (!deferToReplay(why, {subcase: `manifest-field-changed`}))
        throw new Guard(why, `manifest-field-changed`);
    }
    // dependenciesMeta: the node-modules linker reads only `built` (and only the root's, Project.getDependencyMeta)
    // for builds; `unplugged` is a PnP setting; `optional` decides which platform packages Yarn disables
    if (JSON.stringify(ma.dependenciesMeta) !== JSON.stringify(mb.dependenciesMeta)) {
      const da = ma.dependenciesMeta ?? {};
      const db = mb.dependenciesMeta ?? {};
      for (const key of new Set([...Object.keys(da), ...Object.keys(db)])) {
        if (JSON.stringify(da[key]) === JSON.stringify(db[key]))
          continue;
        const strip = (m: any) => JSON.stringify(Object.entries(m ?? {}).filter(([k]) => k !== `built` && k !== `unplugged`).sort());
        if (strip(da[key]) !== strip(db[key]))
          stopOrDefer(`${f}: dependenciesMeta ${key} changed beyond built and unplugged`, `dependencies-meta-changed`);
      }
      if (wsPath === ``) {
        dependenciesMetaA = da;
        ruleHit(`dependencies-meta-built-changed`, `<root>`);
      }
    }
    // a workspace's bins: the links to it are written again, which plans their .bin folders again
    if (JSON.stringify(ma.bin) !== JSON.stringify(mb.bin) && typeof mb.name === `string`) {
      binChangedWorkspaces.set(mb.name, wsPath);
      if (ownBinsAtB(wsPath))
        wsSelfBins.set(wsPath, new Set([...binNamesOf(ma), ...binNamesOf(mb)]));
      ruleHit(`ws-bin-changed`, mb.name);
    }
    // install scripts: Yarn's build hash covers the dependency tree, not the scripts, so an edited script runs
    // only when the tree changes (below, B's scripts); a workspace that had none was never built, so Yarn
    // builds it now
    {
      const lifecycle = (m: any) => [`preinstall`, `install`, `postinstall`].filter(k => typeof m.scripts?.[k] === `string`);
      const sa = lifecycle(ma);
      const sb = lifecycle(mb);
      if (sa.join() !== sb.join() || sa.some(k => ma.scripts[k] !== mb.scripts[k])) {
        scriptsB.set(wsPath, {name: atB.name, before: sa, after: sb});
        ruleHit(`ws-scripts-edited`, atB.name);
      }
    }
    const da = workspaceDeps(ma);
    const db = workspaceDeps(mb);
    const changes = new Map<string, {from: string | null, to: string | null}>();
    for (const n of new Set([...da.keys(), ...db.keys()])) {
      if (da.get(n) !== db.get(n)) {
        changes.set(n, {from: da.get(n) ?? null, to: db.get(n) ?? null});
        for (const field of DEP_FIELDS) {
          const fa = ma[field]?.[n] ?? null;
          const fb = mb[field]?.[n] ?? null;
          if (fa !== fb)
            result.source.manifests.push({workspace: wsPath, name: n, field, from: fa, to: fb});
        }
      }
    }
    if (changes.size > 0)
      wsChanges.set(wsPath, changes);
  }
  return {
    rootManifestB, productManifest, descriptorFor, binChangedWorkspaces, dependenciesMetaA, scriptsB, wsSelfBins,
    ownBinsAtB, selfRefGained, selfRefLost, otherCopiesOfName, binNamesOf, wsChanges, reResolveNames, productResolutionChanges,
    focusClassOfB: (p: string) => focusClassAtB?.(p) ?? null,
  };
}
