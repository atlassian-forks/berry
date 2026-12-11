// The rules of `workspaces focus-recursive` (AFM's focused installs), as pure functions of workspace paths and raw
// manifests. The command applies them to a real Project; plugin-nm's delta install applies them to the manifests of
// two git commits, where no Project exists. Keeping one copy is the point: a rule changed here changes both.

/**
 * How focus-recursive presents a workspace to Yarn: `full` as written; `runtime` without devDependencies other than
 * `@types/*`; `cleared` with no dependencies, dependenciesMeta or scripts and no self reference
 */
export type FocusClass = `full` | `runtime` | `cleared`;

/**
 * Workspace#getRecursiveWorkspaceChildren on paths: every workspace reached through `childrenOf` (a workspace's
 * direct children, Workspace#workspacesCwds), the workspace itself left out
 */
export function recursiveChildren(childrenOf: (p: string) => Iterable<string>): (p: string) => Array<string> {
  return (p: string) => {
    const seen = new Set<string>([p]);
    for (const w of seen)
      for (const c of childrenOf(w))
        seen.add(c);
    seen.delete(p);
    return [...seen];
  };
}

/**
 * The selection of a focused install: `full` are the root, the products and the products' recursive children whose
 * path starts with the product's (a string prefix, so `jira` also takes `jira-foo`); `runtime` are the root's
 * closure (its recursive `workspace:` dependencies) and the products' other children; the rest is `cleared`. A
 * workspace both full and runtime is full. Paths are whatever the caller keys workspaces by, `root` included
 */
export function selectFocus(productPaths: Array<string>, closure: Iterable<string>, descendantsOf: (p: string) => Iterable<string>, root: string = ``): (p: string) => FocusClass {
  const full = new Set<string>([root]);
  const runtime = new Set<string>(closure);
  for (const pp of productPaths) {
    full.add(pp);
    for (const c of descendantsOf(pp)) {
      (c.startsWith(pp) ? full : runtime).add(c);
    }
  }
  return (p: string): FocusClass => full.has(p) ? `full` : runtime.has(p) ? `runtime` : `cleared`;
}

/**
 * A raw manifest as Yarn reads it once focus-recursive has edited it for its class (peerDependencies, which the
 * command clears everywhere, are left: the global install clears them too, and delta's rules read them alike)
 */
export function focusView(m: any, cls: FocusClass) {
  if (m === null || m === undefined || cls === `full`)
    return m;
  if (cls === `runtime`)
    return {...m, devDependencies: Object.fromEntries(Object.entries<any>(m.devDependencies ?? {}).filter(([n]) => n.startsWith(`@types/`)))};
  return {...m, dependencies: {}, optionalDependencies: {}, devDependencies: {}, dependenciesMeta: {}, scripts: {}, installConfig: {...m.installConfig, selfReferences: false}};
}

/**
 * A singleton gets a resolution in focused installs: a package that says so (`atlassian.singleton: true`) or a
 * published one (not private, with a `publishConfig.registry`, which Manifest only reads when it is a string)
 */
export function isSingletonManifest(raw: any): boolean {
  const registry = raw?.publishConfig?.registry;
  return raw?.atlassian?.singleton === true || (raw?.private !== true && typeof registry === `string` && registry !== ``);
}

/**
 * The resolution a singleton gets when one product is installed: `workspace:^` when it is one of the product's own
 * workspaces (`productChildren`, the product's direct children, keyed like `key`), else the product's range
 * (dependencies and devDependencies merged, devDependencies winning), else none (null)
 */
export function singletonReference(name: string, key: string | null, productChildren: Set<string>, productManifest: any): string | null {
  return singletonReferences(productChildren, productManifest)(name, key);
}

/** singletonReference for many singletons of one product: the product's ranges are merged once */
export function singletonReferences(productChildren: Set<string>, productManifest: any): (name: string, key: string | null) => string | null {
  const ranges: Record<string, any> = {...productManifest?.dependencies, ...productManifest?.devDependencies};
  return (name, key) => {
    if (key !== null && productChildren.has(key))
      return `workspace:^`;
    return ranges[name] ?? null;
  };
}
