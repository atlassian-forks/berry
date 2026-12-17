import {BAKE_RECORDS, STATE_FORMAT, STATE_FORMAT_FOCUSED, StateHeader, bakeHasRecords} from '../sources/delta/state';

const header = (records?: Array<string>): StateHeader => ({
  version: 1,
  format: STATE_FORMAT,
  bakeCommit: null,
  lockfileSha256: ``,
  nmMode: `hardlinks-local`,
  createdAt: ``,
  counts: {},
  rootManifestSha256: ``,
  ...(records ? {records} : {}),
});

describe(`install --delta optional bake records`, () => {
  it(`keeps the state format of bakes without hu and hx`, () => {
    expect(STATE_FORMAT).toEqual(14);
    expect(STATE_FORMAT_FOCUSED).toEqual(1014);
  });

  it(`reads hu and hx as present only when the header lists them`, () => {
    expect(bakeHasRecords(header([...BAKE_RECORDS]), `hu`, `hx`)).toBe(true);
    // a bake from a build before them: same format, no `records`
    expect(bakeHasRecords(header(), `hu`, `hx`)).toBe(false);
    expect(bakeHasRecords(header([]), `hu`)).toBe(false);
    expect(bakeHasRecords(header([`hu`]), `hu`, `hx`)).toBe(false);
  });
});
