// `yarn nm-delta scenarios [options]`: the `install --delta` scenario suite, run against this Yarn bundle. The runner,
// the scenarios and their registry fixtures come from acceptance-tests (installDelta) and load only when it runs.
import {BaseCommand}  from '@yarnpkg/cli';
import {YarnVersion}  from '@yarnpkg/core';
import {npath}        from '@yarnpkg/fslib';
import {Option}       from 'clipanion';

export class NmDeltaScenariosCommand extends BaseCommand {
  static paths = [[`nm-delta`, `scenarios`]];

  args = Option.Proxy();

  async execute() {
    const runner = await import(`../../../acceptance-tests/pkg-tests-specs/sources/features/installDelta/cli`);
    if (this.args[0] === `--worker`)
      return await runner.runScenarioWorker();
    return await runner.runScenarioCli(this.args, {bundle: npath.resolve(process.argv[1]), version: YarnVersion ?? `unknown`});
  }
}
