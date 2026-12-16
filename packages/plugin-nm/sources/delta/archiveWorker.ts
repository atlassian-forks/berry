import {BaseCommand}                                                              from '@yarnpkg/cli';
import {Filename, PortablePath, npath, ppath, xfs}                                from '@yarnpkg/fslib';
import {MessagePort, Worker, parentPort, workerData}                              from 'worker_threads';

import {FetchContext, makeFetchContext}                                           from './apply';
import type {ArchiveMessage, ArchiveOutcome, ArchiveWorkerData, DownloadData}     from './fetchQueue';
import {FetchQueue, downloadUrlOf, npmModuleOf, npmPackageOf, startArchiveWorker} from './fetchQueue';
import {StageTarball, StagedPackage, stagePackage}                                from './tarStage';

type ExtractJob = {tgz: Uint8Array, prefix: PortablePath};

class Extractors {
  private readonly workers: Array<Worker> = [];
  private readonly idle: Array<Worker> = [];
  private stopped = false;

  constructor(root: PortablePath, size: number) {
    try {
      for (let i = 0; i < size; i++) {
        const worker = startArchiveWorker({afmArchiveRoot: root, extract: true});
        worker.on(`messageerror`, () => this.stop());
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
    const worker = this.idle.pop();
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
      if (!this.stopped)
        this.idle.push(worker);
    }
  }

  stop() {
    if (this.stopped)
      return;
    this.stopped = true;
    for (const worker of this.workers)
      void worker.terminate();
  }
}

function canStage(root: PortablePath, cwd: string) {
  try {
    const modules = ppath.join(npath.toPortablePath(cwd), Filename.nodeModules);
    const cache = ppath.join(modules, `.cache` as Filename);
    const from = xfs.statSync(root);
    const to = xfs.statSync(xfs.existsSync(cache) ? cache : modules);
    return to.isDirectory() && from.dev === to.dev && from.gid === to.gid && (to.mode & 0o2000) === 0;
  } catch {
    return false;
  }
}

export async function runArchiveJobs(port: MessagePort, data: DownloadData, ctx: FetchContext, npm: any, size: number, stage?: StageTarball) {
  const {jobs, flags, permits, slots} = data;
  const send = (msg: ArchiveMessage) => port.postMessage(msg);
  const ids = new Map(jobs.map(({resolution}, i) => [resolution, i]));
  const queue = new FetchQueue(ctx, npm, size || slots, {
    fetchEarly: true,
    stage,
    budget: {permits, wake: () => send({kind: `available`})},
    // A cancelled job (-1) cannot advance to downloading or extraction.
    start: (resolution, state) => Atomics.compareExchange(flags, ids.get(resolution)!, state - 1, state) === state - 1,
  });
  const resume = () => queue.pump();
  port.on(`message`, resume);
  try {
    send({kind: `ready`, at: Date.now(), size});
    await Promise.all(jobs.map(async ({resolution, checksum, integrity, size}, i) => {
      const finish = (outcome: ArchiveOutcome) => send({kind: `result`, i, finished: Date.now(), lastDownloadAt: queue.lastDownloadAt, outcome});
      if (Atomics.load(flags, i) < 0)
        return;
      const pkg = npmPackageOf(resolution);
      if (downloadUrlOf(npm, ctx, pkg, checksum) === null)
        return finish({kind: `fallback`});

      queue.add(resolution, pkg, checksum, size, {integrity});
      let value;
      try {
        value = await queue.takeStored(resolution, pkg, checksum, size, integrity);
      } catch (error) {
        return finish({kind: `error`, message: error instanceof Error ? error.message : String(error)});
      }
      if (Atomics.load(flags, i) < 0) {
        value?.archive?.release();
        return;
      }
      if (!value)
        return finish({kind: `fallback`});
      const verified = {integrity: value.integrity, verifyMs: value.verifyMs, storeMs: value.storeMs};
      if (verified.integrity !== integrity)
        return finish({kind: `mismatch`, verified});
      if (value.staged) {
        Atomics.store(flags, i, 4);
        return finish({kind: `staged`, verified, staged: value.staged});
      }
      if (value.archive) {
        Atomics.store(flags, i, 3);
        return finish({kind: `zip`, verified, folder: ppath.dirname(value.archive.fs.getRealPath())});
      }
      return finish({kind: `fallback`});
    }));
  } finally {
    port.off(`message`, resume);
  }
}

export class NmDeltaArchiveWorkerCommand extends BaseCommand {
  static paths = [[`nm-delta`, `archive-worker`]];

  async execute() {
    const port = parentPort;
    if (!port)
      throw new Error(`Expected an archive worker`);

    const data: ArchiveWorkerData = workerData;
    const {afmArchiveRoot} = data;
    if (data.extract) {
      port.on(`message`, ({tgz, prefix}: ExtractJob) => {
        const buffer = Buffer.from(tgz.buffer, tgz.byteOffset, tgz.byteLength);
        void stagePackage(buffer, prefix, afmArchiveRoot).then(result => port.postMessage(result), () => port.postMessage(null));
      });
      return;
    }

    const {cwd, slots} = data;
    const npm = npmModuleOf(this.context.plugins);
    if (!npm)
      throw new Error(`Expected the npm plugin`);

    const size = canStage(afmArchiveRoot, cwd) ? Math.min(4, slots) : 0;
    const pool = size > 0 ? new Extractors(afmArchiveRoot, size) : null;
    try {
      const ctx = await makeFetchContext(cwd, this.context.plugins);
      if (!ctx.cache.immutable)
        await runArchiveJobs(port, data, ctx, npm, size, pool ? (tgz, prefix) => pool.run(tgz, prefix) : undefined);
    } finally {
      pool?.stop();
    }
  }
}
