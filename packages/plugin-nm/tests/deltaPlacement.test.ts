import type {PlacerInput, PlacerUse} from '../sources/delta/placer';
import {placeName}                   from '../sources/delta/placer';

const ident = `dep@npm:1`;
const outer = `node_modules/a`;
const inner = `${outer}/node_modules/a`;
const use = (chain: Array<string>, u: string): PlacerUse => ({chain, u, i: ident, p: 0});

function input(uses: Array<PlacerUse>): PlacerInput {
  return {name: `dep`, uses, first: {}, locs: () => undefined, holder: () => null};
}

describe(`install --delta placement`, () => {
  it(`keeps the same ordered placements when one use of the only ident needs a local peer`, () => {
    const other = `node_modules/b`;
    const plan = input([
      use([outer, ``], `a@npm:1`),
      {...use([other, ``], `b@npm:1`), peers: {react: `n|0|react@npm:1`}},
    ]);
    const result = placeName(plan);
    expect(result.unsupported).toBeNull();
    expect([...result.hosts]).toEqual([[``, ident], [other, ident]]);
    expect([...result.landed]).toEqual([[0, ``], [1, other]]);
    expect([...result.resolved]).toEqual([[outer, ``], [other, other]]);
    // Tracing forces full candidate ranking.
    expect(result).toEqual(placeName({...plan, trace: jest.fn()}));
  });

  it(`does not hoist through a repeated locator`, () => {
    const result = placeName({
      ...input([use([inner, outer, ``], `a@npm:1`)]),
      locs: c => c === `` ? undefined : [`a@npm:1`],
    });
    expect(result.unsupported).toBeNull();
    expect([...result.hosts]).toEqual([[inner, ident]]);
  });

  it(`still stops when a repeated locator depends on an unknown virtual instance`, () => {
    const result = placeName({
      ...input([use([inner, outer, ``], `a@npm:1`)]),
      locs: c => c === `` ? undefined : [`a@npm:1`],
      locsUnknown: c => c === inner,
      peerNamesOf: c => c === inner ? [`react`] : undefined,
    });
    expect(result.unsupported).toBe(`same-locator rule below ${inner}: the virtual instance of a new folder is not known`);
  });
});
