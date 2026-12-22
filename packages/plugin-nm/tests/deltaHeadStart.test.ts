/* eslint-disable arca/import-ordering */
// Must come first: the TS transform here does not hoist jest.mock above the imports
import './deltaStoredArchiveMock';

import {structUtils}                               from '@yarnpkg/core';
import {npath, xfs}                                from '@yarnpkg/fslib';
import {EventEmitter}                              from 'events';
import fs                                          from 'fs';
import path                                        from 'path';
import workerThreads                               from 'worker_threads';

import {runArchiveJobs}                            from '../sources/delta/archiveWorker';
import {DownloadData, FetchQueue, npmPackageOf}    from '../sources/delta/fetchQueue';
import type {LockEntry}                            from '../sources/delta/planner/common';
import {exactPathFor}                              from '../sources/delta/planner/common';
import {focusNamesOf, reachedFrom, startHeadStart} from '../sources/delta/planner/headStart';
import {npmAliasNamesOf}                           from '../sources/delta/planner/lockfile';
import {prepareArchive}                            from '../sources/delta/storedArchive';

const prepareMock = prepareArchive as jest.MockedFunction<typeof prepareArchive>;
beforeEach(() => prepareMock.mockClear());

// a focused tree A holds the names the test lists
const namesInTreeA = new Set<string>();

class NpmSemverFetcher {
  supports(pkg: any) {
    return !pkg.reference.includes(`__archiveUrl`);
  }

  static getLocatorUrl(pkg: any) {
    return `/${structUtils.stringifyIdent(pkg)}/-/${pkg.name}-${pkg.reference.slice(`npm:`.length)}.tgz`;
  }

