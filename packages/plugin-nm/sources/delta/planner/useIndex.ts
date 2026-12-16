import type {Use} from './common';

type FolderIndex = {arr: Array<Use>, n: number, folders: Map<string, Array<Use>>};

function extendIndex(ix: FolderIndex, peer: boolean) {
  for (; ix.n < ix.arr.length; ix.n++) {
    const y = ix.arr[ix.n];
    if (!!y.peer !== peer)
      continue;
    const list = ix.folders.get(y.c);
    if (list) {
      list.push(y);
    } else {
      ix.folders.set(y.c, [y]);
    }
  }
}

export function indexUses(getUses: (name: string) => Array<Use>, usesB: Map<string, Array<Use>>) {
  // Uses keep their folder and peer flag, but their target may change in place.
  const regular = new Map<string, FolderIndex>();
  const peers = new Map<string, FolderIndex>();
  const usesIn = (index: Map<string, FolderIndex>, name: string, folder: string): ReadonlyArray<Use> => {
    const arr = getUses(name);
    let ix = index.get(name);
    if (!ix || ix.arr !== arr || ix.n > arr.length) {
      ix = {arr, n: 0, folders: new Map()};
      index.set(name, ix);
    }
    extendIndex(ix, index === peers);
    return ix.folders.get(folder) ?? [];
  };
  const regularUsesIn = (name: string, folder: string) => usesIn(regular, name, folder);
  const peerUsesIn = (name: string, folder: string) => usesIn(peers, name, folder);
  const firstRegularUse = (name: string, folder: string, user: string) =>
    regularUsesIn(name, folder).find(y => y.u === user);

  // Workspace edits keep a subsequence of the old uses, then append new ones.
  const replaceUses = (name: string, from: Array<Use>, to: Array<Use>, base: number) => {
    const ix = regular.get(name);
    if (ix && ix.arr === from && ix.n <= from.length) {
      extendIndex(ix, false);
      let j = 0;
      for (const y of from) {
        if (j < base && to[j] === y) {
          j++;
        } else if (!y.peer) {
          const uses = ix.folders.get(y.c)!;
          if (uses.length === 1) {
            ix.folders.delete(y.c);
          } else {
            uses.splice(uses.indexOf(y), 1);
          }
        }
      }
      if (j === base) {
        ix.arr = to;
        ix.n = base;
      } else {
        regular.delete(name);
      }
    }
    usesB.set(name, to);
  };

  return {regularUsesIn, peerUsesIn, firstRegularUse, replaceUses};
}
