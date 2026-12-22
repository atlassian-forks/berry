// git, as the planner runs it: no user diff drivers, every read side by side

import {spawnSync, spawn} from 'child_process';

/** The environment for every git call: no optional locks, and none of the variables that change what a diff
 * prints or what a pathspec matches (an external diff tool or literal pathspecs would hide changes) */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {...process.env, GIT_OPTIONAL_LOCKS: `0`};
  for (const name of [`GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`])
    delete env[name];
  return env;
}

/** Diff options that make git print its own text diff whatever the repository's attributes or settings say */
export const RAW_DIFF = [`--no-ext-diff`, `--no-textconv`, `--text`, `--no-color`];

export function git(cwd: string, args: Array<string>, input?: string) {
  const res = spawnSync(`git`, args, {cwd, input, maxBuffer: 1 << 30, env: gitEnv()});
  if (res.status !== 0)
    throw new Error(`git ${args.join(` `)} failed: ${res.stderr.toString()}`);
  return res.stdout as Buffer;
}

/** `git` without blocking: the reads of A and B run side by side. A rejection nobody awaits (a guard
 * stopped the run first) is not reported */
export function gitAsync(cwd: string, args: Array<string>, input?: string, okCodes: Array<number> = [0]): Promise<Buffer> {
  const p = new Promise<Buffer>((resolve, reject) => {
    const child = spawn(`git`, args, {cwd, env: gitEnv(), stdio: [input === undefined ? `ignore` : `pipe`, `pipe`, `pipe`]});
    const out: Array<Buffer> = [];
    const err: Array<Buffer> = [];
    child.stdout!.on(`data`, (d: Buffer) => out.push(d));
    child.stderr!.on(`data`, (d: Buffer) => err.push(d));
    child.on(`error`, reject);
    child.on(`close`, code => {
      if (code !== null && okCodes.includes(code))
        resolve(Buffer.concat(out));
      else
        reject(new Error(`git ${args.join(` `)} failed: ${Buffer.concat(err).toString()}`));
    });
    if (input !== undefined)
      child.stdin!.end(input);
  });
  p.catch(() => {});
  return p;
}

/** One `git cat-file --batch` that reads objects as they are asked for (answers come in order) until `end`; a read
 * it cannot answer (a missing object, git gone) gives null */
export function batchReader(cwd: string) {
  const child = spawn(`git`, [`cat-file`, `--batch`], {cwd, env: gitEnv(), stdio: [`pipe`, `pipe`, `ignore`]});
  const waiting: Array<(body: Buffer | null) => void> = [];
  let failed = false;
  const fail = () => {
    failed = true;
    for (const w of waiting.splice(0)) {
      w(null);
    }
  };
  child.on(`error`, fail);
  child.on(`close`, fail);
  child.stdin!.on(`error`, fail);
  let pending: Buffer = Buffer.alloc(0);
  child.stdout!.on(`data`, (d: Buffer) => {
    pending = pending.length === 0 ? d : Buffer.concat([pending, d]);
    for (;;) {
      const nl = pending.indexOf(10);
      if (nl < 0)
        return;
      // `<id> <type> <size>`, else `<spec> missing` (or `ambiguous`)
      const header = pending.toString(`utf8`, 0, nl).split(` `);
      if (header.length !== 3) {
        pending = pending.subarray(nl + 1);
        waiting.shift()?.(null);
        continue;
      }
      const size = Number(header[2]);
      if (pending.length < nl + 1 + size + 1)
        return;
      const body = Buffer.from(pending.subarray(nl + 1, nl + 1 + size));
      pending = pending.subarray(nl + 2 + size);
      waiting.shift()?.(body);
    }
  });
  return {
    read: (spec: string) => new Promise<Buffer | null>(resolve => {
      if (failed) {
        resolve(null);
        return;
      }
      waiting.push(resolve);
      child.stdin!.write(`${spec}\n`);
    }),
    end: () => {
      child.stdin!.end();
    },
  };
}

/** How many git readers work side by side: a cold pack (a CI runner's image) is read at the disk's latency, so more
 * readers in flight cut the wait; on a warm one they cost nothing measurable (NM_DELTA_CAT_PROCS, for measurements) */
export const GIT_READERS = Math.max(1, Number(process.env.NM_DELTA_CAT_PROCS ?? 16) || 16);

/** `git cat-file --batch` over specs, split across up to GIT_READERS processes; one Buffer (or null when missing) per spec */
export async function catFiles(cwd: string, specs: Array<string>): Promise<Array<Buffer | null>> {
  if (specs.length === 0)
    return [];
  const parts = Math.min(GIT_READERS, Math.ceil(specs.length / 64));
  const size = Math.ceil(specs.length / parts);
  const chunks: Array<Array<string>> = [];
  for (let k = 0; k < specs.length; k += size)
    chunks.push(specs.slice(k, k + size));
  const outs = await Promise.all(chunks.map(c => gitAsync(cwd, [`cat-file`, `--batch`], `${c.join(`\n`)}\n`)));
  const res: Array<Buffer | null> = [];
  for (let k = 0; k < chunks.length; k++) {
    const out = outs[k];
    let pos = 0;
    for (let j = 0; j < chunks[k].length; j++) {
      const nl = out.indexOf(10, pos);
      const header = out.toString(`utf8`, pos, nl);
      pos = nl + 1;
      if (header.endsWith(` missing`)) {
        res.push(null);
        continue;
      }
      const size = Number(header.split(` `)[2]);
      res.push(out.subarray(pos, pos + size));
      pos += size + 1;
    }
  }
  return res;
}