  // as plugin-npm's under the npm layout: the URL, then without %2f
  static getFetchUrls(pkg: any, opts: {configuration: unknown}) {
    const url = NpmSemverFetcher.getLocatorUrl(pkg);
    return [...new Set([url, url.replace(/%2f/g, `/`)])];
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

type Deferred<T> = {promise: Promise<T>, resolve: (value: T) => void, reject: (error: unknown) => void};
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
};

/** Yarn's request and fetcher, as fakes: each request and fetch waits until the test settles it, unless `auto` */
const setUp = ({cached = new Set<string>(), cacheDir = `/nowhere`, auto = true, taskPoolConcurrency = 4}: {cached?: Set<string>, cacheDir?: string, auto?: boolean, taskPoolConcurrency?: number} = {}) => {
  const requests = new Map<string, Deferred<Buffer>>();
  const fetches = new Map<string, Array<Deferred<any>>>();
  // Yarn's httpUtils.get keeps each response by URL, a failed one too: a second request of a URL is the first's
  const responses = new Map<string, Promise<Buffer>>();
  const get = jest.fn((url: string, opts: any) => {
    let response = responses.get(url);
    if (response === undefined) {
      if (auto) {
        response = Promise.resolve(Buffer.from(url));
      } else {
        const d = deferred<Buffer>();
        requests.set(url, d);
        response = d.promise;
      }
      responses.set(url, response);
    }
    return response;
  });
  const fetch = jest.fn((pkg: any, opts: any) => {
    const resolution = structUtils.stringifyLocator(pkg);
    if (auto)
      return Promise.resolve({resolution});
    const d = deferred<any>();
    fetches.set(resolution, [...(fetches.get(resolution) ?? []), d]);
    return d.promise;
  });
  const npm = {npmHttpUtils: {get, customPackageError: () => null}, NpmSemverFetcher, NpmHttpFetcher};
  const plugins = {modules: new Map([[`@yarnpkg/plugin-npm`, npm]])};
  const ctx: any = {
    configuration: {name: `configuration`, get: (key: string) => key === `taskPoolConcurrency` ? taskPoolConcurrency : undefined},
    project: {name: `project`},
    cache: {
      getLocatorPath: (pkg: any) => npath.toPortablePath(path.join(cacheDir, cached.has(pkg.name) ? `${pkg.name}.zip` : `${pkg.name}-${pkg.reference.replace(/[^a-z0-9.]/gi, `_`)}.zip`)),
      getLocatorMirrorPath: () => null,
    },
    fetcher: {fetchers: [new NpmHttpFetcher(), new NpmSemverFetcher()], fetch},
  };
  const urlOf = (resolution: string) => NpmSemverFetcher.getLocatorUrl(npmPackageOf(resolution));
  return {get, fetch, npm, plugins, ctx, requests, fetches, urlOf};
};

const start = (plugins: any, ctx: any, changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>, {focused = false, gateP = Promise.resolve(), lockChanged = true, focusNames = null, focusNamesP = Promise.resolve(focusNames), lockDeltaP = Promise.resolve({changedEntriesA, changedEntriesB}), cores = 8}: {focused?: boolean, gateP?: Promise<unknown>, lockChanged?: boolean, focusNames?: Set<string> | null, focusNamesP?: Promise<Set<string> | null>, lockDeltaP?: Promise<{changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}>, cores?: number} = {}) => {
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const makeFetchContext = jest.fn(async () => ctx);
  const headStart = startHeadStart({
    cwd: `/project`,
    plugins,
    t: {start: Date.now()},
    timings,
    counts,
    focusA: focused ? {products: [`@product/x`]} as any : null,
    gateP,
    lockChangedP: Promise.resolve(lockChanged),
    lockDeltaP,
    stateBufP: Promise.resolve(Buffer.alloc(0)),
    stateFile: `/project/node_modules/.yarn-delta-state`,
    focusNamesP,
    deps: {makeFetchContext, namesOf: () => ({mayHave: name => namesInTreeA.has(name)}), cores},
  });
  return {headStart, timings, counts, makeFetchContext};
};

function archiveChannel() {
  const worker = new EventEmitter() as workerThreads.Worker;
  const port = Object.assign(new EventEmitter(), {
    postMessage: (msg: unknown) => queueMicrotask(() => worker.emit(`message`, msg)),
  });
  worker.terminate = jest.fn();
  worker.postMessage = (msg: unknown) => queueMicrotask(() => port.emit(`message`, msg));
  return {worker, port: port as unknown as workerThreads.MessagePort};
}

function offload(queue: FetchQueue, worker: workerThreads.Worker, jobs: DownloadData[`jobs`], counts: Record<string, number> = {}): DownloadData {
  const argv = process.argv;
  const startWorker = jest.spyOn(workerThreads, `Worker`).mockImplementation(() => worker);
  try {
    process.argv = [process.execPath, `/yarn.cjs`];
    queue.offload(`/project`, jobs, counts, {});
    return startWorker.mock.calls[0][1]!.workerData;
  } finally {
    startWorker.mockRestore();
    process.argv = argv;
  }
}

describe(`install --delta: the fetch queue`, () => {
  it(`starts the archives queued in one go largest first, 32 downloads at a time`, async () => {
    const {get, npm, ctx, requests, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 4);
    // lockfile order, sizes in no order
    const sizes = Array.from({length: 40}, (_, k) => (k * 17) % 40);
    sizes.forEach((size, k) => queue.add(`p${k}@npm:1.0.0`, npmPackageOf(`p${k}@npm:1.0.0`), null, size));
    expect(get).not.toHaveBeenCalled();
    await flush();
    const bySize = sizes.map((size, k) => ({size, url: urlOf(`p${k}@npm:1.0.0`)})).sort((x, y) => y.size - x.size);
    expect(get.mock.calls.map(([url]) => url)).toEqual(bySize.slice(0, 32).map(x => x.url));
    expect(queue.busy).toBe(true);
    // the options the npm fetchers pass: the response is kept by URL, whatever the options
    expect(get.mock.calls[0][1].configuration).toBe(ctx.configuration);
    // one finishes: the largest left starts
    requests.get(bySize[5].url)!.resolve(Buffer.alloc(1));
    await flush();
    expect(get.mock.calls[32][0]).toBe(bySize[32].url);
  });

  it(`only downloads until apply.ts narrows the queue, unless it fetches early`, async () => {
    const {npm, ctx, fetch, get} = setUp();
    const queue = new FetchQueue(ctx, npm, 2);
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 1);
    queue.add(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 1);
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
    expect(queue.busy).toBe(false);
    queue.narrow(new Set([`a@npm:1.0.0`]), 2);
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`]);
    // the fetch apply.ts takes is the one started for the head start's download
    expect(queue.startedEarly(`a@npm:1.0.0`, null)).toBe(true);
    expect(await queue.get(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 1)).toEqual({resolution: `a@npm:1.0.0`});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queue.earlyFetches).toBe(0);
  });

  it(`checks an archive with a lockfile integrity once downloaded, on a fetch slot, into a stored archive apply.ts takes once`, async () => {
    const {npm, ctx, fetch, urlOf} = setUp();
    const queue = new FetchQueue(ctx, npm, 1, {fetchEarly: true});
    const integrity = `sha512-${urlOf(`a@npm:1.0.0`)}`;
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/a`, 100, {integrity});
    queue.add(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 1);
    await flush();
    // the largest first, on the one slot: a's check (of its one download), then b's fetch
    expect(prepareMock.mock.calls.map(([configuration, pkg, tgz, expected]) => [configuration, pkg.name, tgz.toString(), expected])).toEqual([[ctx.configuration, `a`, urlOf(`a@npm:1.0.0`), integrity]]);
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`b`]);
    expect(queue.earlyStores).toBe(1);
    const taken = queue.takeStored(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/a`, 100, integrity);
    expect(queue.earlyStoresTaken).toBe(1);
    // one taken is neither narrowed away nor removed
    queue.narrow(new Set([`b@npm:1.0.0`]), 1);
    const prepared = (await taken)!;
    expect(prepared.integrity).toBe(integrity);
    expect(prepared.archive!.release).not.toHaveBeenCalled();
    // taken again: one of its own
    const again = (await queue.takeStored(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/a`, 100, integrity))!;
    expect(again.archive).not.toBe(prepared.archive);
    expect(prepareMock).toHaveBeenCalledTimes(2);
    expect(queue.earlyStoresTaken).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([`linux`, `darwin`, `win32`])(`rechecks worker conversion failures and preserves integrity mismatches on %s`, async platformName => {
    const {npm, ctx, urlOf, fetch} = setUp();
    const queue = new FetchQueue(ctx, npm, 2);
    const counts: Record<string, number> = {};
    const jobs = Array.from({length: 32}, (_, i) => ({resolution: `p${i}@npm:1.0.0`, checksum: `10/${i}`, integrity: `sha512-original`, size: 1}));
    const worker = new EventEmitter() as workerThreads.Worker;
    worker.terminate = jest.fn();
    worker.postMessage = jest.fn();
    const platform = process.platform;
    const argv = process.argv;
    const startWorker = jest.spyOn(workerThreads, `Worker`).mockImplementation(() => worker);
    try {
      Object.defineProperty(process, `platform`, {value: platformName});
      process.argv = [process.execPath, `/yarn.cjs`];
      queue.offload(`/project`, jobs.slice(1), counts, {});
      expect(startWorker).not.toHaveBeenCalled();
      queue.offload(`/project`, jobs, counts, {});
      expect(startWorker).toHaveBeenCalledWith(`/yarn.cjs`, expect.objectContaining({
        env: expect.objectContaining({YARN_IGNORE_PATH: `1`}),
      }));
    } finally {
      startWorker.mockRestore();
      Object.defineProperty(process, `platform`, {value: platform});
      process.argv = argv;
    }
    expect(counts.workerQueued).toBe(jobs.length);

    worker.emit(`message`, {kind: `ready`, at: Date.now(), size: 2});
    const [retry, mismatch, abandoned, failed] = jobs.slice(0, 4).map(({resolution, checksum, size, integrity}) =>
      queue.takeStored(resolution, npmPackageOf(resolution), checksum, size, integrity));
    queue.narrow(new Set(), 2);
    const result = {kind: `result`, finished: Date.now(), lastDownloadAt: Date.now()};
    worker.emit(`message`, {...result, i: 0, outcome: {kind: `fallback`}});
    worker.emit(`message`, {...result, i: 1, outcome: {kind: `mismatch`, verified: {integrity: `sha512-wrong`, verifyMs: 1, storeMs: 0}}});
    worker.emit(`message`, {...result, i: 3, outcome: {kind: `error`, message: `503`}});
    await expect(failed).rejects.toThrow(`503`);

    const body = urlOf(jobs[0].resolution);
    await expect(retry).resolves.toMatchObject({integrity: `sha512-${body}`, archive: null});
    await expect(mismatch).resolves.toMatchObject({integrity: `sha512-wrong`, archive: null});
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(prepareMock).toHaveBeenCalledWith(ctx.configuration, expect.objectContaining({name: `p0`}), Buffer.from(body), jobs[0].integrity, undefined);
    expect(fetch).not.toHaveBeenCalled();
    expect(counts.workerFallbacks).toBe(1);
    worker.emit(`exit`, 1);
    await expect(abandoned).resolves.toMatchObject({integrity: `sha512-${urlOf(jobs[2].resolution)}`, archive: null});
    expect(counts.workerFallbacks).toBe(2);
    queue.stop();
  });

  it(`resumes direct downloads and retries only unfinished jobs when a ready worker stalls`, async () => {
    const {npm, ctx, get, urlOf} = setUp();
    ctx.configuration.get = (key: string) => key === `networkConcurrency` ? 1 : undefined;
    const queue = new FetchQueue(ctx, npm, 2);
    const jobs = Array.from({length: 32}, (_, i) => ({
      resolution: `p${i}@npm:1.0.0`, checksum: null, integrity: `sha512-original`, size: 1,
    }));
    const counts: Record<string, number> = {};
    const worker = new EventEmitter() as workerThreads.Worker;
    worker.terminate = jest.fn();
    worker.postMessage = jest.fn();
    jest.useFakeTimers();
    try {
      const data = offload(queue, worker, jobs, counts);
      worker.emit(`message`, {kind: `ready`, at: Date.now(), size: 2});
      Atomics.store(data.permits, 0, 0);
      const [first, second] = jobs.slice(0, 2).map(({resolution, integrity}) =>
        queue.takeStored(resolution, npmPackageOf(resolution), null, 1, integrity));
      const local = `direct@npm:1.0.0`;
      const direct = queue.takeTarball(local, npmPackageOf(local), 1);
      queue.narrow(new Set(), 2);
      jest.advanceTimersByTime(45000);
      const result = {kind: `result`, finished: Date.now(), lastDownloadAt: Date.now(), outcome: {
        kind: `mismatch`, verified: {integrity: `sha512-wrong`, verifyMs: 1, storeMs: 0},
      }};
      worker.emit(`message`, {...result, i: 0});
      await expect(first).resolves.toMatchObject({integrity: `sha512-wrong`});
      jest.advanceTimersByTime(45000);
      worker.emit(`message`, {kind: `available`});
      expect(worker.terminate).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      jest.advanceTimersByTime(15000);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      worker.emit(`message`, {...result, i: 1});
      await expect(direct).resolves.toEqual(Buffer.from(urlOf(local)));
      await expect(second).resolves.toMatchObject({integrity: `sha512-${urlOf(jobs[1].resolution)}`});
      expect(counts.workerAbandoned).toBe(1);
      expect(counts.workerFallbacks).toBe(1);
      expect(get.mock.calls.map(([url]) => url)).toEqual([urlOf(local), urlOf(jobs[1].resolution)]);
    } finally {
      queue.stop();
      jest.useRealTimers();
    }
  });

  it(`claims an in-flight tarball and keeps the download slot during a scoped URL retry`, async () => {
    const {npm, ctx, requests, get, fetch} = setUp({auto: false});
    ctx.configuration.get = () => 1;
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const scoped = `@scope/pkg@npm:1.0.0`;
    const next = `next@npm:1.0.0`;
    const url = jest.spyOn(NpmSemverFetcher, `getFetchUrls`).mockImplementation(pkg => pkg.scope === `scope` ? [`/scope%2fpkg`, `/scope/pkg`] : [NpmSemverFetcher.getLocatorUrl(pkg)]);
    try {
      queue.add(scoped, npmPackageOf(scoped), null, 2);
      await flush();
      const first = queue.takeTarball(scoped, npmPackageOf(scoped), 2);
      const second = queue.takeTarball(next, npmPackageOf(next), 1);
      queue.narrow(new Set(), 2);
      expect(get).toHaveBeenCalledTimes(1);
      requests.get(`/scope%2fpkg`)!.reject(new Error(`404`));
      await flush();
      expect([...requests.keys()]).toEqual([`/scope%2fpkg`, `/scope/pkg`]);
      requests.get(`/scope/pkg`)!.resolve(Buffer.from(`tarball`));
      await expect(first).resolves.toEqual(Buffer.from(`tarball`));
      requests.get(`/next/-/next-1.0.0.tgz`)!.reject(new Error(`503`));
      await expect(second).rejects.toThrow(`503`);
      expect(fetch).not.toHaveBeenCalled();
      expect(queue.busy).toBe(false);
    } finally {
      url.mockRestore();
      queue.stop();
    }
  });

  it(`tries every URL the npm fetcher gives, in its order, before failing`, async () => {
    const {npm, ctx, requests} = setUp({auto: false});
    ctx.configuration.get = () => 1;
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const scoped = `@scope/pkg@npm:1.0.0`;
    const urls = [`/@scope/pkg/-/@scope%2fpkg-1.0.0.tgz`, `/@scope/pkg/-/@scope/pkg-1.0.0.tgz`, `/@scope/pkg/-/pkg-1.0.0.tgz`];
    const spy = jest.spyOn(NpmSemverFetcher, `getFetchUrls`).mockReturnValue(urls);
    try {
      queue.add(scoped, npmPackageOf(scoped), null, 1);
      await flush();
      const tarball = queue.takeTarball(scoped, npmPackageOf(scoped), 1);
      requests.get(urls[0])!.reject(new Error(`404`));
      await flush();
      requests.get(urls[1])!.reject(new Error(`404`));
      await flush();
      expect([...requests.keys()]).toEqual(urls);
      requests.get(urls[2])!.resolve(Buffer.from(`tarball`));
      await expect(tarball).resolves.toEqual(Buffer.from(`tarball`));
      expect(spy.mock.calls[0][1].configuration).toBe(ctx.configuration);
    } finally {
      spy.mockRestore();
      queue.stop();
    }
  });

  it.each([`stop`, `narrow`])(`%s waits for active conversions but not stalled downloads`, async action => {
    const {npm, ctx, requests, urlOf} = setUp({auto: false});
    ctx.configuration.get = () => 2;
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const jobs = Array.from({length: 32}, (_, i) => ({
      resolution: `p${i}@npm:1.0.0`, checksum: null, integrity: `sha512-original`, size: 32 - i,
    }));
    const {worker, port} = archiveChannel();
    const data = offload(queue, worker, jobs);
    const first = deferred<Awaited<ReturnType<typeof prepareArchive>>>();
    const second = deferred<Awaited<ReturnType<typeof prepareArchive>>>();
    prepareMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const running = runArchiveJobs(port, data, ctx, npm, 2);
    await flush();
    for (const job of jobs.slice(0, 2))
      requests.get(urlOf(job.resolution))!.resolve(Buffer.from(`original`));
    await flush();
    expect(prepareMock).toHaveBeenCalledTimes(2);
    expect(requests.size).toBe(4);
    expect(data.permits[0]).toBe(0);

    if (action === `narrow`)
      queue.narrow(new Set(), 2);
    queue.stop();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(queue.drainingWorker).toBeDefined();
    first.resolve({integrity: `sha512-original`, archive: null, error: null, verifyMs: 0, storeMs: 0});
    await flush();
    expect(worker.terminate).not.toHaveBeenCalled();
    second.reject(new Error(`conversion failed`));
    await flush();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    worker.emit(`exit`, 1);
    await queue.drainingWorker;

    for (const request of requests.values())
      request.resolve(Buffer.alloc(0));
    await running;
    expect(prepareMock).toHaveBeenCalledTimes(2);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it(`bounds the wait for a stalled conversion and ignores a late answer`, () => {
    const {npm, ctx} = setUp();
    const queue = new FetchQueue(ctx, npm, 2);
    const jobs = Array.from({length: 32}, (_, i) => ({
      resolution: `p${i}@npm:1.0.0`, checksum: null, integrity: `sha512-original`, size: 1,
    }));
    const {worker} = archiveChannel();
    jest.useFakeTimers();
    try {
      const {flags} = offload(queue, worker, jobs);
      Atomics.store(flags, 0, 2);
      queue.stop();
      jest.advanceTimersByTime(29999);
      expect(worker.terminate).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      worker.emit(`message`, {kind: `result`, i: 0, outcome: {kind: `fallback`}});
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      worker.emit(`exit`, 1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([1, 4, 32])(`shares %i downloads and cancels unused worker jobs before extraction`, async limit => {
    const {npm, ctx, requests, urlOf, fetches} = setUp({auto: false});
    ctx.configuration.get = () => limit;
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const jobs = Array.from({length: 256}, (_, i) => ({
      resolution: `p${i}@npm:1.0.0`, checksum: null, integrity: `sha512-original`, size: 256 - i,
    }));
    const {worker, port} = archiveChannel();
    const data = offload(queue, worker, jobs);

    const local = `local@npm:1.0.0`;
    queue.add(local, npmPackageOf(local), `10/local`, 1);
    const running = runArchiveJobs(port, data, ctx, npm, 2);
    await flush();
    expect(requests.size).toBe(limit);
    expect(requests.has(urlOf(local))).toBe(true);

    const last = jobs[255];
    const required = queue.takeStored(last.resolution, npmPackageOf(last.resolution), null, last.size, last.integrity);
    queue.narrow(new Set([local]), 2);
    const localResult = queue.get(local, npmPackageOf(local), `10/local`, 1);
    for (const request of requests.values())
      request.resolve(Buffer.alloc(1));
    await flush();
    expect(requests.size).toBe(limit + 1);
    expect(prepareMock).not.toHaveBeenCalled();
    fetches.get(local)![0].resolve({});
    const folder = npath.toPortablePath(path.join(npath.fromPortablePath(data.afmArchiveRoot), `item-abcdef`));
    const staged = {folder, entries: [`package.json`], manifest: `{}`, bytes: 2, parseMs: 0, writeMs: 0};
    prepareMock.mockResolvedValueOnce({integrity: last.integrity, archive: null, staged, error: null, verifyMs: 0, storeMs: 0});
    requests.get(urlOf(last.resolution))!.resolve(Buffer.from(`original`));
    await Promise.all([running, localResult]);
    await expect(required).resolves.toMatchObject({integrity: last.integrity, staged});
    expect(prepareMock.mock.calls.map(([, pkg]) => pkg.name)).toEqual([`p255`]);
    queue.stop();
  });

  it(`makes the stored archives apply.ts takes in its own queue too, once it narrows the queue`, async () => {
    const {npm, ctx, get, urlOf} = setUp();
    const queue = new FetchQueue(ctx, npm, 2);
    const integrity = `sha512-${urlOf(`a@npm:1.0.0`)}`;
    const taken = queue.takeStored(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, integrity);
    await flush();
    // its download starts at once, its check with the zip route's fetches
    expect(get).toHaveBeenCalledTimes(1);
    expect(prepareMock).not.toHaveBeenCalled();
    queue.narrow(new Set(), 2);
    expect((await taken)!.integrity).toBe(integrity);
    expect(queue.earlyStores).toBe(0);
    expect(queue.earlyStoresTaken).toBe(0);
  });

  it(`gives no stored archive of one Yarn doesn't download (in the cache): the zip route's fetch is the head start's`, async () => {
    const {npm, ctx, fetch, get, urlOf} = setUp();
    ctx.cache.markedFiles = new Set([ctx.cache.getLocatorPath(npmPackageOf(`a@npm:1.0.0`))]);
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const integrity = `sha512-${urlOf(`a@npm:1.0.0`)}`;
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, {integrity});
    await flush();
    expect(get).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`]);
    await expect(queue.takeStored(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, integrity)).resolves.toBeNull();
    queue.narrow(new Set([`a@npm:1.0.0`]), 2);
    expect(await queue.get(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100)).toEqual({resolution: `a@npm:1.0.0`});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(prepareMock).not.toHaveBeenCalled();
  });

  it(`removes a stored archive no one takes: narrowed away, or one whose fetch apply.ts takes (the zip route)`, async () => {
    const {npm, ctx, fetch, urlOf} = setUp();
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    for (const name of [`a`, `c`])
      queue.add(`${name}@npm:1.0.0`, npmPackageOf(`${name}@npm:1.0.0`), `10/${name}`, 100, {integrity: `sha512-${urlOf(`${name}@npm:1.0.0`)}`});
    await flush();
    expect(prepareMock).toHaveBeenCalledTimes(2);
    const archives = await Promise.all(prepareMock.mock.results.map(r => r.value));
    const archiveOf = (name: string) => archives[prepareMock.mock.calls.findIndex(([, pkg]) => pkg.name === name)].archive!;
    queue.narrow(new Set([`c@npm:1.0.0`]), 2);
    await flush();
    expect(archiveOf(`a`).release).toHaveBeenCalledTimes(1);
    expect(archiveOf(`c`).release).not.toHaveBeenCalled();
    // c's fetch: one of its own (its check is no fetch), and its stored archive is removed
    expect(await queue.get(`c@npm:1.0.0`, npmPackageOf(`c@npm:1.0.0`), `10/c`, 100)).toEqual({resolution: `c@npm:1.0.0`});
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`c`]);
    expect(archiveOf(`c`).release).toHaveBeenCalledTimes(1);
  });

  it(`fetches one kept whose check has not started instead (the zip route's), and gives Yarn's fetch of one taken its own`, async () => {
    const {npm, ctx, fetch, fetches, requests, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    for (const name of [`a`, `b`])
      queue.add(`${name}@npm:1.0.0`, npmPackageOf(`${name}@npm:1.0.0`), null, 100, {integrity: `sha512-${urlOf(`${name}@npm:1.0.0`)}`});
    await flush();
    // a: apply.ts's zip route; b: its direct route, and then its zip route after all (the reading failed)
    const stored = queue.takeStored(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 100, `sha512-${urlOf(`b@npm:1.0.0`)}`);
    queue.narrow(new Set([`a@npm:1.0.0`]), 2);
    for (const name of [`a`, `b`])
      requests.get(urlOf(`${name}@npm:1.0.0`))!.resolve(Buffer.from(urlOf(`${name}@npm:1.0.0`)));
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`]);
    expect(prepareMock.mock.calls.map(([, pkg]) => pkg.name)).toEqual([`b`]);
    expect((await stored)!.archive).not.toBeNull();
    const outcome = queue.get(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 100);
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`, `b`]);
    fetches.get(`b@npm:1.0.0`)![0].resolve({resolution: `b@npm:1.0.0`});
    expect(await outcome).toEqual({resolution: `b@npm:1.0.0`});
  });

  it(`checks one taken while it downloads once its download ends, after narrowing too; a failed download rejects`, async () => {
    const {npm, ctx, requests, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    const integrityOf = (name: string) => `sha512-${urlOf(`${name}@npm:1.0.0`)}`;
    for (const name of [`a`, `b`])
      queue.add(`${name}@npm:1.0.0`, npmPackageOf(`${name}@npm:1.0.0`), null, 100, {integrity: integrityOf(name)});
    await flush();
    const a = queue.takeStored(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, integrityOf(`a`));
    const b = queue.takeStored(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 100, integrityOf(`b`));
    queue.narrow(new Set(), 2);
    expect(queue.busy).toBe(true);
    requests.get(urlOf(`a@npm:1.0.0`))!.resolve(Buffer.from(urlOf(`a@npm:1.0.0`)));
    requests.get(urlOf(`b@npm:1.0.0`))!.reject(new Error(`503`));
    expect((await a)!.archive).not.toBeNull();
    // the request's own error (apply.ts: could not fetch)
    await expect(b).rejects.toThrow(`503`);
    expect(prepareMock.mock.calls.map(([, pkg]) => pkg.name)).toEqual([`a`]);
    await flush();
    expect(queue.busy).toBe(false);
    expect(queue.earlyStores).toBe(0);
    expect(queue.earlyStoresTaken).toBe(2);
  });

  it(`checks nothing before narrowing without fetchEarly (apply.ts's own queue), and removes what it made when it stops`, async () => {
    const {npm, ctx, urlOf} = setUp();
    const own = new FetchQueue(ctx, npm, 2);
    own.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, {integrity: `sha512-${urlOf(`a@npm:1.0.0`)}`});
    await flush();
    expect(prepareMock).not.toHaveBeenCalled();
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 100, {integrity: `sha512-${urlOf(`a@npm:1.0.0`)}`});
    await flush();
    const archive = (await prepareMock.mock.results[0].value).archive!;
    queue.stop();
    await flush();
    expect(archive.release).toHaveBeenCalledTimes(1);
    expect(prepareMock).toHaveBeenCalledTimes(1);
  });

  it(`fetches the largest first once downloaded, and keeps a slot for the largest while it downloads`, async () => {
    const {npm, ctx, requests, fetches, fetch, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    queue.add(`big@npm:1.0.0`, npmPackageOf(`big@npm:1.0.0`), null, 100);
    for (const name of [`s1`, `s2`, `s3`])
      queue.add(`${name}@npm:1.0.0`, npmPackageOf(`${name}@npm:1.0.0`), null, 1);
    await flush();
    for (const name of [`s1`, `s2`, `s3`])
      requests.get(urlOf(`${name}@npm:1.0.0`))!.resolve(Buffer.alloc(10));
    await flush();
    // two slots: one small fetch, the other slot kept for big
    expect(fetch).toHaveBeenCalledTimes(1);
    requests.get(urlOf(`big@npm:1.0.0`))!.resolve(Buffer.alloc(1000));
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`s1`, `big`]);
    // the fetch is Yarn's: the lockfile checksum, the context's cache and fetcher
    expect(fetch.mock.calls[1][1].cache).toBe(ctx.cache);
    expect(fetch.mock.calls[1][1].project).toBe(ctx.project);
    fetches.get(`s1@npm:1.0.0`)![0].resolve({});
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`s1`, `big`, `s2`]);
    for (const list of fetches.values())
      for (const d of list)
        d.resolve({});
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`s1`, `big`, `s2`, `s3`]);
    for (const list of fetches.values())
      for (const d of list)
        d.resolve({});
    await flush();
    expect(queue.busy).toBe(false);
  });

  it(`gives apply.ts the head start's fetch, once; a second take fetches again`, async () => {
    const {npm, ctx, fetch} = setUp();
    const queue = new FetchQueue(ctx, npm, 2, {fetchEarly: true});
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/abc`, 1);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].checksums.get(npmPackageOf(`a@npm:1.0.0`).locatorHash)).toBe(`10/abc`);
    expect(queue.startedEarly(`a@npm:1.0.0`, `10/abc`)).toBe(true);
    expect(await queue.get(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/abc`, 1)).toEqual({resolution: `a@npm:1.0.0`});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await queue.get(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/abc`, 1)).toEqual({resolution: `a@npm:1.0.0`});
    expect(fetch).toHaveBeenCalledTimes(2);
    // another checksum is another fetch
    await queue.get(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), `10/other`, 1);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(queue.startedEarly(`b@npm:1.0.0`, null)).toBe(false);
  });

  it(`narrows to the archives apply.ts writes: the others are dropped unless under way`, async () => {
    const {npm, ctx, fetch, fetches} = setUp({auto: false});
    // archives in the cache: nothing to download, a fetch each (one slot)
    ctx.cache.getLocatorPath = () => npath.toPortablePath(__filename);
    const queue = new FetchQueue(ctx, npm, 1, {fetchEarly: true});
    for (const name of [`a`, `b`, `c`])
      queue.add(`${name}@npm:1.0.0`, npmPackageOf(`${name}@npm:1.0.0`), null, 1);
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`]);
    queue.narrow(new Set([`c@npm:1.0.0`]), 1);
    fetches.get(`a@npm:1.0.0`)![0].resolve({});
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`, `c`]);
    expect(queue.startedEarly(`c@npm:1.0.0`, null)).toBe(false);
    // what apply.ts queues after narrowing is not the head start's
    void queue.get(`d@npm:1.0.0`, npmPackageOf(`d@npm:1.0.0`), null, 1);
    fetches.get(`c@npm:1.0.0`)![0].resolve({});
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a`, `c`, `d`]);
    expect(queue.startedEarly(`d@npm:1.0.0`, null)).toBe(false);
    fetches.get(`d@npm:1.0.0`)![0].resolve({});
    await flush();
    expect(queue.earlyFetches).toBe(1);
  });

  it(`stops: drops what no one took and is not under way, and queues nothing more`, async () => {
    const {npm, ctx, get, requests, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 1);
    for (let k = 0; k < 34; k++)
      queue.add(`p${k}@npm:1.0.0`, npmPackageOf(`p${k}@npm:1.0.0`), null, 100 - k);
    await flush();
    expect(get).toHaveBeenCalledTimes(32);
    queue.stop();
    queue.add(`late@npm:1.0.0`, npmPackageOf(`late@npm:1.0.0`), null, 1000);
    requests.get(urlOf(`p0@npm:1.0.0`))!.resolve(Buffer.alloc(1));
    await flush();
    expect(get).toHaveBeenCalledTimes(32);
    expect(queue.startedEarly(`p33@npm:1.0.0`, null)).toBe(false);
    expect(queue.startedEarly(`late@npm:1.0.0`, null)).toBe(false);
  });

  it(`frees the slots of the downloads it drops for the archives apply.ts writes`, async () => {
    const {npm, ctx, get, fetch, requests, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 2);
    for (let k = 0; k < 32; k++)
      queue.add(`p${k}@npm:1.0.0`, npmPackageOf(`p${k}@npm:1.0.0`), null, 100);
    queue.add(`want@npm:1.0.0`, npmPackageOf(`want@npm:1.0.0`), null, 1);
    await flush();
    expect(get).toHaveBeenCalledTimes(32);
    // the 32 under way are not written: their requests go on, the one wanted starts at once
    queue.narrow(new Set([`want@npm:1.0.0`]), 2);
    const outcome = queue.get(`want@npm:1.0.0`, npmPackageOf(`want@npm:1.0.0`), null, 1);
    await flush();
    expect(get.mock.calls[32][0]).toBe(urlOf(`want@npm:1.0.0`));
    // the head start adds nothing once the queue is narrowed
    queue.add(`late@npm:1.0.0`, npmPackageOf(`late@npm:1.0.0`), null, 1000);
    await flush();
    expect(get).toHaveBeenCalledTimes(33);
    // a dropped download that ends starts nothing, and is not fetched
    requests.get(urlOf(`p0@npm:1.0.0`))!.resolve(Buffer.alloc(1));
    requests.get(urlOf(`want@npm:1.0.0`))!.resolve(Buffer.alloc(1));
    await flush();
    expect(get).toHaveBeenCalledTimes(33);
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`want`]);
    expect(queue.state).toEqual({fetching: 1, downloading: 0, waiting: 0});
    void outcome;
  });

  it(`keeps no slot for the largest when there is only one`, async () => {
    const {npm, ctx, requests, fetch, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 1, {fetchEarly: true});
    queue.add(`big@npm:1.0.0`, npmPackageOf(`big@npm:1.0.0`), null, 100);
    queue.add(`small@npm:1.0.0`, npmPackageOf(`small@npm:1.0.0`), null, 1);
    await flush();
    requests.get(urlOf(`small@npm:1.0.0`))!.resolve(Buffer.alloc(1));
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`small`]);
  });

  it(`orders a downloaded archive by its expected size when that is the larger (a zip, not the tarball)`, async () => {
    const {npm, ctx, fetch} = setUp();
    const queue = new FetchQueue(ctx, npm, 1);
    // (the fake's tarballs are as long as their URL: 16 bytes for a and b, 70 for the long name)
    queue.add(`b@npm:1.0.0`, npmPackageOf(`b@npm:1.0.0`), null, 30);
    queue.add(`a@npm:1.0.0`, npmPackageOf(`a@npm:1.0.0`), null, 50);
    queue.add(`a-package-with-a-longer-name@npm:1.0.0`, npmPackageOf(`a-package-with-a-longer-name@npm:1.0.0`), null, 1);
    await flush();
    queue.narrow(new Set([`a@npm:1.0.0`, `b@npm:1.0.0`, `a-package-with-a-longer-name@npm:1.0.0`]), 1);
    await flush();
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`a-package-with-a-longer-name`, `a`, `b`]);
  });

  it(`fetches after a failed download, first, so that the fetch fails with Yarn's own error`, async () => {
    const {npm, ctx, fetch, requests, fetches, urlOf} = setUp({auto: false});
    const queue = new FetchQueue(ctx, npm, 1, {fetchEarly: true});
    queue.add(`big@npm:1.0.0`, npmPackageOf(`big@npm:1.0.0`), null, 100);
    queue.add(`bad@npm:1.0.0`, npmPackageOf(`bad@npm:1.0.0`), null, 1);
    await flush();
    requests.get(urlOf(`bad@npm:1.0.0`))!.reject(new Error(`The registry appears to be down`));
    requests.get(urlOf(`big@npm:1.0.0`))!.resolve(Buffer.alloc(100));
    await flush();
    expect(queue.downloadsFailed).toBe(1);
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`bad`]);
    const outcome = queue.get(`bad@npm:1.0.0`, npmPackageOf(`bad@npm:1.0.0`), null, 1);
    fetches.get(`bad@npm:1.0.0`)![0].reject(new Error(`The registry appears to be down`));
    await expect(outcome).rejects.toThrow(`The registry appears to be down`);
    expect(queue.earlyFailed).toBe(1);
  });
});

