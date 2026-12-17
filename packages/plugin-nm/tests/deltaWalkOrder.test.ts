import {Entry, insertAddedEntry, keyOf, wsrootKey} from '../sources/delta/walk';

const dep = (name: string): Entry => ({name, target: keyOf(name, `${name}@npm:1.0.0`), peer: false});
const self = (name: string, path: string): Entry => ({name, target: keyOf(name, `${name}@workspace:${path}`), peer: false});
const names = (l: Array<Entry>) => l.map(e => e.name);

describe(`insertAddedEntry`, () => {
  const ws = wsrootKey(`@a/ws`, `packages/ws`);

  it(`puts a workspace's added dependency after its self entry`, () => {
    const l = [self(`@a/ws`, `packages/ws`), dep(`b`), dep(`d`)];
    expect(insertAddedEntry(ws, l, dep(`a`))).toBe(true);
    expect(names(l)).toEqual([`@a/ws`, `a`, `b`, `d`]);
  });

  it(`puts the first added dependency first when the workspace has no self entry`, () => {
    const l = [dep(`b`), dep(`d`)];
    expect(insertAddedEntry(ws, l, dep(`a`))).toBe(false);
    expect(names(l)).toEqual([`a`, `b`, `d`]);
  });

  it(`puts a self entry the workspace gains first`, () => {
    const l: Array<Entry> = [];
    for (const e of [dep(`@atlaskit/comment`), dep(`zod`), self(`@a/ws`, `packages/ws`), dep(`@z/x`)])
      insertAddedEntry(ws, l, e);
    expect(names(l)).toEqual([`@a/ws`, `@atlaskit/comment`, `@z/x`, `zod`]);
  });

  it(`keeps a package's own entry and peers before its added dependencies`, () => {
    const pkg = keyOf(`p`, `p@npm:1.0.0`);
    const l: Array<Entry> = [dep(`p`), {name: `r`, target: null, peer: true}, dep(`c`)];
    expect(insertAddedEntry(pkg, l, dep(`a`))).toBe(true);
    expect(names(l)).toEqual([`p`, `r`, `a`, `c`]);
  });
});
