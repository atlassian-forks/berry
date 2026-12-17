// Builds the standalone `install --delta` scenario runner: one file with the runner, the mock registry, its fixture
// packages and the scenario files, so a Yarn bundle can be checked anywhere node and git are (AFM's CI, say).
//   yarn node scripts/build-delta-scenarios.js [<out>]     (default: packages/acceptance-tests/bundles/delta-scenarios.cjs)
const {build} = require(`esbuild`);
const {execFileSync} = require(`child_process`);
const crypto = require(`crypto`);
const fs = require(`fs`);
const path = require(`path`);
const zlib = require(`zlib`);

const root = path.join(__dirname, `..`);
const specs = path.join(root, `packages/acceptance-tests/pkg-tests-specs/sources/features/installDelta`);
const fixtures = path.join(root, `packages/acceptance-tests/pkg-tests-fixtures`);
const out = path.resolve(process.argv[2] ?? path.join(root, `packages/acceptance-tests/bundles/delta-scenarios.cjs`));

function walk(dir, rel = ``, files = {}) {
  for (const e of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink())
      files[r] = [`l`, fs.readlinkSync(abs)];
    else if (e.isDirectory())
      walk(abs, r, files);
    else
      files[r] = [fs.statSync(abs).mode & 0o777, fs.readFileSync(abs).toString(`base64`)];
  }
  return files;
}

const fixtureFiles = walk(path.join(fixtures, `packages`), `packages`);
const fixtureBlob = zlib.gzipSync(JSON.stringify(fixtureFiles), {level: 9}).toString(`base64`);
const fixtureHash = crypto.createHash(`sha1`).update(fixtureBlob).digest(`hex`).slice(0, 12);
const scenarioFiles = fs.readdirSync(path.join(specs, `scenarios`)).filter(f => f.endsWith(`.jsonl`)).sort()
  .map(file => ({file, text: fs.readFileSync(path.join(specs, `scenarios`, file), `utf8`)}));
let commit = `unknown`;
try {
  commit = execFileSync(`git`, [`rev-parse`, `HEAD`], {cwd: root, encoding: `utf8`}).trim();
  if (execFileSync(`git`, [`status`, `--porcelain`, `--`, `packages/plugin-nm`, specs], {cwd: root, encoding: `utf8`}).trim())
    commit += `-dirty`;
} catch {}

const fixturesModule = `
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const {npath} = require('@yarnpkg/fslib');
const dir = path.join(os.tmpdir(), 'delta-scenario-fixtures-${fixtureHash}');
if (!fs.existsSync(path.join(dir, '.complete'))) {
  const files = JSON.parse(zlib.gunzipSync(Buffer.from(${JSON.stringify(fixtureBlob)}, 'base64')).toString());
  const tmp = dir + '.' + process.pid;
  fs.rmSync(tmp, {recursive: true, force: true});
  for (const [rel, [mode, data]] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    if (mode === 'l')
      fs.symlinkSync(data, abs);
    else
      fs.writeFileSync(abs, Buffer.from(data, 'base64'), {mode});
  }
  fs.writeFileSync(path.join(tmp, '.complete'), '');
  try { fs.renameSync(tmp, dir); } catch { fs.rmSync(tmp, {recursive: true, force: true}); }
}
module.exports = npath.toPortablePath(dir);
`;

const embed = {
  name: `delta-scenarios-embed`,
  setup(b) {
    b.onResolve({filter: /^pkg-tests-fixtures$/}, () => ({path: `fixtures`, namespace: `delta-embed`}));
    b.onLoad({filter: /.*/, namespace: `delta-embed`}, () => ({contents: fixturesModule, loader: `js`, resolveDir: specs}));
    b.onLoad({filter: /installDelta[\\/]coverage\.ts$/}, args => {
      const source = fs.readFileSync(args.path, `utf8`);
      const marker = /export const embeddedRulesDoc: [^=]+= null;/;
      if (!marker.test(source))
        throw new Error(`coverage.ts: embedded marker not found`);
      const doc = fs.readFileSync(path.join(root, `packages/plugin-nm/sources/delta/RULES.md`), `utf8`);
      return {contents: source.replace(marker, () => `export const embeddedRulesDoc = ${JSON.stringify(doc)};`), loader: `ts`};
    });
    b.onLoad({filter: /installDelta[\\/]scenarioFiles\.ts$/}, args => {
      const source = fs.readFileSync(args.path, `utf8`);
      const marker = /export const embedded: [^=]+= null;/;
      if (!marker.test(source))
        throw new Error(`scenarioFiles.ts: embedded marker not found`);
      return {contents: source.replace(marker, () => `export const embedded = ${JSON.stringify(scenarioFiles)};`), loader: `ts`};
    });
  },
};

build({
  entryPoints: [path.join(specs, `cli.ts`)],
  bundle: true,
  platform: `node`,
  format: `cjs`,
  target: `node18`,
  outfile: out,
  banner: {js: `#!/usr/bin/env node\n/* eslint-disable */\n// install --delta scenario runner, built from atlassian-forks/berry ${commit}`},
  define: {__DELTA_SCENARIOS_COMMIT__: JSON.stringify(commit)},
  resolveExtensions: [`.tsx`, `.ts`, `.jsx`, `.mjs`, `.js`, `.json`],
  plugins: [embed],
  logLevel: `error`,
}).then(() => {
  const n = scenarioFiles.reduce((c, f) => c + f.text.split(`\n`).filter(l => l.trim()).length, 0);
  console.log(`${path.relative(process.cwd(), out)}: ${Math.round(fs.statSync(out).size / 1024)} KB, ${n} scenarios in ${scenarioFiles.length} files, ${Object.keys(fixtureFiles).length} fixture files, ${commit}`);
}, error => {
  console.error(error);
  process.exit(1);
});
