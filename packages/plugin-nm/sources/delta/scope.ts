/**
 * `install --delta` scoped to a slice of the tree (prototype): NM_DELTA_SCOPE=<folder>[,<folder>...] (for example
 * `platform`). The plan is still the whole repo's (tree A is the global bake, so B's tree is a global install's);
 * only the slice is written: the root's node_modules (everything below it) and the node_modules of the slice's
 * workspaces. The slice is every workspace under a scope folder, `@product/pipeline-definitions`, the root's
 * `workspace` dependencies (as `workspaces focus-recursive` adds them), and every workspace those reach through their
 * dependencies (all fields for the scope folders' workspaces, devDependencies left out for the ones reached, as
 * focus-recursive installs them). A dependency on a workspace's name counts whatever its range: a global install
 * resolves singleton workspaces to `workspace:^`.
 *
 * Folders, `.bin` links, builds and workspace scripts outside the slice are left alone, and no copy is made from a
 * folder outside it (the caller may not have restored those). The exact path does not run (a focused caller's own
 * fallback, `afm install <product>`, costs about the same).
 *
 * Meant for `afm install <product> --delta` from a global bake: the slice gets a global install's tree, so its
 * dependencies resolve as a global install resolves them. Where a focused install would resolve one differently (a
 * singleton workspace outside the scope that the product manifest declares, outsideSingletons), the run stops (exit 3)
 * and the caller's focused install runs. After a scoped apply the state file is dropped (it still describes A outside
 * the slice), so a later `install --delta` on this tree stops too.
 */
import fs   from 'fs';
import path from 'path';

export type Scope = {
  /** the scope folders, without a trailing slash */
  folders: Array<string>;
  /** workspace paths whose node_modules are in the slice ('' is the root) */
  owners: Set<string>;
};

/** the workspace a node_modules folder belongs to: what comes before its first `node_modules/` ('' for the root) */
export function ownerOf(folder: string): string {
  if (folder.startsWith(`node_modules/`))
    return ``;
  const at = folder.indexOf(`/node_modules/`);
  return at < 0 ? folder : folder.slice(0, at);
}

export function scopeFolders(): Array<string> | null {
  const raw = process.env.NM_DELTA_SCOPE;
  if (!raw)
    return null;
  const folders = raw.split(`,`).map(s => s.trim().replace(/\/+$/, ``)).filter(s => s !== ``);
  for (const f of folders)
    if (path.posix.isAbsolute(f) || f === `..` || f.startsWith(`../`) || f === `.`)
      throw new Error(`NM_DELTA_SCOPE: ${f} is not a folder inside the project`);
  return folders.length > 0 ? folders : null;
}

const RUNTIME_FIELDS = [`dependencies`, `optionalDependencies`, `peerDependencies`] as const;
const ALL_FIELDS = [...RUNTIME_FIELDS, `devDependencies`] as const;

export function inScopeFolder(p: string, folders: Array<string>) {
  return folders.some(f => p === f || p.startsWith(`${f}/`));
}

/**
 * The slice at B. `isWorkspace(path)`: a workspace at B; `workspacePathOf(name)`: the workspace of that name at B, or
 * null. Manifests are read from B's tree (one `git cat-file --batch` per round of the walk).
 */
