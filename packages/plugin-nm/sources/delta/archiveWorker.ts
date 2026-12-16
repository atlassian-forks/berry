import {BaseCommand}                        from '@yarnpkg/cli';
import {Filename, PortablePath, ppath, xfs} from '@yarnpkg/fslib';
import {Worker, parentPort, workerData}     from 'worker_threads';

import {StagedPackage, stagePackage}        from './tarStage';

type ExtractJob = {tgz: Uint8Array, prefix: PortablePath};

export class ExtractionPool {
  private readonly workers: Array<Worker> = [];
  private readonly idle: Array<Worker> = [];
  private stopped = false;

  constructor(root: PortablePath, readonly size: number) {
    try {
      for (let i = 0; i < size; i++) {
        const worker = new Worker(process.argv[1], {
          argv: [`nm-delta`, `archive-worker`],
          env: {...process.env, YARN_IGNORE_PATH: `1`},
          execArgv: [],
          workerData: {afmArchiveRoot: root},
        });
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

function canStage(root: PortablePath, cwd: PortablePath) {
  const modules = ppath.join(cwd, Filename.nodeModules);
  const cache = ppath.join(modules, `.cache` as Filename);
  const from = xfs.statSync(root);
  const to = xfs.statSync(xfs.existsSync(cache) ? cache : modules);
  return to.isDirectory() && from.dev === to.dev && from.gid === to.gid && (to.mode & 0o2000) === 0;
}

export class NmDeltaArchiveWorkerCommand extends BaseCommand {
  static paths = [[`nm-delta`, `archive-worker`]];

  async execute() {
    const port = parentPort;
    if (!port)
      throw new Error(`Expected an archive worker`);

    const root: PortablePath = workerData.afmArchiveRoot;
    port.on(`message`, ({tgz, prefix}: ExtractJob) => {
      const buffer = Buffer.from(tgz.buffer, tgz.byteOffset, tgz.byteLength);
      void stagePackage(buffer, prefix, root).then(result => port.postMessage(result), () => port.postMessage(null));
    });
  }
}

export function makeExtractionPool(cwd: PortablePath, slots: number) {
  if (!process.argv[1]?.endsWith(`.cjs`))
    return null;
  try {
    const root = xfs.mktempSync();
    return canStage(root, cwd) ? new ExtractionPool(root, Math.min(4, slots)) : null;
  } catch {
    return null;
  }
}
