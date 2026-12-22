// What every planner stage can read: runInstallDelta's arguments and the result, counters and timings it fills
import type {DeltaReport} from '../report';
import {newSink}          from '../rules';

import type {DeltaResult}  from './common';

export type BaseContext = {
  cwd: string;
  rev?: string;
  stdout: NodeJS.WritableStream;
  jsonOut?: string;
  statePath?: string;
  apply: boolean;
  plugins?: any;
  cli?: any;
  t: Record<string, number>;
  timings: Record<string, number>;
  counts: Record<string, number>;
  lap: (name: string) => void;
  /** what the run prints (report.ts) */
  report: DeltaReport;
  result: DeltaResult;
  placementHits: Map<string, ReturnType<typeof newSink>>;
  yarnEnv: Record<string, string | undefined>;
  /** work a stage hands over to finish in the background (apply.ts's removal of the folders that went): awaited
   * before the run returns, whatever happened */
  cleanups: Array<Promise<void>>;
  /** work started early that a run no longer needs once it applies or stops (headStart.ts's downloads,
   * readChanges's blob reader): called when the run returns, whatever happened */
  stops: Array<() => void>;
  /** called once, before the first write (ci.ts marks the tree while it is between two installs) */
  beforeWrite?: () => void;
};

/** the base names a stage reads */
export type Base<K extends keyof BaseContext> = Pick<BaseContext, K>;

/** the names a stage reads of what an earlier stage returned */
export type From<F extends (...args: any) => any, K extends keyof Awaited<ReturnType<F>>> = Pick<Awaited<ReturnType<F>>, K>;