export function computeScope({rev, folders, isWorkspace, workspacePathOf, git}: {
  /** B */
  rev: string;
  folders: Array<string>;
  isWorkspace: (p: string) => boolean;
  workspacePathOf: (name: string) => string | null;
  git: (args: Array<string>, input?: string) => Buffer;
}): Scope {
  const owners = new Set<string>([``]);
  const queue: Array<{p: string, dev: boolean}> = [];
  const add = (p: string, dev: boolean) => {
    if (owners.has(p))
      return;
    owners.add(p);
    queue.push({p, dev});
  };

  // the scope folders' workspaces: B's tracked package.json files that are workspaces
  const listed = git([`ls-tree`, `-r`, `-z`, `--name-only`, rev, `--`, ...folders]).toString(`utf8`).split(`\0`);
  for (const f of listed) {
    if (f !== `package.json` && !f.endsWith(`/package.json`))
      continue;
    const p = f === `package.json` ? `` : f.slice(0, -`/package.json`.length);
    if (p !== `` && isWorkspace(p))
      add(p, true);
  }

  // what focus-recursive adds on its own: pipeline-definitions, and the root's `workspace` dependencies
  const pd = workspacePathOf(`@product/pipeline-definitions`);
  if (pd !== null)
    add(pd, true);
  const readManifests = (paths: Array<string>) => {
    const out = new Map<string, any>();
    if (paths.length === 0)
      return out;
    const buf = git([`cat-file`, `--batch`], paths.map(p => `${rev}:${p === `` ? `` : `${p}/`}package.json`).join(`\n`) + `\n`);
    let at = 0;
    for (const p of paths) {
      const nl = buf.indexOf(10, at);
      const header = buf.toString(`utf8`, at, nl);
      at = nl + 1;
      const m = /^[0-9a-f]+ blob (\d+)$/.exec(header);
      if (!m) {
        out.set(p, null);
        continue;
      }
      const len = Number(m[1]);
      try {
        out.set(p, JSON.parse(buf.toString(`utf8`, at, at + len)));
      } catch {
        out.set(p, null);
      }
      at += len + 1;
    }
    return out;
  };
  const root = readManifests([``]).get(``);
  for (const [name] of Object.entries<string>(root?.dependencies ?? {})) {
    const wp = workspacePathOf(name);
    if (wp !== null && wp !== ``)
      add(wp, false);
  }

  // what those reach through their dependencies
  while (queue.length > 0) {
    const round = queue.splice(0, queue.length);
    const manifests = readManifests(round.map(q => q.p));
    for (const {p, dev} of round) {
      const m = manifests.get(p);
      if (!m)
        continue;
      for (const field of dev ? ALL_FIELDS : RUNTIME_FIELDS) {
        for (const name of Object.keys(m[field] ?? {})) {
          const wp = workspacePathOf(name);
          if (wp !== null && wp !== ``)
            add(wp, inScopeFolder(wp, folders));
        }
      }
    }
  }
  return {folders, owners};
}

/**
 * The singleton workspaces outside the scope folders that a scope folder's own manifest declares. A global bake resolves
 * every singleton to `workspace:^`; a focused `workspaces focus-recursive <product>` resolves one outside the product
 * to the product manifest's range instead (getDependencyVersionFromProductWorkspace), which can be another package. A
 * scoped run writes the global resolution, so it stops on these (the caller's focused install runs instead).
 */
export function outsideSingletons({rev, folders, singletons, workspacePathOf, git}: {
  rev: string;
  folders: Array<string>;
  singletons: Set<string>;
  workspacePathOf: (name: string) => string | null;
  git: (args: Array<string>, input?: string) => Buffer;
}): Array<string> {
  const out: Array<string> = [];
  for (const f of folders) {
    let m: any;
    try {
      m = JSON.parse(git([`cat-file`, `blob`, `${rev}:${f}/package.json`]).toString(`utf8`));
    } catch {
      continue;
    }
    for (const field of [`dependencies`, `devDependencies`] as const) {
      for (const name of Object.keys(m[field] ?? {})) {
        const wp = singletons.has(name) ? workspacePathOf(name) : null;
        if (wp !== null && !inScopeFolder(wp, folders))
          out.push(`${name} (${wp}, ${f}/package.json ${field} ${m[field][name]})`);
      }
    }
  }
  return out;
}

/** the slice's workspaces the caller says it restored (NM_DELTA_SCOPE_RESTORED=<file>, one path per line, `.` the
 * root): a slice workspace it did not restore stops the fast path (its unchanged folders would be missing) */
export function unrestored(scope: Scope): Array<string> | null {
  const file = process.env.NM_DELTA_SCOPE_RESTORED;
  if (!file)
    return null;
  const restored = new Set(fs.readFileSync(file, `utf8`).split(`\n`).map(l => l.trim()).filter(l => l !== ``).map(l => l === `.` ? `` : l));
  return [...scope.owners].filter(p => !restored.has(p));
}

export function writeScope(scope: Scope) {
  const out = process.env.NM_DELTA_SCOPE_OUT;
  if (out)
    fs.writeFileSync(out, `${[...scope.owners].sort().map(p => p === `` ? `.` : p).join(`\n`)}\n`);
}
