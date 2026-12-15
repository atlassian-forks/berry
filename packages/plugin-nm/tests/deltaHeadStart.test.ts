import {structUtils}    from '@yarnpkg/core';
import {npath, xfs}     from '@yarnpkg/fslib';
import fs               from 'fs';
import path             from 'path';

import type {LockEntry} from '../sources/delta/planner/common';
import {exactPathFor}   from '../sources/delta/planner/common';
import {startHeadStart} from '../sources/delta/planner/headStart';

// a focused tree A holds the names the test lists
const namesInTreeA = new Set<string>();

class NpmSemverFetcher {
  supports(pkg: any) {
    return !pkg.reference.includes(`__archiveUrl`);
  }

  static getLocatorUrl(pkg: any) {
    return `/${structUtils.stringifyIdent(pkg)}/-/${pkg.name}-${pkg.reference.slice(`npm:`.length)}.tgz`;
  }
}

class NpmHttpFetcher {
  supports(pkg: any) {
    return pkg.reference.includes(`__archiveUrl`);
  }
}

const entry = (resolution: string, extra: Partial<LockEntry> = {}): LockEntry => ({
  keys: [resolution],
  resolution,
  rawResolution: resolution,
  dependencies: {},
  peerDependencies: {},
  peerMeta: [],
  other: [],
  ...extra,
});

const entries = (list: Array<LockEntry>) => new Map(list.map(e => [e.keys.join(`, `), e]));

