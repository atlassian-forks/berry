// `install --delta`: what a change to Yarn's own inputs between A and B means for the tree (W11).
//
// The bake records `deltaVersion` (a .yarnrc.yml setting) in the state file's header. A change to Yarn, its
// plugins or its settings that changes what an install writes to node_modules bumps it, so `--delta` runs a
// normal install whenever B's .yarnrc.yml holds another value than the bake recorded (DELTA_VERSION; never the
// exact path). The project checks the bump in CI: with deltaVersion unchanged, `--delta` from a tree the old Yarn
// baked must write what a normal install writes. Nothing else about Yarn's own inputs is compared here, except
// .yarnrc.yml packageExtensions, which the lockfile does not record: planner/extensions.ts follows them entry by entry.

/**
 * The reason prefix for a .yarnrc.yml change the delta cannot follow (it does not parse, or packageExtensions it
 * cannot apply): a normal install runs, never the exact path (planner/common.ts exactPathFor)
 */
export const CORE_CHANGE = `core Yarn change: `;

/**
 * The reason prefix for a deltaVersion that differs between the bake and B's .yarnrc.yml: a normal install runs,
 * never the exact path (planner/common.ts exactPathFor)
 */
export const DELTA_VERSION = `deltaVersion changed: `;

/** A deltaVersion value as the header and the check hold it: a string, or null when it is not set */
export function deltaVersionOf(value: unknown): string | null {
  return value === null || value === undefined || value === `` ? null : String(value);
}

/** Deep comparison with key order ignored */
export const stable = (v: any): string => {
  if (Array.isArray(v))
    return `[${v.map(stable).join(`,`)}]`;
  if (v && typeof v === `object`)
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(`,`)}}`;
  return JSON.stringify(v ?? null);
};

/**
 * A .yarnrc.yml's packageExtensions in the shape the bake records them (`\0extensions`, state.ts), as
 * Configuration.getPackageExtensions builds them: per selector, its dependencies, peer dependencies and peer
 * meta, through Manifest.load; a selector with none is left out
 */
export function userPackageExtensions(values: any): Array<[string, string, Array<Array<string | boolean | number | null>>]> {
  const {Manifest, structUtils, semverUtils} = require(`@yarnpkg/core`);
  const out: Array<[string, string, Array<Array<string | boolean | number | null>>]> = [];
  for (const [key, data] of Object.entries<any>(values?.packageExtensions ?? {})) {
    const descriptor = structUtils.parseDescriptor(key, true);
    if (!semverUtils.validRange(descriptor.range))
      throw new Error(`packageExtensions: ${key} is not a semver range`);
    const m = new Manifest();
    m.load(data, {yamlCompatibilityMode: true});
    const ops: Array<Array<string | boolean | number | null>> = [];
    for (const d of m.dependencies.values())
      ops.push([`d`, structUtils.stringifyDescriptor(d)]);
    for (const d of m.peerDependencies.values())
      ops.push([`p`, structUtils.stringifyDescriptor(d)]);
    for (const [selector, meta] of m.peerDependenciesMeta)
      for (const [k, v] of Object.entries<any>(meta))
        ops.push([`m`, selector, k, v]);
    if (ops.length > 0)
      out.push([structUtils.stringifyIdent(descriptor), descriptor.range, ops]);
  }
  return out;
}
