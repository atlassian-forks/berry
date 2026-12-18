// What `install --delta` prints: Yarn's own report, so a run reads like a normal install (a section per step, its
// time, and on a terminal a progress bar while packages are fetched) and a long run does not look stuck

import {Configuration, MessageName, Report, StreamReport, formatUtils} from '@yarnpkg/core';
import {npath}                                                         from '@yarnpkg/fslib';
import type {Writable}                                                 from 'stream';

export type DeltaReport = {
  info: (line: string) => void;
  warn: (line: string) => void;
  /** a `┌ name` ... `└ Completed in` section. A stop ends it with its stop line (withDeltaReport's `stopLine`), and
   * any error is thrown once the section is closed, not printed as Yarn's exception */
  step: <T>(name: string, run: () => Promise<T>) => Promise<T>;
  /** whether a step already printed this error's stop line */
  printedStop: (error: unknown) => boolean;
  /** a progress bar on a terminal outside CI (nothing otherwise): `set(done, total)` moves it, `stop` removes it */
  counter: () => {set: (done: number, total: number) => void, stop: () => void};
  duration: (ms: number) => string;
};

type Outcome<T> = {ok: true, value: T} | {ok: false, error: unknown};

async function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return {ok: true, value: await run()};
  } catch (error) {
    return {ok: false, error};
  }
}

export async function withDeltaReport<T>({cwd, stdout, stopLine}: {cwd: string, stdout: Writable, stopLine: (error: unknown) => string | null}, run: (report: DeltaReport) => Promise<T>): Promise<T> {
  // not Configuration.find: the delta runs before any configuration load, so the report takes Yarn's defaults
  // (progress bars on a terminal outside CI, colors, timers) without reading a .yarnrc.yml
  const configuration = Configuration.create(npath.toPortablePath(cwd), npath.toPortablePath(cwd));
  // every line is an info: `YN0000:` on each says nothing
  configuration.use(`<install --delta>`, {enableMessageNames: false}, configuration.startingCwd, {overwrite: true});

  const box: {outcome: Outcome<T> | null} = {outcome: null};
  await StreamReport.start({configuration, stdout, includeFooter: false, includeVersion: true}, async report => {
    const printed = new WeakSet<object>();
    const isObject = (error: unknown): error is object => typeof error === `object` && error !== null;
    const deltaReport: DeltaReport = {
      info: line => report.reportInfo(null, line),
      warn: line => report.reportWarning(MessageName.UNNAMED, line),
      step: async <S>(name: string, stepRun: () => Promise<S>) => {
        const stepBox: {outcome: Outcome<S> | null} = {outcome: null};
        await report.startTimerPromise(name, async () => {
          const outcome = await settle(stepRun);
          stepBox.outcome = outcome;
          if (!outcome.ok) {
            const line = stopLine(outcome.error);
            if (line !== null && isObject(outcome.error)) {
              report.reportInfo(null, line);
              printed.add(outcome.error);
            }
          }
        });
        const outcome = stepBox.outcome!;
        if (!outcome.ok)
          throw outcome.error;
        return outcome.value;
      },
      printedStop: error => isObject(error) && printed.has(error),
      counter: () => {
        let bar: ReturnType<typeof Report.progressViaCounter> | null = null;
        let max = 0;
        let shown: {stop: () => void} | null = null;
        return {
          set: (done, total) => {
            if (total === 0)
              return;
            if (bar === null) {
              bar = Report.progressViaCounter(total);
              max = total;
              shown = report.reportProgress(bar);
            }
            bar.set(Math.min(done, max));
          },
          stop: () => shown?.stop(),
        };
      },
      duration: ms => formatUtils.pretty(configuration, ms, formatUtils.Type.DURATION),
    };
    box.outcome = await settle(() => run(deltaReport));
  });
  // thrown here: inside the report, StreamReport.start would print it as Yarn's exception and swallow it
  const outcome = box.outcome!;
  if (!outcome.ok)
    throw outcome.error;
  return outcome.value;
}
