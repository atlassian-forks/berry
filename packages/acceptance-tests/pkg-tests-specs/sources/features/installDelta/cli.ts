// The `install --delta` scenario runner without jest, behind `yarn nm-delta scenarios` (plugin-nm, delta/scenarios.ts).
// The Yarn bundle carries it with the scenarios, RULES.md and the registry fixtures (embed.js), so it tests itself.
// Exits 1 when a scenario gives another outcome than expected or a tree that differs from Yarn's, 2 on a usage error.
import 'pkg-tests-core';

import {ChildProcess, fork}             from 'child_process';
import fs                               from 'fs';
import os                               from 'os';
import path                             from 'path';

import {ScenarioResult, checkScenario, passed} from './check';
import {coverageOf, formatCoverage, parseRulesDoc, rulesDoc} from './coverage';
import {Scenario, unsupported}          from './runner';
import {ScenarioEntry, loadScenarios}   from './scenarioFiles';

const USAGE = `yarn nm-delta scenarios [--jobs <n>] [--filter <id or target regex>] [--file <file regex>]
    [--out <results.jsonl>] [--scenarios <folder of .jsonl>] [--extra-scenarios <folder of .jsonl, added>]
    [--timeout <seconds per scenario>] [--list] [--info]
    [--yarn <another Yarn bundle>] (default: this one; the expected outcomes stay this one's)
    [--coverage] (list the RULES.md rules and sub-cases no passing scenario reached)
    [--afm-root <AFM checkout>] (runs the scenarios that load AFM's Yarn plugins)
    [--trace <package names, comma-separated>] (the planner's trace lines for them go to --out as trace)`;

type Message = {file: string, s: Scenario};
type Reply = {id: string, result?: ScenarioResult, error?: string};

function parseArgs(argv: Array<string>) {
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith(`--`))
      throw new Error(`Unexpected argument: ${a}`);
    const key = a.slice(2);
    if ([`list`, `info`, `help`, `coverage`].includes(key))
      opts[key] = true;
    else if (i + 1 < argv.length)
      opts[key] = argv[++i];
    else
      throw new Error(`Missing value for ${a}`);
  }
  return opts;
}

// Only what a scenario needs: a CI's own variables (CI, YARN_*, npm_config_*) would change how Yarn installs the
// scenario projects (immutable installs under CI, another registry or cache)
const KEEP_ENV = [`DELTA_AFM_ROOT`, `DELTA_SCENARIOS_EXTRA`, `NM_DELTA_TRACE`, `PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `OPENSSL_CONF`, `TEST_BINARY`, `SystemRoot`, `USERPROFILE`];
function workerEnv() {
  const env: Record<string, string> = {};
  for (const k of KEEP_ENV)
    if (process.env[k] !== undefined)
      env[k] = process.env[k]!;
  return env;
}

function describeFailure(r: ScenarioResult) {
  const lines = [...r.mismatches];
  if (r.diffCount > 0) {
    lines.push(`node_modules differs from Yarn's install (${r.diffCount} lines):`);
    lines.push(...r.diff.slice(0, 15).map(d => `  ${d}`));
  }
  return lines;
}

export type RunnerSelf = {
  /** the running Yarn bundle: the workers run its `nm-delta scenarios --worker`, and the scenarios test it by default */
  bundle: string;
  version: string;
};

