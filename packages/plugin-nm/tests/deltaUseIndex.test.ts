import type {Use}  from '../sources/delta/planner/common';
import {indexUses} from '../sources/delta/planner/useIndex';

const use = (c: string, u: string, i: string, peer?: 1): Use => ({c, u, i, p: 0, peer});

function setup(arr: Array<Use>) {
  const uses = new Map([[`react`, arr]]);
  const index = indexUses(name => uses.get(name)!, uses);
  return {...index, uses};
}

describe(`install --delta use index`, () => {
  it(`preserves the first regular use and all peer instances across appends and retargets`, () => {
    const first = use(`a`, `u`, `1`);
    const arr = [use(`a`, `u`, `0`, 1), use(`b`, `u`, `2`), first, use(`a`, `v`, `3`)];
    const {firstRegularUse, regularUsesIn, peerUsesIn} = setup(arr);
    expect(firstRegularUse(`react`, `a`, `u`)).toBe(first);
    expect(peerUsesIn(`react`, `a`)).toEqual([arr[0]]);
    first.i = `4`;
    arr.push(use(`a`, `u`, `5`), use(`a`, `u`, `6`, 1));
    expect(firstRegularUse(`react`, `a`, `u`)?.i).toBe(`4`);
    expect(regularUsesIn(`react`, `a`)).toEqual([first, arr[3], arr[4]]);
    expect(peerUsesIn(`react`, `a`)).toEqual([arr[0], arr[5]]);
  });

  it(`matches an ordered scan through workspace edits and placement replacements`, () => {
    const arr = [use(`a`, `u`, `1`), use(`a`, `u`, `2`), use(`a`, `v`, `3`, 1), use(`b`, `u`, `4`)];
    const {firstRegularUse, regularUsesIn, peerUsesIn, replaceUses, uses} = setup(arr);
    const check = () => {
      const current = uses.get(`react`)!;
      for (const c of [`a`, `b`, `c`]) {
        const regular = current.filter(y => y.c === c && !y.peer);
        expect(regularUsesIn(`react`, c)).toEqual(regular);
        expect(peerUsesIn(`react`, c)).toEqual(current.filter(y => y.c === c && y.peer));
        expect(firstRegularUse(`react`, c, `u`)).toBe(regular.find(y => y.u === `u`));
      }
    };
    check();
    arr.push(use(`c`, `u`, `5`));
    const edited = [arr[1], arr[4], use(`a`, `u`, `6`), use(`b`, `u`, `7`, 1)];
    replaceUses(`react`, arr, edited, 2);
    check();
    replaceUses(`react`, edited, [edited[1], edited[0]], 2);
    check();
    uses.set(`react`, [arr[2], arr[0]]);
    check();
    uses.set(`react`, []);
    check();
  });
});
