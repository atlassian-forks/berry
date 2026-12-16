import {BaseCommand}                                                           from '@yarnpkg/cli';
import {PortablePath, ppath, xfs}                                               from '@yarnpkg/fslib';
import {Worker, parentPort, workerData}                                         from 'worker_threads';

import {makeFetchContext}                                                      from './apply';
import {ArchiveWorkerData, FetchQueue, downloadUrlOf, npmModuleOf, npmPackageOf} from './fetchQueue';
import {StagedPackage, stagePackage}                                            from './tarStage';

type ExtractJob = {tgz: Uint8Array, prefix: PortablePath};

class Extractors {
  private readonly workers: Array<Worker> = [];
  private readonly idle: Array<Worker> = [];
  private readonly waiting: Array<(worker: Worker | null) => void> = [];
  private stopped = false;

  constructor(root: PortablePath, size: number) {
    try {
      for (let i = 0; i < size; i++) {
        const worker = new Worker(process.argv[1], {
          argv: [`nm-delta`, `archive-worker`],
          execArgv: [],
          workerData: {afmArchiveRoot: root, extract: true},
        });
        worker.on(`error`, () => this.stop());
        worker.on(`exit`, () => this.stop());
        this.workers.push(worker);
        this.idle.push(worker);
      }
    } catch {
      this.stop();
    }
  }

  async run(tgz: Buffer, prefix: PortablePath): Promise<StagedPackage | null> {
    if (this.stopped)
      return null;
    const worker = this.idle.pop() ?? await new Promise<Worker | null>(resolve => this.waiting.push(resolve));
    if (!worker || this.stopped)
      return null;

    try {
      return await new Promise<StagedPackage | null>(resolve => {
        const finish = (result: StagedPackage | null) => {
          clearTimeout(timer);
          worker.off(`exit`, fail);
          worker.off(`message`, finish);
          resolve(result);
        };
        const fail = () => {
          this.stop();
          finish(null);
        };
        const timer = setTimeout(fail, 30000);
        worker.once(`exit`, fail);
        worker.once(`message`, finish);
        try {
          // Yarn retains the download for fallback, so its buffer must stay attached.
          worker.postMessage({tgz, prefix});
        } catch {
          fail();
        }
      });
    } finally {
      if (!this.stopped) {
        const next = this.waiting.shift();
        if (next)
          next(worker);
        else
          this.idle.push(worker);
      }
    }
  }

  stop() {
    if (this.stopped)
      return;
    this.stopped = true;
    for (const resolve of this.waiting.splice(0))
      resolve(null);
    for (const worker of this.workers)
      void worker.terminate();
  }
}

function canStage(root: PortablePath, cwd: string) {
  try {
    const modules = ppath.join(cwd as PortablePath, `node_modules`);
    const cache = ppath.join(modules, `.cache`);
    const from = xfs.statSync(root);
    const to = xfs.statSync(xfs.existsSync(cache) ? cache : modules);
    return to.isDirectory() && from.dev === to.dev && from.gid === to.gid && (to.mode & 0o2000) === 0;
  } catch {
    return false;
  }
}

export class NmDeltaArchiveWorkerCommand extends BaseCommand {
  static paths = [[`nm-delta`, `archive-worker`]];

  async execute() {
    const port = parentPort;
    if (!port)
      throw new Error(`Expected an archive worker`);

    const {cwd, jobs, flags, slots, afmArchiveRoot}: ArchiveWorkerData = workerData;
    if (workerData.extract) {
      port.on(`message`, ({tgz, prefix}: ExtractJob) => {
        const data = Buffer.from(tgz.buffer, tgz.byteOffset, tgz.byteLength);
        void stagePackage(data, prefix, afmArchiveRoot).then(result => port.postMessage(result), () => port.postMessage(null));
      });
      return;
    }

    const npm = npmModuleOf(this.context.plugins);
    if (!npm)
      throw new Error(`Expected the npm plugin`);

    const ctx = await makeFetchContext(cwd, this.context.plugins);
    const size = !ctx.cache.immutable && canStage(afmArchiveRoot, cwd) ? Math.min(4, slots) : 0;
    const pool = size > 0 ? new Extractors(afmArchiveRoot, size) : null;
    const ids = new Map(jobs.map(({resolution}, i) => [resolution, i]));
    const queue = new FetchQueue(ctx, npm, slots, {
      fetchEarly: true,
      onProgress: (resolution, state) => Atomics.store(flags, ids.get(resolution)!, state),
      stage: pool ? (tgz, prefix) => pool.run(tgz, prefix) : undefined,
    });

    try {
      port.postMessage({ready: Date.now(), size});
      await Promise.all(jobs.map(async ({resolution, checksum, integrity, size}, i) => {
        const pkg = npmPackageOf(resolution);
        const finish = (result = {}) => port.postMessage({i, finished: Date.now(), lastDownloadAt: queue.lastDownloadAt, ...result});
        if (downloadUrlOf(npm, ctx, pkg, checksum) === null)
          return finish();

        queue.add(resolution, pkg, checksum, size, {integrity});
        const value = await queue.takeStored(resolution, pkg, checksum, size, integrity).catch(() => null);
        const folder = value?.staged?.folder ?? (value?.archive ? ppath.dirname(value.archive.fs.getRealPath()) : null);
        if (folder)
          Atomics.store(flags, i, value?.staged ? 4 : 3);

        const prepared = value && {integrity: value.integrity, verifyMs: value.verifyMs, storeMs: value.storeMs, staged: value.staged, error: null};
        finish({prepared, folder});
      }));
    } finally {
      pool?.stop();
    }
  }
}
