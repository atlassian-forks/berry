// The check against the lockfile integrity and the reading into a stored archive (Yarn's worker pool), as a fake: a
// tarball checks when it is `sha512-<its text>` (the fakes' downloads give the URL). Imported before what it mocks
jest.mock(`../sources/delta/storedArchive`, () => ({
  prepareArchive: jest.fn(async (configuration: any, pkg: any, tgz: Buffer, expected: string) => ({
    integrity: `sha512-${tgz.toString()}`,
    archive: `sha512-${tgz.toString()}` === expected ? {fs: null, prefix: `/`, release: jest.fn()} : null,
    error: null,
    verifyMs: 0,
    storeMs: 0,
  })),
}));
