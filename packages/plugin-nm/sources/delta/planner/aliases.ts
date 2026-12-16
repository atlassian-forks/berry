import {nameOfIdent}                from '../state';
import {aliasOfContainer, folderOf} from '../placer';
import {Use, Guard}                 from './common';
import {ruleHit}                    from '../rules';
import type {openState}             from './stateFile';
import type {checkEntries}          from './entryChecks';
import type {workingUses}           from './uses';
import type {changePackages}        from './changedPackages';
import type {From}                  from './context';

export type AliasSelfCopiesInput =
  From<typeof openState, `state`>
  & From<typeof checkEntries, `isWorkspaceEntry`>
  & From<typeof workingUses,
    `chainOf` | `containersB` | `getUses` | `hostOf` | `hostsAOf` | `newFolders` | `rec` | `usesB`>
  & From<typeof changePackages, `keyedEntries`>;

// npm aliases: the names a package is installed under, and the self-reference copies inside alias folders
export function aliasSelfCopies(input: AliasSelfCopiesInput) {
  const {
    chainOf, containersB, getUses, hostOf, hostsAOf, isWorkspaceEntry, keyedEntries, newFolders, rec, state, usesB,
  } = input;
  // real name -> alias names the lockfile installs it under
  const aliasNamesB = new Map<string, Set<string>>();
  for (const e of keyedEntries) {
    if (isWorkspaceEntry(e))
      continue;
    const n = nameOfIdent(e.resolution);
    for (const k of e.keys) {
      const a = k.slice(0, k.indexOf(`@`, 1));
      if (a === n)
        continue;
      let s = aliasNamesB.get(n);
      if (!s) {
        s = new Set();
        aliasNamesB.set(n, s);
      }
      s.add(a);
    }
  }
  const aliasNamesOf = (n: string) => {
    const out = new Set(aliasNamesB.get(n) ?? []);
    for (const x of usesB.get(n) ?? rec(n)?.uses ?? []) {
      if (!x.self)
        continue;
      const a = aliasOfContainer(x.c);
      if (a !== null && a !== n)
        out.add(a);
    }
    return out;
  };
  // alias name -> host -> ident -> peer contexts of the uses whose package landed there (last placement)
  const landedCtx = new Map<string, Map<string, Map<string, Set<string>>>>();
  // alias name \0 host -> the instances last seen in the folder of the package's own name beside the alias folder
  const besideSeen = new Map<string, string>();
  // self copy folder -> its alias folder (the same hoister locator, whatever the virtual instance)
  const selfCopies = new Map<string, string>();
  const peerCtx = (pr: Record<string, string> | undefined) => JSON.stringify(Object.entries(pr ?? {}).map(([p, v]) => [p, v.split(`|`)[2] ?? v]).sort());
  // the self copy is one of the merged instances, the one that reached the alias folder first; Yarn's walk meets
  // the instance whose user provides its peers first in the cases seen, so it takes the peers the folder's
  // instances provide (a peer two of them provide differently stays undecided)
  const selfPeerSpec = (ctx: Set<string>) => {
    const by = new Map<string, Set<string>>();
    for (const c of ctx) {
      for (const [p, i] of JSON.parse(c) as Array<[string, string]>) {
        let l = by.get(p);
        if (!l) {
          l = new Set();
          by.set(p, l);
        }
        if (i !== `-`)
          l.add(i);
      }
    }
    const pr: Record<string, string> = {};
    for (const [p, l] of by)
      if (l.size <= 1)
        pr[p] = l.size === 0 ? `n|-1|-` : `n|0|${[...l][0]}`;
    return pr;
  };
  // The instances (peer contexts) of name nm's `ident` whose uses resolve to the folder at `host`: tree A's (records,
  // tree A's folders) or B's (working uses, placed folders); null when a use's folder chain is not known
  const instancesAt = (nm: string, host: string, ident: string, atB: boolean): string | null => {
    const hosts = atB ? hostOf(nm) : hostsAOf(nm);
    const s = new Set<string>();
    for (const y of (atB ? getUses(nm) : rec(nm)?.uses ?? []) as Array<Use>) {
      if (y.peer || y.self || y.i !== ident)
        continue;
      let h: string | undefined;
      try {
        h = chainOf(y.c).find(c => hosts.has(c));
      } catch (e) {
        if (e instanceof Guard)
          return null;
        throw e;
      }
      if (h === host)
        s.add(peerCtx(y.pr));
    }
    return JSON.stringify([...s].sort());
  };
  // Whether every use of alias name `a`'s `ident` landing in its folder at `host` comes from a user that also uses
  // n's `ident` with the same peers through n's folder at `host` (so the alias folder's self node is that user's
  // own node of n, merged there); null when a use's folder chain is not known
  const selfNodeBeside = (a: string, n: string, host: string, ident: string): boolean | null => {
    const hostsA = hostOf(a);
    const hostsN = hostOf(n);
    try {
      const own = new Set<string>();
      for (const z of getUses(n) as Array<Use>)
        if (!z.peer && !z.self && z.i === ident && chainOf(z.c).find(c => hostsN.has(c)) === host)
          own.add(`${z.u}\u0000${z.c}\u0000${peerCtx(z.pr)}`);
      for (const y of getUses(a) as Array<Use>)
        if (!y.peer && !y.self && y.i === ident && chainOf(y.c).find(c => hostsA.has(c)) === host && !own.has(`${y.u}\u0000${y.c}\u0000${peerCtx(y.pr)}`))
          return false;
    } catch (e) {
      if (e instanceof Guard)
        return null;
      throw e;
    }
    return true;
  };
  // Tree A's evidence for the count in nested folders (the alias's self node decoupled before the folder beside it
  // takes merges): every nested folder of alias `a` holding n follows the count (more than one instance: a self
  // copy), and at least one where the folder of n beside it of the same ident says otherwise gives `kind` by the count
  const nestedCountMemo = new Map<string, boolean>();
  const nestedCountAtA = (a: string, n: string, kind: 1 | 2): boolean => {
    const key = `${a}\u0000${n}\u0000${kind}`;
    let r = nestedCountMemo.get(key);
    if (r !== undefined)
      return r;
    r = false;
    let evidence = 0;
    let ok = true;
    for (const [h, i] of hostsAOf(a)) {
      if (h === `` || nameOfIdent(i) !== n)
        continue;
      const Fh = folderOf(h, a);
      const kA = (rec(n)?.uses ?? []).find(x => x.self && !x.peer && x.c === Fh && x.i === i)?.self;
      const ia = instancesAt(a, h, i, false);
      if (kA === undefined || ia === null) {
        ok = false;
        break;
      }
      const byCount: 1 | 2 = (JSON.parse(ia) as Array<string>).length > 1 ? 2 : 1;
      if (byCount !== kA) {
        ok = false;
        break;
      }
      if (hostsAOf(n).get(h) !== i)
        continue;
      const ix = instancesAt(n, h, i, false);
      if (ix === null) {
        ok = false;
        break;
      }
      const byBeside: 1 | 2 = ia === ix ? 1 : 2;
      if (byBeside !== byCount && byCount === kind)
        evidence++;
    }
    r = ok && evidence > 0;
    nestedCountMemo.set(key, r);
    return r;
  };
  const sameInstancesAsA = (nm: string, host: string, ident: string) => {
    const a = instancesAt(nm, host, ident, false);
    return a !== null && a === instancesAt(nm, host, ident, true);
  };
  // brings name n's self-reference uses in line with where its idents sit under alias names; true when they change
  const syncSelf = (n: string) => {
    const uses = getUses(n);
    const want = new Map<string, {u: string, kind: 1 | 2, host: string, alias: string, pr?: Record<string, string>}>();
    for (const a of aliasNamesOf(n)) {
      for (const [host, ident] of hostOf(a)) {
        if (nameOfIdent(ident) !== n)
          continue;
        const F = folderOf(host, a);
        let ctx = landedCtx.get(a)?.get(host)?.get(ident);
        let kind: 1 | 2;
        if (ctx !== undefined) {
          kind = ctx.size > 1 ? 2 : 1;
          // Yarn writes the self copy when the alias folder's node merged other references than its self node holds
          // (populateNodeModulesTree; hoist.ts adds a merged node's references to the node already there, never to
          // its self node). Its self node is shared with the folder of n beside it when that one is the same
          // instance, which then merges the same references: more than one instance in the alias folder does not
          // make a self copy then (node_modules/react-intl-next, 4 instances of react-intl 7.1.14, and
          // node_modules/react-intl the same 4: no node_modules/react-intl-next/node_modules/react-intl). Where
          // this count would turn tree A's choice over:
          // - it stands when the instances merged into both folders are tree A's (0507-00+c19: two added
          //   post-office workspaces take react-intl-next 7.1.14 through root:*, with contexts the root folders
          //   already merge);
          // - else, with the same ident in the folder of n beside it, the count stands when it agrees with
          //   comparing the two folders' instances (0602-00+c144: five workspaces move from react-intl-next to
          //   react-intl, the alias folder keeps 2 of the 4 contexts and Yarn writes the self copy), and
          //   otherwise Yarn's choice cannot be told
          const kindA = (rec(n)?.uses ?? []).find(x => x.self && !x.peer && x.c === F && x.i === ident)?.self;
          if (kindA !== undefined && sameInstancesAsA(a, host, ident) && sameInstancesAsA(n, host, ident)) {
            if (kind !== kindA) {
              ruleHit(`alias-self-kept`, n);
              kind = kindA;
              ctx = undefined;
            }
          } else if (hostOf(n).get(host) === ident) {
            // With n's folder of the same ident beside it, Yarn writes the self copy exactly when the two folders'
            // instance sets differ, whatever the count: 0507-00+c19 (4 = 4, none), 0602-00+c144 (2 of 4, copy),
            // 0918-00+3h-c182 (A 2 of 3, copy; B 3 = 3, none), 0622-00+12h-c477 (B: the platform workspace alone
            // takes react-intl-next 7.1.14, node_modules/react-intl merges every platform context: copy). The
            // alias folder's self node is then its users' own node of n, merged into the folder beside it. Where
            // the count and this comparison disagree it decides only when every use landing in the alias folder
            // has that own use of n (selfNodeBeside), and stops otherwise; where they agree nothing changes
            const ia = instancesAt(a, host, ident, true);
            const ix = instancesAt(n, host, ident, true);
            const checked = kind === 2 || (kindA !== undefined && kind !== kindA);
            if (ia === null || ix === null) {
              // (a count of one that keeps tree A's choice was never checked: it stands, as before)
              if (checked)
                throw new Guard(`${n}: whether Yarn writes its self copy in ${F} cannot be told (the instances merged into ${F} or beside it change at B)`, `self-copy-instances-change`);
            } else {
              const byBeside: 1 | 2 = ia === ix ? 1 : 2;
              if (byBeside !== kind) {
                // seen only at the top level; in a nested folder the self node can be decoupled before the folder
                // beside it takes merges (0609-00+12h-c576: platform/node_modules/react-intl-next, no self copy)
                if (host === `` && selfNodeBeside(a, n, host, ident) === true) {
                  ruleHit(`alias-self-beside`, n);
                  kind = byBeside;
                } else if (host !== `` && nestedCountAtA(a, n, kind)) {
                  // tree A's nested folders of the alias where the two disagreed followed the count
                  ruleHit(`alias-self-count-nested`, F);
                } else {
                  throw new Guard(`${n}: whether Yarn writes its self copy in ${F} cannot be told (the instance count and the folder of ${n} beside it disagree)`, `self-copy-count-disagrees`);
                }
              }
            }
          }
        } else {
          kind = uses.find(x => x.self && x.c === F && x.i === ident)?.self ?? 1;
        }
        want.set(F, {u: ident, kind, host, alias: a, pr: ctx !== undefined ? selfPeerSpec(ctx) : undefined});
      }
    }
    let changed = false;
    const kept: Array<Use> = [];
    for (const x of uses) {
      if (x.self) {
        const w = want.get(x.c);
        if (!w || w.u !== x.i || x.u !== x.i) {
          changed = true;
          continue;
        }
        if (x.self !== w.kind) {
          x.self = w.kind;
          changed = true;
        }
        if (w.pr !== undefined && JSON.stringify(w.pr) !== JSON.stringify(x.pr ?? {})) {
          x.pr = w.pr;
          changed = true;
        }
        want.delete(x.c);
      }
      kept.push(x);
    }
    for (const [F, w] of want) {
      if (!containersB.has(F)) {
        containersB.set(F, [w.host, [w.u], 0]);
        newFolders.add(F);
        const aliasRec = rec(w.alias);
        if (aliasRec)
          state.mergeContainers(aliasRec, containersB);
      }
      const use: Use = {c: F, u: w.u, i: w.u, p: 0, self: w.kind};
      if (w.pr !== undefined)
        use.pr = w.pr;
      const pn = getUses(w.alias).find(y => !y.peer && y.i === w.u && y.pn)?.pn;
      if (pn && pn.length > 0)
        use.pn = pn;
      kept.push(use);
      changed = true;
    }
    // the self copy's folder shares the alias folder's locator (the hoister's same-locator rule)
    for (const x of kept) {
      if (x.self !== 2)
        continue;
      const fl = containersB.get(x.c)![1];
      const Sf = folderOf(x.c, n);
      selfCopies.set(Sf, x.c);
      const sc = containersB.get(Sf);
      if (!sc || !sc[1].some(l => fl.includes(l)))
        containersB.set(Sf, [x.c, [...fl], 0]);
    }
    if (changed)
      usesB.set(n, kept);
    return changed;
  };
  return {aliasNamesOf, landedCtx, besideSeen, selfCopies, peerCtx, instancesAt, syncSelf};
}
