// One scenario's verdict, shared by the jest suite and the standalone runner (cli.ts).
import {PortablePath} from '@yarnpkg/fslib';

import {Scenario, outcomeMismatches, runScenario} from './runner';

export type ScenarioResult = {
  id: string;
  file: string;
  targets: Array<string>;
  expect: Scenario[`expect`];
  outcome: Record<string, any>;
  mismatches: Array<string>;
  diff: Array<string>;
  diffCount: number;
  treeSize: number;
  log: Array<string>;
};

export function treeDiff(a: Array<string>, b: Array<string>) {
  const sa = new Set(a);
  const sb = new Set(b);
  return [
    ...a.filter(x => !sb.has(x)).map(x => `delta only: ${x}`),
    ...b.filter(x => !sa.has(x)).map(x => `yarn only:  ${x}`),
  ];
}

export async function checkScenario(file: string, s: Scenario, path: PortablePath, run: (...args: Array<any>) => Promise<any>): Promise<ScenarioResult> {
  const {outcome, treeDelta, treeYarn} = await runScenario(s, path, run);
  const diff = treeDiff(treeDelta, treeYarn);
  const {stdout, ...rest} = outcome;
  return {
    id: s.id,
    file,
    targets: s.targets,
    expect: s.expect,
    outcome: rest,
    mismatches: outcomeMismatches(s, outcome),
    diff: diff.slice(0, 40),
    diffCount: diff.length,
    treeSize: treeYarn.length,
    log: stdout.split(`\n`).filter(l => /stop|Stopped|Done|replay|stand in|YN0001/.test(l)).slice(0, 12),
  };
}

/** a scenario passes when --delta gives the expected outcome and Yarn's tree */
export const passed = (r: ScenarioResult) => r.mismatches.length === 0 && r.diffCount === 0;