export async function runScenarioCli(argv: Array<string>, self: RunnerSelf): Promise<number> {
  const opts = parseArgs(argv);
  if (typeof opts.trace === `string`)
    process.env.NM_DELTA_TRACE = opts.trace;
  if (typeof opts[`afm-root`] === `string`)
    process.env.DELTA_AFM_ROOT = path.resolve(opts[`afm-root`]);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const extra = typeof opts[`extra-scenarios`] === `string` ? [opts[`extra-scenarios`]] : [];
  const all = loadScenarios(typeof opts.scenarios === `string` ? path.resolve(opts.scenarios) : undefined, extra);
  if (opts.info) {
    console.log(JSON.stringify({version: self.version, scenarios: all.length}));
    return 0;
  }
  const filter = typeof opts.filter === `string` ? new RegExp(opts.filter) : null;
  const fileFilter = typeof opts.file === `string` ? new RegExp(opts.file) : null;
  const picked = all.filter(({file, s}) => (!filter || filter.test(s.id) || s.targets.some(t => filter.test(t))) && (!fileFilter || fileFilter.test(file)));
  const runnable: Array<ScenarioEntry> = [];
  const skipped: Array<[string, string]> = [];
  for (const e of picked) {
    const why = unsupported(e.s);
    if (why)
      skipped.push([e.s.id, why]);
    else
      runnable.push(e);
  }
  if (opts.list) {
    for (const {file, s} of runnable)
      console.log(`${s.id}\t${file}\t${s.targets.join(`,`)}`);
    for (const [id, why] of skipped)
      console.log(`${id}\tskipped: ${why}`);
    return 0;
  }
  const yarn = typeof opts.yarn === `string` ? path.resolve(opts.yarn) : self.bundle;
  if (!fs.existsSync(yarn)) {
    console.error(`No Yarn bundle at ${yarn}`);
    return 2;
  }
  process.env.TEST_BINARY = yarn;
  const jobs = Math.max(1, Number(opts.jobs ?? Math.min(os.cpus().length, 8)));
  const timeoutMs = Number(opts.timeout ?? 300) * 1000;
  const out = typeof opts.out === `string` ? path.resolve(opts.out) : null;
  if (out)
    fs.writeFileSync(out, ``);

  console.log(`install --delta scenarios of ${self.version}: ${runnable.length} to run, ${skipped.length} skipped, ${jobs} jobs, Yarn ${yarn}`);
  const started = Date.now();
  const queue = [...runnable];
  const failures: Array<{e: ScenarioEntry, lines: Array<string>}> = [];
  const known: Array<string> = [];
  const results: Array<ScenarioResult> = [];
  let done = 0;
  let ok = 0;

  // a scenario that errors (a command failed, a timeout: not a verdict) runs once more before it counts
  const retried: Array<string> = [];
  const record = (e: ScenarioEntry, reply: Reply) => {
    if (!reply.result && !retried.includes(e.s.id)) {
      retried.push(e.s.id);
      console.log(`retry ${e.s.id} (${e.file}): ${String(reply.error).split(`\n`).slice(0, 60).join(`\n  `)}`);
      queue.push(e);
      return;
    }
    done++;
    const r = reply.result;
    if (r)
      results.push(r);
    if (out)
      fs.appendFileSync(out, `${JSON.stringify(r ?? {id: e.s.id, file: e.file, targets: e.s.targets, expect: e.s.expect, error: reply.error})}\n`);
    if (r && passed(r) && e.s.known) {
      const lines = [`passes now: remove its "known" (${e.s.known})`];
      failures.push({e, lines});
      console.log(`FAIL ${e.s.id} (${e.file})\n  ${lines[0]}`);
      return;
    }
    if (r && passed(r)) {
      ok++;
      return;
    }
    const lines = r ? describeFailure(r) : [`error: ${reply.error}`];
    if (e.s.known) {
      known.push(e.s.id);
      console.log(`known ${e.s.id}: ${e.s.known}`);
      return;
    }
    failures.push({e, lines});
    console.log(`FAIL ${e.s.id} (${e.file}) [${e.s.targets.join(`, `)}]\n${lines.map(l => `  ${l}`).join(`\n`)}`);
  };

  const workerLoop = () => new Promise<void>(resolve => {
    let child: ChildProcess | null = null;
    let current: ScenarioEntry | null = null;
    let timer: NodeJS.Timeout | null = null;
    const spawn = () => {
      // outside any project, so the worker loads no project's .yarnrc.yml or plugins
      const c = fork(self.bundle, [`nm-delta`, `scenarios`, `--worker`], {cwd: os.tmpdir(), stdio: [`ignore`, `ignore`, `inherit`, `ipc`], env: {...workerEnv(), YARN_IGNORE_PATH: `1`}});
      child = c;
      c.on(`message`, (reply: Reply) => {
        if (c !== child || !current)
          return;
        if (timer)
          clearTimeout(timer);
        record(current!, reply);
        current = null;
        next();
      });
      c.on(`exit`, code => {
        if (c === child && current) {
          if (timer)
            clearTimeout(timer);
          record(current, {id: current.s.id, error: `worker exited (${code})`});
          current = null;
          child = null;
          next();
        }
      });
    };
    const next = () => {
      const e = queue.shift();
      if (!e) {
        child?.kill();
        resolve();
        return;
      }
      if (!child || child.exitCode !== null)
        spawn();
      current = e;
      timer = setTimeout(() => {
        const c = child;
        record(e, {id: e.s.id, error: `timed out after ${timeoutMs / 1000}s`});
        current = null;
        child = null;
        c?.kill(`SIGKILL`);
        next();
      }, timeoutMs);
      child!.send({file: e.file, s: e.s} satisfies Message);
    };
    next();
  });

  const progress = setInterval(() => console.log(`  ${done}/${runnable.length} done, ${failures.length} failed`), 30_000);
  await Promise.all(Array.from({length: Math.min(jobs, runnable.length)}, workerLoop));
  clearInterval(progress);

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`\n${ok} passed, ${failures.length} failed, ${known.length} known failures, ${skipped.length} skipped in ${secs}s`);
  if (retried.length > 0)
    console.log(`Retried after an error: ${retried.join(` `)}`);
  console.log(formatCoverage(coverageOf(parseRulesDoc(rulesDoc()), results), opts.coverage === true));
  if (failures.length > 0) {
    console.log(`Failed: ${failures.map(f => f.e.s.id).join(` `)}`);
    console.log(`Rerun one: --filter '^<id>$'. A failure is a route/stop/sub-case/rules mismatch (update the scenario's expect if the change is intended) or a node_modules difference from Yarn (always a --delta bug).`);
  }
  return failures.length > 0 ? 1 : 0;
}

/** a worker: runs the scenarios the runner sends over IPC, one at a time, until the runner goes */
export function runScenarioWorker(): Promise<number> {
  process.on(`message`, async ({file, s}: Message) => {
    let reply: Reply;
    try {
      let result: ScenarioResult | undefined;
      await makeTemporaryMonorepoEnv({}, {}, async ({path: p, run}) => {
        result = await checkScenario(file, s, p, run);
      })();
      reply = {id: s.id, result};
    } catch (error: any) {
      reply = {id: s.id, error: String(error?.stack ?? error).split(`\n`).slice(0, 120).join(`\n`)};
    }
    process.send!(reply);
  });
  return new Promise(resolve => process.on(`disconnect`, () => resolve(0)));
}
