// Random `install --delta` scenarios over a small peer-heavy registry (development only, not in the suite):
//   node gen.js [--seed <n>] [--count <n>] [--out <folder>]   (default: seed 1, 100 scenarios, ./out)
// Run them with `yarn nm-delta scenarios --scenarios <folder>`; a tree diff is a --delta bug: minimise it and add a
// fix scenario to ../scenarios/fixes.jsonl. Route and rule mismatches are expected (every case expects `fast`).
const fs = require(`fs`);
const path = require(`path`);

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const seed = Number(opt(`seed`, `1`));
const count = Number(opt(`count`, `100`));
const out = path.resolve(opt(`out`, `out`));

// mulberry32
let st = seed >>> 0;
const rnd = () => {
  st = (st + 0x6D2B79F5) >>> 0;
  let t = st;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = l => l[Math.floor(rnd() * l.length)];

const pp = {fzp: `*`};
const registry = [
  {name: `fzp`, version: `1.0.0`}, {name: `fzp`, version: `2.0.0`}, {name: `fzp`, version: `3.0.0`},
  {name: `fzj`, version: `1.0.0`}, {name: `fzj`, version: `1.1.0`, peerDependencies: pp},
  {name: `fzj`, version: `1.2.0`, peerDependencies: pp}, {name: `fzj`, version: `2.0.0`},
  {name: `fzk`, version: `1.0.0`, dependencies: {fzj: `^1.0.0`, fzp: `1.0.0`}},
  {name: `fzt`, version: `1.0.0`, dependencies: {fzj: `^1.0.0`}, peerDependencies: pp},
  {name: `fzm`, version: `1.0.0`, dependencies: {fzt: `1.0.0`, fzp: `2.0.0`}},
  // a peer with a default: its own dependency where no parent gives the peer
  {name: `fzd`, version: `1.0.0`, dependencies: {fzp: `3.0.0`}, peerDependencies: pp},
];
const versions = {};
for (const p of registry)
  (versions[p.name] ??= []).push(p.version);
const names = Object.keys(versions);

const deps = () => {
  const d = {};
  for (const n of names)
    if (rnd() < 0.4)
      d[n] = pick(versions[n]);
  return d;
};

fs.mkdirSync(out, {recursive: true});
const lines = [];
for (let i = 0; i < count; i++) {
  const ws = {};
  const nw = 1 + Math.floor(rnd() * 4);
  for (let w = 1; w <= nw; w++)
    ws[`packages/w${w}`] = {name: `w${w}`, dependencies: deps()};
  const change = [];
  const nc = 1 + Math.floor(rnd() * 3);
  for (let c = 0; c < nc; c++) {
    const w = pick(Object.keys(ws));
    const n = pick(names);
    const file = `${w}/package.json`;
    if (n in ws[w].dependencies && rnd() < 0.3)
      change.push({op: `delete`, file, at: `dependencies.${n}`});
    else
      change.push({op: `set`, file, at: `dependencies.${n}`, value: pick(versions[n])});
  }
  if (rnd() < 0.15)
    change.push({op: `run`, args: [`set`, `resolution`, `fzj@npm:^1.0.0`, `npm:${pick([`1.1.0`, `1.2.0`])}`], phase: `afterInstall`});
  lines.push(JSON.stringify({
    id: `fz${seed}-${i}`, targets: [], trigger: `random`, registry,
    a: {root: {private: true, workspaces: [`packages/*`]}, workspaces: ws, rc: {}, files: {}},
    change, focus: null, env: {}, needs: [], expect: {route: `fast`, stop: null, rules: []},
    feasible: true, confidence: `low`, why: ``, evidence: `fuzz/gen.js --seed ${seed}`,
  }));
}
fs.writeFileSync(path.join(out, `fuzz-${seed}.jsonl`), `${lines.join(`\n`)}\n`);
console.log(`${lines.length} scenarios in ${path.join(out, `fuzz-${seed}.jsonl`)}`);
