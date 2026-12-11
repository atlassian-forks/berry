// Descriptor ranges: which are written relative to a package, and the folders they name

import path from 'path';

// A bare path range is a `file:` one (FileResolver, TarballFileResolver)
export const FILE_PATH = /^\.{0,2}\//;
// ranges Yarn's resolvers bind to the package that lists them (`::locator=<parent>`): LinkResolver,
// PortalResolver, FileResolver, TarballFileResolver, ExecResolver
export const BOUND_PROTOCOL = /^(link|portal|file|exec):/;
export const isRangeWritten = (range: string) => /^[a-z]+:/.test(range) || FILE_PATH.test(range);

/** The range as Yarn keys it in the lockfile when `parent` (a locator) lists it */
export function bindRange(name: string, range: string, parent: string) {
  let r = range;
  if (FILE_PATH.test(r))
    r = `file:${r}`;
  if (!BOUND_PROTOCOL.test(r) || r.includes(`::locator=`))
    return r;
  const {structUtils} = require(`@yarnpkg/core`);
  return structUtils.bindDescriptor(structUtils.makeDescriptor(structUtils.parseIdent(name), r), {locator: parent}).range as string;
}

/** The folder (relative to the project) a `link:`, `portal:` or `file:` resolution points at, or null when
 * its parent is not a workspace or the folder is outside the project */
export function localPathOf(resolution: string, cwd: string): string | null {
  const {structUtils} = require(`@yarnpkg/core`);
  const locator = structUtils.parseLocator(resolution);
  const protocol = /^[a-z]+:/.exec(locator.reference)?.[0];
  if (!protocol)
    return null;
  const {parentLocator, path: p} = structUtils.parseFileStyleRange(locator.reference, {protocol});
  let base: string;
  if (path.isAbsolute(p)) {
    base = `/`;
  } else {
    if (!parentLocator.reference.startsWith(`workspace:`))
      return null;
    base = path.join(cwd, parentLocator.reference.slice(`workspace:`.length));
  }
  const rel = path.relative(cwd, path.resolve(base, p));
  return rel.startsWith(`..`) || path.isAbsolute(rel) ? null : rel;
}

/** The folder (absolute) a `link:`, `portal:` or `file:` resolution points at, or null when its parent is not a
 * workspace (inside the project or not) */
export function absPathOf(resolution: string, cwd: string): string | null {
  const {structUtils} = require(`@yarnpkg/core`);
  const locator = structUtils.parseLocator(resolution);
  const protocol = /^[a-z]+:/.exec(locator.reference)?.[0];
  if (!protocol)
    return null;
  const {parentLocator, path: p} = structUtils.parseFileStyleRange(locator.reference, {protocol});
  if (path.isAbsolute(p))
    return path.resolve(p);
  if (!parentLocator.reference.startsWith(`workspace:`))
    return null;
  return path.resolve(cwd, parentLocator.reference.slice(`workspace:`.length), p);
}

/** Peer names Yarn gives a package: declared peers plus peerDependenciesMeta-only ones */
// Yarn's normalizePackage (Configuration.ts): peer meta keys are peers, and every peer x that is not itself @types gets
// an optional @types/x peer unless the package already names it as a dependency, peer or peer meta. The lockfile
// stores packages before this, so the hoister's peer names are these
export const typesNameOf = (n: string) => n.startsWith(`@`) ? n.slice(1).replace(`/`, `__`) : n;