const flush = async () => {
  for (let k = 0; k < 10; k++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

const setUp = (cached: Set<string> = new Set(), cacheDir = `/nowhere`) => {
  const get = jest.fn((url: string, opts: any) => Promise.resolve(Buffer.from(url)));
  const plugins = {modules: new Map([[`@yarnpkg/plugin-npm`, {npmHttpUtils: {get, customPackageError: () => null}, NpmSemverFetcher, NpmHttpFetcher}]])};
  const ctx = {
    configuration: {name: `configuration`},
    project: {},
    cache: {
      getLocatorPath: (pkg: any) => npath.toPortablePath(path.join(cacheDir, cached.has(pkg.name) ? `${pkg.name}.zip` : `missing.zip`)),
      getLocatorMirrorPath: () => null,
    },
    fetcher: {fetchers: [new NpmHttpFetcher(), new NpmSemverFetcher()]},
  };
  return {get, plugins, ctx};
};

const start = (plugins: any, ctx: any, changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>, {focused = false, gateP = Promise.resolve()}: {focused?: boolean, gateP?: Promise<unknown>} = {}) => {
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const headStart = startHeadStart({
    cwd: `/project`,
    plugins,
    t: {start: Date.now()},
    timings,
    counts,
    focusA: focused ? {products: [`@product/x`]} as any : null,
    gateP,
    lockDeltaP: Promise.resolve({changedEntriesA, changedEntriesB}),
    stateBufP: Promise.resolve(Buffer.alloc(0)),
    stateFile: `/project/node_modules/.yarn-delta-state`,
    deps: {makeFetchContext: async () => ctx, namesOf: () => ({mayHave: name => namesInTreeA.has(name)})},
  });
  return {headStart, timings, counts};
};

describe(`install --delta: the head start`, () => {
  afterEach(() => {
    namesInTreeA.clear();
  });

  it(`downloads B's new npm archives with Yarn's own request, and nothing else`, async () => {
    await xfs.mktempPromise(async tmp => {
      const cacheDir = npath.fromPortablePath(tmp);
      fs.writeFileSync(path.join(cacheDir, `cached.zip`), ``);
      const {get, plugins, ctx} = setUp(new Set([`cached`]), cacheDir);
      const a = entries([entry(`same@npm:1.0.0`), entry(`moved@npm:1.0.0`)]);
      const b = entries([
        entry(`same@npm:1.0.0`, {checksum: `10/changed`}),
        entry(`moved@npm:2.0.0`),
        entry(`@scope/new@npm:1.0.0`),
        entry(`tarball@npm:1.0.0::__archiveUrl=https%3A%2F%2Fexample.com%2Ft.tgz`),
        entry(`cached@npm:1.0.0`),
        entry(`native@npm:1.0.0`, {other: [`conditions: os=darwin`]}),
        entry(`ws@workspace:packages/ws`),
        entry(`patched@patch:patched@npm%3A1.0.0#~/p.patch::version=1.0.0&hash=abc`),
      ]);
      const {headStart, timings, counts} = start(plugins, ctx, a, b);
      expect(await headStart.contextP).toBe(ctx);
      await flush();
      expect(get.mock.calls.map(([url]) => url).sort()).toEqual([`/@scope/new/-/new-1.0.0.tgz`, `/moved/-/moved-2.0.0.tgz`, `https://example.com/t.tgz`]);
      // the options the npm fetchers pass: the response is kept by URL, whatever the options
      expect(get.mock.calls[0][1].configuration).toBe(ctx.configuration);
      expect(headStart.started(`moved@npm:2.0.0`)).toBe(true);
      expect(headStart.started(`cached@npm:1.0.0`)).toBe(false);
      expect(typeof timings.headStartAtMs).toBe(`number`);
      headStart.stop();
      expect(counts.headStartStarted).toBe(3);
      expect(counts.headStartFailed).toBe(0);
    });
  });

  it(`takes only the names a focused tree A holds`, async () => {
    const {get, plugins, ctx} = setUp();
    namesInTreeA.add(`kept`);
    const {headStart} = start(plugins, ctx, entries([]), entries([entry(`kept@npm:2.0.0`), entry(`other-product@npm:1.0.0`)]), {focused: true});
    await flush();
    expect(get.mock.calls.map(([url]) => url)).toEqual([`/kept/-/kept-2.0.0.tgz`]);
    expect(headStart.started(`other-product@npm:1.0.0`)).toBe(false);
  });

  it(`sends a failed fetch to a normal install: the exact path would get the same failed download`, () => {
    expect(exactPathFor(`cannot apply: could not fetch a@npm:1.0.0: The registry appears to be down`, true)).toBe(false);
    expect(exactPathFor(`cannot apply: <root>/node_modules/.bin/a: Yarn's order of a, b at B cannot be told from tree A`, true)).toBe(true);
  });

  it(`starts nothing when the first guards stop the run`, async () => {
    const {get, plugins, ctx} = setUp();
    const gateP = Promise.reject(new Error(`dirty`));
    gateP.catch(() => {});
    const {headStart} = start(plugins, ctx, entries([]), entries([entry(`new@npm:1.0.0`)]), {gateP});
    expect(await headStart.contextP).toBe(null);
    await flush();
    expect(get).not.toHaveBeenCalled();
  });

  it(`runs 32 downloads at once, and leaves the queued ones to apply.ts once stopped`, async () => {
    const {get, plugins, ctx} = setUp();
    const pending: Array<() => void> = [];
    get.mockImplementation(() => new Promise(resolve => pending.push(() => resolve(Buffer.alloc(0)))));
    const list = Array.from({length: 40}, (_, k) => entry(`p${k}@npm:1.0.0`));
    const {headStart, counts} = start(plugins, ctx, entries([]), entries(list));
    await flush();
    expect(get).toHaveBeenCalledTimes(32);
    // one finishes: the next starts
    pending.shift()!();
    await flush();
    expect(get).toHaveBeenCalledTimes(33);
    headStart.stop();
    expect(counts.headStartStarted).toBe(33);
    expect(headStart.started(`p32@npm:1.0.0`)).toBe(true);
    expect(headStart.started(`p33@npm:1.0.0`)).toBe(false);
    // once stopped, a finished download starts no other
    pending.shift()!();
    await flush();
    expect(get).toHaveBeenCalledTimes(33);
    for (const done of pending.splice(0)) {
      done();
    }
  });
});