describe(`install --delta: the head start`, () => {
  afterEach(() => {
    namesInTreeA.clear();
  });

  it(`queues B's new npm archives, and nothing else`, async () => {
    await xfs.mktempPromise(async tmp => {
      const cacheDir = npath.fromPortablePath(tmp);
      fs.writeFileSync(path.join(cacheDir, `cached.zip`), ``);
      const {get, fetch, plugins, ctx} = setUp({cached: new Set([`cached`]), cacheDir});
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
      // Yarn's fetch of each, early; an archive in the cache is not downloaded, and its fetch is a cache hit
      expect(fetch.mock.calls.map(([pkg]) => structUtils.stringifyLocator(pkg)).sort()).toEqual([`@scope/new@npm:1.0.0`, `cached@npm:1.0.0`, `moved@npm:2.0.0`, `tarball@npm:1.0.0::__archiveUrl=https%3A%2F%2Fexample.com%2Ft.tgz`]);
      expect(headStart.queue()!.startedEarly(`moved@npm:2.0.0`, null)).toBe(true);
      expect(headStart.queue()!.startedEarly(`native@npm:1.0.0`, null)).toBe(false);
      expect(typeof timings.headStartAtMs).toBe(`number`);
      expect(counts.headStartCandidates).toBe(4);
      expect(headStart.busy()).toBe(false);
      headStart.stop();
      expect(counts.headStartStarted).toBe(3);
      expect(counts.headStartFailed).toBe(0);
      expect(counts.headStartFetches).toBe(4);
      expect(typeof timings.headStartLastAtMs).toBe(`number`);
    });
  });

  it(`keeps the fetch context but skips speculative downloads for an immutable cache`, async () => {
    const {get, fetch, plugins, ctx} = setUp();
    ctx.cache.immutable = true;
    const b = entries([entry(`checked@npm:1.0.0`, {integrity: `sha512-c`})]);
    const {headStart} = start(plugins, ctx, entries([]), b);
    expect(await headStart.contextP).toBe(ctx);
    await flush();
    expect(headStart.queue()).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    headStart.stop();
  });

  it(`only downloads the archives with a lockfile integrity, which apply.ts writes straight from the tarball`, async () => {
    const {get, fetch, plugins, ctx} = setUp();
    const b = entries([
      entry(`checked@npm:1.0.0`, {checksum: `10/c`, integrity: `sha512-c`}),
      entry(`plain@npm:1.0.0`, {checksum: `10/p`}),
    ]);
    const {headStart, counts} = start(plugins, ctx, entries([]), b);
    expect(await headStart.contextP).toBe(ctx);
    await flush();
    // (the check's download is the same request: Yarn's httpUtils keeps the response by URL)
    expect([...new Set(get.mock.calls.map(([url]) => url))].sort()).toEqual([`/checked/-/checked-1.0.0.tgz`, `/plain/-/plain-1.0.0.tgz`]);
    expect(fetch.mock.calls.map(([pkg]) => pkg.name)).toEqual([`plain`]);
    // checked against its integrity instead, on a fetch slot
    expect(prepareMock.mock.calls.map(([, pkg, , expected]) => [pkg.name, expected])).toEqual([[`checked`, `sha512-c`]]);
    headStart.stop();
    expect(counts.headStartStarted).toBe(2);
    expect(counts.headStartFetches).toBe(1);
    expect(counts.headStartStores).toBe(1);
    expect(counts.headStartStoresTaken).toBe(0);
  });

  it(`fetches as many at once as leave the planner a core, within Yarn's pool, and is busy while they run`, async () => {
    const {plugins, ctx, fetch, fetches} = setUp({auto: false, taskPoolConcurrency: 8});
    // (all in the cache: fetches only)
    ctx.cache.getLocatorPath = () => npath.toPortablePath(__filename);
    const list = Array.from({length: 10}, (_, k) => entry(`p${k}@npm:1.0.0`));
    const {headStart, counts} = start(plugins, ctx, entries([]), entries(list), {cores: 4});
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(headStart.busy()).toBe(true);
    // apply.ts writes one of the three under way
    headStart.queue()!.narrow(new Set([`p0@npm:1.0.0`]), 2);
    headStart.stop();
    for (const list of fetches.values())
      for (const d of list)
        d.resolve({});
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(headStart.busy()).toBe(false);
    expect(counts.headStartFetches).toBe(3);
    expect(counts.headStartFetchesUnused).toBe(2);
  });

  it(`makes no fetch context and queues nothing when yarn.lock did not change`, async () => {
    const {get, plugins, ctx} = setUp();
    const {headStart, makeFetchContext} = start(plugins, ctx, entries([]), entries([]), {lockChanged: false});
    expect(await headStart.contextP).toBe(null);
    await flush();
    expect(makeFetchContext).not.toHaveBeenCalled();
    expect(headStart.queue()).toBe(null);
    expect(get).not.toHaveBeenCalled();
  });

  it(`makes the fetch context, and queues nothing, when no archive is new`, async () => {
    const {plugins, ctx} = setUp();
    const {headStart} = start(plugins, ctx, entries([entry(`a@npm:1.0.0`)]), entries([entry(`a@npm:1.0.0`, {checksum: `10/x`})]));
    expect(await headStart.contextP).toBe(ctx);
    await flush();
    expect(headStart.queue()).toBe(null);
  });

  it(`starts nothing when the first guards stop the run`, async () => {
    const {get, plugins, ctx} = setUp();
    const gateP = Promise.reject(new Error(`dirty`));
    gateP.catch(() => {});
    const {headStart, makeFetchContext} = start(plugins, ctx, entries([]), entries([entry(`new@npm:1.0.0`)]), {gateP});
    expect(await headStart.contextP).toBe(null);
    await flush();
    expect(makeFetchContext).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it(`queues nothing and makes no fetch context once the run stopped`, async () => {
    const {get, plugins, ctx} = setUp();
    const delta = deferred<{changedEntriesA: Map<string, LockEntry>, changedEntriesB: Map<string, LockEntry>}>();
    const {headStart, makeFetchContext, counts} = start(plugins, ctx, entries([]), entries([]), {lockDeltaP: delta.promise});
    headStart.stop();
    delta.resolve({changedEntriesA: entries([]), changedEntriesB: entries([entry(`new@npm:1.0.0`)])});
    expect(await headStart.contextP).toBe(null);
    await flush();
    expect(makeFetchContext).not.toHaveBeenCalled();
    expect(headStart.queue()).toBe(null);
    expect(get).not.toHaveBeenCalled();
    expect(counts.headStartStarted).toBe(0);
  });

  it(`queues, for a focused tree A, the names it holds first, then those a changed manifest adds`, async () => {
    const {get, plugins, ctx, urlOf} = setUp();
    namesInTreeA.add(`kept`);
    const b = entries([
      entry(`kept@npm:2.0.0`),
      entry(`added@npm:1.0.0`, {dependencies: {dep: `npm:^1.0.0`}}),
      {...entry(`dep@npm:1.1.0`), keys: [`dep@npm:^1.0.0`]},
    ]);
    const names = deferred<Set<string> | null>();
    const {counts} = start(plugins, ctx, entries([]), b, {focused: true, focusNamesP: names.promise});
    await flush();
    // the manifest walk is not done: the names tree A holds are under way
    expect(get.mock.calls.map(([url]) => url)).toEqual([urlOf(`kept@npm:2.0.0`)]);
    names.resolve(new Set([`added`, `kept`]));
    await flush();
    expect(get.mock.calls.map(([url]) => url).sort()).toEqual([urlOf(`added@npm:1.0.0`), urlOf(`dep@npm:1.1.0`), urlOf(`kept@npm:2.0.0`)].sort());
    expect(counts.headStartCandidates).toBe(3);
  });

  it(`expects the largest of A's archives of a name, and looks at the archives of the names it queues only`, async () => {
    await xfs.mktempPromise(async tmp => {
      const cacheDir = npath.fromPortablePath(tmp);
      const {get, plugins, ctx, urlOf} = setUp({cacheDir});
      for (const [file, size] of [[`x-npm_1.0.0.zip`, 10], [`x-npm_1.5.0.zip`, 500], [`y-npm_1.0.0.zip`, 100], [`gone-npm_1.0.0.zip`, 1000]] as const)
        fs.writeFileSync(path.join(cacheDir, file), Buffer.alloc(size));
      const getLocatorPath = jest.spyOn(ctx.cache, `getLocatorPath`);
      const a = entries([entry(`x@npm:1.0.0`), entry(`x@npm:1.5.0`), entry(`y@npm:1.0.0`), entry(`gone@npm:1.0.0`)]);
      const b = entries([entry(`y@npm:2.0.0`), entry(`x@npm:2.0.0`)]);
      start(plugins, ctx, a, b);
      await flush();
      expect(get.mock.calls.map(([url]) => url)).toEqual([urlOf(`x@npm:2.0.0`), urlOf(`y@npm:2.0.0`)]);
      expect(getLocatorPath.mock.calls.map(([pkg]: any) => pkg.name)).not.toContain(`gone`);
    });
  });

  it(`queues, for a focused tree A, the names it holds or a changed manifest adds, and what they depend on`, async () => {
    const {get, plugins, ctx, urlOf} = setUp();
    namesInTreeA.add(`kept`);
    const b = entries([
      entry(`kept@npm:2.0.0`, {dependencies: {dep: `npm:^1.0.0`}}),
      {...entry(`dep@npm:1.1.0`), keys: [`dep@npm:^1.0.0`]},
      entry(`added@npm:1.0.0`),
      entry(`other-product@npm:1.0.0`, {dependencies: {dep2: `npm:^1.0.0`}}),
      {...entry(`dep2@npm:1.0.0`), keys: [`dep2@npm:^1.0.0`]},
    ]);
    start(plugins, ctx, entries([]), b, {focused: true, focusNames: new Set([`added`])});
    await flush();
    expect(get.mock.calls.map(([url]) => url).sort()).toEqual([urlOf(`added@npm:1.0.0`), urlOf(`dep@npm:1.1.0`), urlOf(`kept@npm:2.0.0`)].sort());
  });

  it(`expects a new version's archive to be as large as A's, and queues the largest first`, async () => {
    await xfs.mktempPromise(async tmp => {
      const cacheDir = npath.fromPortablePath(tmp);
      const {get, plugins, ctx, urlOf} = setUp({cacheDir});
      const a = [];
      const b = [];
      // more candidates than are queued early: the largest expected are
      for (let k = 0; k < 300; k++) {
        a.push(entry(`p${k}@npm:1.0.0`));
        b.push(entry(`p${k}@npm:2.0.0`));
        fs.writeFileSync(path.join(cacheDir, `p${k}-npm_1.0.0.zip`), Buffer.alloc(k === 7 ? 5000 : k));
      }
      // no archive at A: the median
      b.push(entry(`fresh@npm:1.0.0`));
      const {counts} = start(plugins, ctx, entries(a), entries(b));
      await flush();
      expect(counts.headStartCandidates).toBe(301);
      const urls = get.mock.calls.map(([url]) => url);
      expect(urls[0]).toBe(urlOf(`p7@npm:2.0.0`));
      expect(urls[1]).toBe(urlOf(`p299@npm:2.0.0`));
      expect(urls).toContain(urlOf(`fresh@npm:1.0.0`));
      expect(urls).not.toContain(urlOf(`p0@npm:2.0.0`));
    });
  });

  it(`sends a failed fetch to a normal install: the exact path would get the same failed download`, () => {
    expect(exactPathFor(`cannot apply: could not fetch a@npm:1.0.0: The registry appears to be down`, true)).toBe(false);
    expect(exactPathFor(`cannot apply: <root>/node_modules/.bin/a: Yarn's order of a, b at B cannot be told from tree A`, true)).toBe(true);
  });
});

describe(`install --delta: what the head start reads`, () => {
  it(`follows the changed entries a seed depends on, only through changed entries`, () => {
    const b = entries([
      entry(`root@npm:2.0.0`, {dependencies: {mid: `npm:^1.0.0`, gone: `npm:^1.0.0`}}),
      {...entry(`mid@npm:1.2.0`), keys: [`mid@npm:^1.0.0`, `mid@npm:^1.1.0`], dependencies: {leaf: `npm:1.0.0`}},
      {...entry(`leaf@npm:1.0.0`), keys: [`leaf@npm:1.0.0`]},
      entry(`unrelated@npm:1.0.0`),
    ]);
    expect(reachedFrom(b, name => name === `root`).map(e => e.resolution)).toEqual([`root@npm:2.0.0`, `mid@npm:1.2.0`, `leaf@npm:1.0.0`]);
    expect(reachedFrom(b, () => false)).toEqual([]);
  });

  it(`takes the dependencies of the focused workspaces' changed manifests, as focus-recursive installs them`, async () => {
    const focusA: any = {products: [`@product/x`], classes: {[``]: `runtime`, [`x/full`]: `full`, [`x/runtime`]: `runtime`, [`other`]: `cleared`}};
    const bodies = new Map<string, Buffer>([
      [`root`, Buffer.from(JSON.stringify({dependencies: {r: `1`}, devDependencies: {rdev: `1`}}))],
      [`full`, Buffer.from(JSON.stringify({dependencies: {f: `1`}, devDependencies: {fdev: `1`}, optionalDependencies: {fopt: `1`}, peerDependencies: {fpeer: `1`}}))],
      [`runtime`, Buffer.from(JSON.stringify({dependencies: {rt: `1`}, devDependencies: {rtdev: `1`}, optionalDependencies: {rtopt: `1`}}))],
      [`other`, Buffer.from(JSON.stringify({dependencies: {o: `1`}}))],
      [`new`, Buffer.from(JSON.stringify({dependencies: {n: `1`}}))],
      [`bad`, Buffer.from(`{`)],
    ]);
    const names = await focusNamesOf(focusA, [
      {path: `package.json`, to: `root`},
      {path: `x/full/package.json`, to: `full`},
      {path: `x/runtime/package.json`, to: `runtime`},
      {path: `other/package.json`, to: `other`},
      {path: `x/new/package.json`, to: `new`},
      {path: `x/full/package.json`, to: null},
      {path: `x/runtime/package.json`, to: `bad`},
    ], id => Promise.resolve(bodies.get(id)));
    expect([...names].sort()).toEqual([`f`, `fdev`, `fopt`, `r`, `rt`, `rtopt`]);
  });

  it(`finds the npm aliases of a lockfile's dependency lines as the line pattern does`, () => {
    const viaPattern = (text: string) => {
      const out = new Map<string, Set<string>>();
      const re = /^ +"?([^"\s:]+)"?: "?npm:((?:@[^/@"\s]+\/)?[^@"\s]+)@/gm;
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        if (m[1] === m[2])
          continue;
        let l = out.get(m[2]);
        if (!l)
          out.set(m[2], l = new Set());
        l.add(m[1]);
      }
      return out;
    };
    const flat = (m: Map<string, Set<string>>) => [...m].map(([k, v]) => [k, [...v].sort()]).sort();
    const cases = [
      `  a: "npm:b@1"\n`, `  "a": npm:b@1\n`, `x  a: npm:@s/b@1\n  c: npm:c@1\n`, `  a: "npm:^1"\n  b: npm:@x/y@2 npm:z@1\n`,
      `npm:a@1\n  q: npm:r@1`, `  k:"npm:z@1"\n`, ` \n  a: npm:b@1`, `\r\n  a: npm:b@1\r\n`, `  a: x npm:b@1\n`, `\u2028  a: npm:b@1\n`,
      `  a: npm:^1 x npm:z@1\n`, `  a: npm:b@1\n  a: npm:b@1\n  c: npm:b@2\n  b: npm:b@1\n`, `  a: "npm:b@1"  d: npm:e@1\n`, `\u2029 a: npm:b@\n`,
      `"x@npm:1.0.0":\n  version: 1.0.0\n  dependencies:\n    "@a/b": "npm:@c/d@^1.0.0"\n    e: "npm:^2.0.0"\n    f: "npm:f@^1.0.0"\n    g: "npm:h@npm:1"\n`,
      ``, `npm:`, `\n\n  a: npm:b@`, `  a: npm:npm:b@1\n`, `  a: npm:@npm:b@1\n`, `  a: npm:@s/npm:b@1\n`, `  a: npm:x npm:b@1\n`, `  a: "npm:"b@1\n`,
      `  a: npm:@s@b@1\n`, `  a: npm:@/b@1\n`, `  a: npm:@s/@b@1\n`, `  a: npm:b/c@1\n`,
    ];
    for (const text of cases)
      expect(flat(npmAliasNamesOf(text))).toEqual(flat(viaPattern(text)));
    expect(flat(npmAliasNamesOf(cases[14]))).toEqual([[`@c/d`, [`@a/b`]], [`h`, [`g`]]]);
  });

  it(`finds them in linear time, whatever the text`, () => {
    // (a pattern that tries each offset of a long run with no @ takes the run's length at each: seconds)
    const t0 = Date.now();
    for (const text of [`  a: ${`npm:`.repeat(40000)}\n`, `  a: npm:@${`npm:`.repeat(40000)}\n`, `  a: ${`npm:@a`.repeat(30000)}\n`, `  a: ${`npm:x/`.repeat(30000)} npm:b@1\n`])
      expect(npmAliasNamesOf(text).size).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
