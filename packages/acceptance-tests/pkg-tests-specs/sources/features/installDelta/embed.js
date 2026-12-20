// esbuild plugin of the Yarn bundle build (yarnpkg-cli's `@yarnpkg/builder.esbuildPlugins`). It turns plugin-nm's
// import of the scenario runner (cli.ts) into one gzipped chunk: the runner, the mock registry, its fixtures, the
// scenario files and RULES.md, built like a Yarn plugin (Yarn's own libraries come from the bundle). The chunk is a
// string until `yarn nm-delta scenarios` runs, so other commands neither compile nor evaluate it.
const crypto = require(`crypto`);
const fs = require(`fs`);
const path = require(`path`);
const zlib = require(`zlib`);

const specs = __dirname;
const acceptance = path.join(specs, `../../../..`);
const rulesPath = path.join(acceptance, `../plugin-nm/sources/delta/RULES.md`);
const cliSources = path.join(acceptance, `../yarnpkg-cli/sources`);

// what the chunk takes from the bundle instead of carrying its own copy
const SHARED = [`@yarnpkg/*`, `clipanion`, `semver`, `typanion`];
const isShared = name => /^(@yarnpkg\/[^/]+|clipanion|semver|typanion)$/.test(name);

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

function fixturesModule() {
  const files = walk(path.join(acceptance, `pkg-tests-fixtures/packages`), `packages`);
  const hash = crypto.createHash(`sha1`).update(JSON.stringify(files)).digest(`hex`).slice(0, 12);
  return `
const fs = require('fs'), os = require('os'), path = require('path');
const {npath} = require('@yarnpkg/fslib');
const dir = path.join(os.tmpdir(), 'delta-scenario-fixtures-${hash}');
if (!fs.existsSync(path.join(dir, '.complete'))) {
  const files = ${JSON.stringify(files)};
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
}

function replaceMarker(file, marker, value) {
  const source = fs.readFileSync(file, `utf8`);
  if (!marker.test(source))
    throw new Error(`${path.basename(file)}: embedded marker not found`);
  return {contents: source.replace(marker, () => value), loader: `ts`};
}

// the chunk's own build: the data the runner reads from the repository otherwise
const data = {
  name: `delta-scenarios-data`,
  setup(build) {
    // the mock registry's HTTPS and provenance checks, which no scenario uses
    build.onResolve({filter: /^(pem|sigstore)$/}, args => ({path: args.path, namespace: `delta-unused`}));
    build.onLoad({filter: /.*/, namespace: `delta-unused`}, args => ({contents: `module.exports = new Proxy({}, {get: (_, k) => { if (typeof k === 'symbol' || k === '__esModule') return undefined; throw new Error(${JSON.stringify(`${args.path} is not in yarn nm-delta scenarios`)} + ' (' + String(k) + ')'); }});`, loader: `js`}));
    build.onResolve({filter: /^pkg-tests-fixtures$/}, () => ({path: `fixtures`, namespace: `delta-fixtures`}));
    build.onLoad({filter: /.*/, namespace: `delta-fixtures`}, () => ({contents: fixturesModule(), loader: `js`, resolveDir: specs}));
    build.onLoad({filter: /installDelta[\\/]coverage\.ts$/}, args => {
      return replaceMarker(args.path, /export const embeddedRulesDoc: [^=]+= null;/, `export const embeddedRulesDoc: string = ${JSON.stringify(fs.readFileSync(rulesPath, `utf8`))};`);
    });
    build.onLoad({filter: /installDelta[\\/]scenarioFiles\.ts$/}, args => {
      const dir = path.join(specs, `scenarios`);
      const files = fs.readdirSync(dir).filter(f => f.endsWith(`.jsonl`)).sort().map(file => ({file, text: fs.readFileSync(path.join(dir, file), `utf8`)}));
      return replaceMarker(args.path, /export const embedded: [^=]+= null;/, `export const embedded: Array<{file: string, text: string}> = ${JSON.stringify(files)};`);
    });
  },
};

async function chunkModule(build) {
  const res = await build.esbuild.build({
    entryPoints: [path.join(specs, `cli.ts`)],
    bundle: true,
    platform: `node`,
    format: `cjs`,
    target: build.initialOptions.target,
    minify: build.initialOptions.minify,
    resolveExtensions: build.initialOptions.resolveExtensions,
    external: SHARED,
    plugins: [data],
    write: false,
    metafile: true,
    logLevel: `silent`,
  });
  const libs = [...new Set(Object.values(res.metafile.inputs).flatMap(i => i.imports)
    .filter(i => i.external && isShared(i.path)).map(i => i.path))].sort();
  const blob = zlib.gzipSync(res.outputFiles[0].contents, {level: 9}).toString(`base64`);
  return `
import vm from 'vm';
import zlib from 'zlib';
${libs.map((l, i) => `import * as lib${i} from ${JSON.stringify(l)};`).join(`\n`)}
const libs = new Map([${libs.map((l, i) => `[${JSON.stringify(l)}, lib${i}]`).join(`, `)}]);
const req = Object.assign(name => libs.has(name) ? libs.get(name) : require(name), {resolve: require.resolve});
const code = zlib.gunzipSync(Buffer.from(${JSON.stringify(blob)}, 'base64')).toString();
const chunk = {exports: {}};
vm.runInThisContext('(function (exports, require, module, __filename, __dirname) {' + code + '\\n})', {filename: 'nm-delta-scenarios.js'})(chunk.exports, req, chunk, __filename, __dirname);
export const runScenarioCli = chunk.exports.runScenarioCli;
export const runScenarioWorker = chunk.exports.runScenarioWorker;
`;
}

module.exports = {
  name: `delta-scenarios-embed`,
  setup(build) {
    build.onResolve({filter: /installDelta[\\/]cli$/}, () => ({path: `runner`, namespace: `delta-scenarios`}));
    build.onLoad({filter: /.*/, namespace: `delta-scenarios`}, async () => ({contents: await chunkModule(build), loader: `js`, resolveDir: cliSources}));
  },
};
