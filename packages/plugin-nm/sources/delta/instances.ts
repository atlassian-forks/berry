// Yarn's virtual instances from the use records, for `install --delta` (pure: the bake and the CI path).
//
// Yarn deduplicates the virtual instances of a package by what they resolve, so the instance a use reaches is its
// ident with the instance of each peer, and a peer's instance is the provider's own use of it (the user's own
// dependency, or that of the first folder up that does not pass the peer on), recursively: the instance in the folder
// the peer resolves at. Two uses whose peers resolve to the same idents can still reach two instances when a peer has
// peers of its own.

export type InstanceUse = {c: string, u: string, i: string, peer?: 1, pn?: Array<string>, pr?: Record<string, string | null>};

export type InstanceData = {
  /** the folders from a use's container up to the root */
  chainOf: (c: string) => Array<string>;
  /** whether the package (name, ident) has peer dependencies */
  hasPeers: (name: string, ident: string) => boolean;
  /** the nearest container from a folder up whose node_modules holds the name, with the ident there */
  resolve: (folder: string, name: string) => [string, string] | null;
  /** the regular uses of a name by the package in a container (the use's own folder) */
  usesIn: (name: string, container: string) => ReadonlyArray<InstanceUse>;
  /** the regular uses of a name that resolve at the container's node_modules */
  usesAt: (name: string, container: string) => ReadonlyArray<InstanceUse>;
};

const MAX_DEPTH = 8;

/** the instance signature of a use's target (`` without peers), null when a provider's use is not found or differs */
export function instanceSig(d: InstanceData, x: InstanceUse, memo: Map<InstanceUse, string | null>, depth = 0): string | null {
  if (!x.pr)
    return ``;
  const m = memo.get(x);
  if (m !== undefined)
    return m;
  if (depth >= MAX_DEPTH)
    return null;
  // in progress (a cycle through peers): not known
  memo.set(x, null);
  let chain: Array<string> | null = null;
  const parts: Array<string> = [];
  let out: string | null = null;
  done: {
    for (const pname of Object.keys(x.pr).sort()) {
      const v = x.pr[pname] ?? `n|-1|-`;
      const [kind, js, h0 = `-`] = v.split(`|`);
      const j = Number(js);
      // `n|-1`: the user does not list the peer, nothing gives it
      if (!Number.isInteger(j) || j < 0) {
        parts.push(`${pname}=-`);
        continue;
      }
      chain ??= d.chainOf(x.c);
      if (chain[j] === undefined)
        break done;
      // the folder the peer resolves at: chain[j] for `n|j` (the user lists it) and a `t|j` whose chain[j] holds it,
      // else up from chain[j] (the first folder that does not pass it on lists it and resolves it above)
      let at: [string, string] | null = h0 === `-` ? null : [chain[j], h0];
      if (at === null && kind === `t`)
        at = d.resolve(chain[j], pname);
      if (at === null) {
        parts.push(`${pname}=-`);
        continue;
      }
      const h = at[1];
      if (!d.hasPeers(pname, h)) {
        parts.push(`${pname}=${h}`);
        continue;
      }
      // the instance: the provider's own use of the peer (the user's for `n`, chain[j]'s for `t`), else what every
      // use resolving in that folder reaches (a provider whose folder is not its input-tree parent's)
      const pc = kind === `n` ? x.c : chain[j];
      let ys = d.usesIn(pname, pc).filter(y => y.i === h);
      if (kind === `n` && ys.some(y => y.u === x.u))
        ys = ys.filter(y => y.u === x.u);
      if (ys.length === 0)
        ys = d.usesAt(pname, at[0]);
      let sub: string | null = null;
      for (const y of ys) {
        const s = instanceSig(d, y, memo, depth + 1);
        if (s === null || (sub !== null && s !== sub))
          break done;
        sub = s;
      }
      if (sub === null)
        break done;
      parts.push(`${pname}=${h}{${sub}}`);
    }
    out = parts.join(`,`);
  }
  memo.set(x, out);
  return out;
}

/**
 * The hoist priority of each virtual use outside a workspace folder: 1 when its instance is a workspace use's
 * (buildPackageTree gives the shared node the workspace's priority), else 0; null when an instance is not known
 */
export function virtualPriorities(d: InstanceData, uses: ReadonlyArray<InstanceUse>, isWs: (c: string) => boolean, memo: Map<InstanceUse, string | null>): Map<InstanceUse, 0 | 1 | null> {
  const wsSigs = new Map<string, Set<string> | null>();
  for (const x of uses) {
    if (x.peer || !x.pn?.length || !isWs(x.c))
      continue;
    const s = instanceSig(d, x, memo);
    const cur = wsSigs.get(x.i);
    if (s === null)
      wsSigs.set(x.i, null);
    else if (cur !== null)
      (cur ?? wsSigs.set(x.i, new Set()).get(x.i)!).add(s);
  }
  const out = new Map<InstanceUse, 0 | 1 | null>();
  for (const x of uses) {
    if (x.peer || !x.pn?.length || isWs(x.c))
      continue;
    const ws = wsSigs.get(x.i);
    if (ws === undefined) {
      out.set(x, 0);
      continue;
    }
    const s = instanceSig(d, x, memo);
    out.set(x, s === null || ws === null ? null : ws.has(s) ? 1 : 0);
  }
  return out;
}
