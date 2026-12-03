// `install --delta`: what a change to Yarn's own inputs between A and B means for the tree (W11).
//
// The bake records what A's Yarn, plugins and configuration made of tree A. Only files Yarn loads count
// (`.yarnrc.yml`, its `yarnPath` bundle, its `plugins:` entries and the files under .yarn/plugins they
// name); a file under `.yarn/` that Yarn never loads (a plugin's test, a dropped helper) changes nothing.
// Every check here is static and cheap (git reads and text scans, well under a second). A change is
//   - inert: it cannot change resolution, what is fetched, how the tree is linked, the build environment
//     or any file in node_modules; the delta goes ahead
//   - anything else: a core Yarn change, and a normal install runs (CORE_CHANGE; never the exact path)
// What a cheap check cannot decide falls back.

import crypto      from 'crypto';
import {parseSyml} from '@yarnpkg/parsers';

declare const NM_DELTA_TREE_HASH: string;

/**
 * The hash the builder embeds over the sources that decide the tree (hoister, node-modules linker and this
 * delta, lockfile parsing, resolvers and fetchers, archive and file writing, the build step; see the
 * builder's bundle command). Null when not built by it
 */
export const ownTreeHash = (): string | null => typeof NM_DELTA_TREE_HASH === `string` ? NM_DELTA_TREE_HASH : null;
const TREE_HASH = /nmdelta-tree:v1:[0-9a-f]{64}/;

/**
 * The reason prefix for a core Yarn change between A and B (`.yarnrc.yml`, the Yarn bundle or a plugin) that is
 * not inert: a normal install runs, never the exact path (ci.ts exactPathFor). Then `<what> (<detail>)`, where
 * `<what>` is `.yarnrc.yml`, `Yarn bundle` or `plugin <path>`
 */
export const CORE_CHANGE = `core Yarn change: `;

export type ToolingCheck = {
  /** reason for a normal install (`<what> (<detail>)`, after CORE_CHANGE), or null */
  fallback: string | null;
  /** the .yarnrc.yml packageExtensions differ (ci.ts follows them entry by entry) */
  packageExtensions: boolean;
  /** changes that cannot reach node_modules */
  inert: Array<string>;
  /** changed files under .yarn/ that Yarn never loads */
  ignored: Array<string>;
};

/**
 * No effect on resolution, fetched bytes or node_modules: network, auth and registries (the lockfile carries
 * any archive URL, the checksum fixes the bytes), cache, logs and output, commands other than install,
 * settings of other linkers, and resolution settings whose result the lockfile carries (age gates). Every other
 * setting falls back, a setting Yarn does not define included; packageExtensions is followed instead (the
 * lockfile keeps packages as published: ci.ts takes every entry a changed extension selects as changed)
 */
const INERT_SETTINGS = new Set([
  // npm: registries, scopes, auth, resolution of new ranges, audit, publish
  `npmAlwaysAuth`, `npmAuditRegistry`, `npmAuthIdent`, `npmAuthToken`, `npmMinimalAgeGate`, `npmPreapprovedPackages`,
  `npmPublishRegistry`, `npmRegistryServer`, `npmRegistries`, `npmScopes`, `npmAuditExcludePackages`,
  `npmAuditIgnoreAdvisories`, `npmPublishAccess`, `npmPublishProvenance`,
  `approvedGitRepositories`, `defaultLanguageName`, `defaultSemverRangePrefix`, `preferReuse`,
  // cache and network
  `cacheFolder`, `cacheMigrationMode`, `compressionLevel`, `enableCacheClean`, `enableGlobalCache`, `enableImmutableCache`,
  `enableMirror`, `globalFolder`, `enableNetwork`, `enableOfflineMode`, `enableStrictSsl`, `httpProxy`, `httpRetry`,
  `httpTimeout`, `httpsCaFilePath`, `httpsCertFilePath`, `httpsKeyFilePath`, `httpsProxy`, `networkConcurrency`,
  `networkSettings`, `unsafeHttpWhitelist`, `cloneConcurrency`,
  // output, telemetry, interaction
  `enableColors`, `enableHyperlinks`, `enableInlineBuilds`, `enableMessageNames`, `enableProgressBars`, `enableTelemetry`,
  `enableTimers`, `enableTips`, `logFilters`, `preferInteractive`, `preferTruncatedLines`, `progressBarStyle`,
  `telemetryInterval`, `telemetryUserId`, `lastUpdateCheck`,
  // concurrency and checks
  `buildConcurrency`, `taskPoolConcurrency`, `taskPoolMode`, `enableHardenedMode`, `enableImmutableInstalls`,
  `enableStrictSettings`, `immutablePatterns`, `ignorePath`, `rcFilename`,
  // other commands
  `changesetBaseRefs`, `changesetIgnorePatterns`, `constraintsPath`, `enableConstraintsChecks`, `deferredVersionFolder`,
  `preferDeferredVersions`, `initEditorConfig`, `initFields`, `initScope`, `patchFolder`, `enableInlineHunks`,
  `tsEnableAutoTypes`,
]);
/** Settings of other linkers: inert while nodeLinker is node-modules at A and B (a nodeLinker change falls back) */
const OTHER_LINKER_SETTINGS = new Set([
  `pnpEnableEsmLoader`, `pnpEnableInlining`, `pnpFallbackMode`, `pnpIgnorePatterns`, `pnpMode`, `pnpShebang`,
  `pnpUnpluggedFolder`, `pnpZipBackend`, `minizip`, `pnpmInstallConcurrency`, `pnpmStoreFolder`,
]);

/**
 * What in a plugin can change resolution, fetching, linking, the build environment or node_modules. Found in
 * the plugin's text (A's and B's), which is a superset of what it registers. A plugin with none of them is
 * inert: hooks that only report, validate without writing, wrap an executor, or add commands outside the
 * install
 */
const PLUGIN_FALLBACK: Array<[RegExp, string]> = [
  [/\b(?:linkers|fetchers|resolvers)\s*:/, `adds a linker, fetcher or resolver`],
  [/\b(?:reduceDependency|registerPackageExtensions)\b/, `resolution hook`],
  [/\bglobalHashGeneration\b/, `changes build hashes`],
  [/\b(?:setupScriptEnvironment|populateYarnPaths)\b/, `changes the build environment`],
  // hooks such as validateProject run before resolution and get the project: a write to it changes resolution
  [/\.(?:dependencies|devDependencies|peerDependencies|dependenciesMeta|peerDependenciesMeta|resolutions|installConfig|bin|conditions)\.(?:set|delete|clear)\(|\b(?:storedPackages|storedResolutions|storedDescriptors|originalPackages|storedChecksums|workspaces|workspacesByCwd|workspacesByIdent|resolutionAliases)\.(?:set|delete|clear|push|splice|pop|shift|unshift|sort|reverse)\(|\.manifest\.[\w$]+\s*=(?!=)|\.raw\.[\w$]+\s*=(?!=)/, `changes a project or manifest`],
  // the root install command itself (`workspaces focus-recursive`, `install`)
  [/\[\s*\[\s*["'`](?:install|workspaces)["'`]\s*(?:,\s*["'`](?:focus|focus-recursive)["'`]\s*)?\]\s*\]/, `install command`],
  [/Object\.(?:defineProperty|assign|defineProperties)\(\s*[\w$.]+\.prototype\b/, `changes a class`],
];
/** A file write near a mention of node_modules: the plugin may write into the tree */
const NEAR = 400;
const FS_WRITE = /\b(?:writeFile|writeFileSync|writeFilePromise|appendFile|appendFileSync|copyFile|copyFileSync|copyPromise|symlink|symlinkSync|symlinkPromise|link|linkSync|linkPromise|mkdir|mkdirSync|mkdirPromise|rmSync|rmdir|rmdirSync|removePromise|removeSync|unlink|unlinkSync|unlinkPromise|rename|renameSync|renamePromise|chmod|chmodSync|chmodPromise)\s*\(/;
const SHELL_WRITE = /\b(?:rm|mv|cp|ln|mkdir|touch|rsync)\s+-?/;
/** Writes to the members of a class: Yarn's reports (timers, output) are inert, any other class is not */
const PROTOTYPE_WRITE = /([\w$.]+)\.prototype\.([\w$]+)\s*=(?!=)/g;
const isReportClass = (name: string) => /Report$/.test(name);

export type PluginMatch = {why: string, index: number};

/** Every place in a plugin's text that can change the tree (the first of each kind is enough to fall back) */
export function scanPluginMatches(text: string): Array<PluginMatch> {
  const out: Array<PluginMatch> = [];
  for (const [re, why] of PLUGIN_FALLBACK)
    for (const m of text.matchAll(new RegExp(re.source, `g`)))
      out.push({why, index: m.index!});
  for (let i = text.indexOf(`node_modules`); i >= 0; i = text.indexOf(`node_modules`, i + 1)) {
    const around = text.slice(Math.max(0, i - NEAR), i + NEAR);
    if (FS_WRITE.test(around) || SHELL_WRITE.test(around))
      out.push({why: `may write into node_modules`, index: i});
  }
  for (const m of text.matchAll(PROTOTYPE_WRITE))
    if (!isReportClass(m[1]))
      out.push({why: `changes a class (${m[1]}.prototype.${m[2]})`, index: m.index!});
  return out;
}

export function scanPlugin(text: string): Array<string> {
  return [...new Set(scanPluginMatches(text).map(m => m.why))];
}

/**
 * Brackets of a JavaScript text: the index of each `{` and `(` with its closing one, skipping strings,
 * template literals, comments and regular expression literals. Null when the text does not balance
 */
function bracketsOf(text: string): Map<number, number> | null {
  const pairs = new Map<number, number>();
  const stack: Array<{ch: string, at: number}> = [];
  // a template literal's `${` opens a block whose `}` resumes the template
  const templates: Array<number> = [];
  let prevSignificant = ``;
  const regexBefore = /[(,=:[!&|?{};+\-*%<>~^]$|^$/;
  const keywordBefore = /\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/;
  let lastWordEnd = ``;
  const readTemplate = (k: number): number => {
    // k is just after a backtick or a template's closing `}`; returns the index after the closing backtick,
    // or the index of a `${` (pushed as a block)
    for (; k < text.length; k++) {
      const c = text[k];
      if (c === `\\`) {
        k++;
      } else if (c === `\``) {
        return k + 1;
      } else if (c === `$` && text[k + 1] === `{`) {
        stack.push({ch: `{`, at: k + 1});
        templates.push(stack.length);
        return -(k + 2);
      }
    }
    return text.length + 1;
  };
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (c === `"` || c === `'`) {
      for (k++; k < text.length && text[k] !== c; k++)
        if (text[k] === `\\`)
          k++;
      prevSignificant = `a`;
      continue;
    }
    if (c === `\``) {
      const r = readTemplate(k + 1);
      if (r < 0) {
        k = -r - 1;
        prevSignificant = `{`;
      } else {
        k = r - 1;
        prevSignificant = `a`;
      }
      continue;
    }
    if (c === `/` && text[k + 1] === `/`) {
      const nl = text.indexOf(`\n`, k);
      k = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === `/` && text[k + 1] === `*`) {
      const e = text.indexOf(`*/`, k + 2);
      k = e < 0 ? text.length : e + 1;
      continue;
    }
    if (c === `/` && (regexBefore.test(prevSignificant) || keywordBefore.test(lastWordEnd))) {
      let inClass = false;
      for (k++; k < text.length; k++) {
        const d = text[k];
        if (d === `\\`) {
          k++;
        } else if (d === `[`) {
          inClass = true;
        } else if (d === `]`) {
          inClass = false;
        } else if (d === `/` && !inClass) {
          break;
        } else if (d === `\n`) {
          return null;
        }
      }
      while (/[a-z]/.test(text[k + 1] ?? ``))
        k++;
      prevSignificant = `a`;
      continue;
    }
    if (c === `{` || c === `(` || c === `[`) {
      stack.push({ch: c, at: k});
    } else if (c === `}` || c === `)` || c === `]`) {
      const open = stack.pop();
      if (!open || {"}": `{`, ")": `(`, "]": `[`}[c] !== open.ch)
        return null;
      pairs.set(open.at, k);
      if (c === `}` && templates.length > 0 && templates[templates.length - 1] === stack.length + 1) {
        templates.pop();
        const r = readTemplate(k + 1);
        if (r < 0) {
          k = -r - 1;
          prevSignificant = `{`;
        } else {
          k = r - 1;
          prevSignificant = `a`;
        }
        continue;
      }
    }
    if (!/\s/.test(c)) {
      prevSignificant = c;
      if (/[\w$]/.test(c)) {
        let e = k;
        while (/[\w$]/.test(text[e + 1] ?? ``))
          e++;
        lastWordEnd = text.slice(k, e + 1);
        k = e;
        prevSignificant = `a`;
        continue;
      }
      lastWordEnd = ``;
    }
  }
  return stack.length === 0 ? pairs : null;
}

type FunctionDef = {name: string, start: number, end: number};

/** `function NAME(...) {...}` declarations with their whole text */
function functionsOf(text: string, pairs: Map<number, number>): Map<string, Array<FunctionDef>> {
  const defs = new Map<string, Array<FunctionDef>>();
  for (const m of text.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const paren = m.index! + m[0].length - 1;
    const close = pairs.get(paren);
    if (typeof close === `undefined`)
      continue;
    let b = close + 1;
    while (/\s/.test(text[b] ?? ``))
      b++;
    const end = text[b] === `{` ? pairs.get(b) : undefined;
    if (typeof end === `undefined`)
      continue;
    let l = defs.get(m[1]);
    if (!l)
      defs.set(m[1], l = []);
    l.push({name: m[1], start: m.index!, end: end + 1});
  }
  return defs;
}

/**
 * A function's text with what a minifier renames made neutral, so that two builds of the same source compare
 * equal: short names (three characters or fewer, not a well-known global) become their order of first
 * appearance, and a name of another function of the plugin becomes that function's own canonical text (by
 * hash), so a call compares by what it calls. Strings and template literals stay as written. Null when a
 * function it calls cannot be resolved (two definitions, or a cycle)
 */
const GLOBALS = new Set([`process`, `require`, `module`, `exports`, `Object`, `Array`, `JSON`, `Math`, `Promise`, `Error`, `Set`, `Map`, `String`, `Number`, `Boolean`, `Symbol`, `console`, `Buffer`, `globalThis`, `undefined`, `null`, `true`, `false`, `this`, `let`, `var`, `new`, `for`, `if`, `do`, `in`, `of`, `try`, `NaN`, `URL`, `Date`, `RegExp`]);
const TOKEN = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*|\s+|[\s\S])/g;

type Side = {text: string, defs: Map<string, Array<FunctionDef>>};

const declaredIn = (body: string, t: string) => {
  const n = t.replace(/\$/g, `\\$`);
  // `let X =`, `const X;`, `for (let X of`, `let a = 1, X = 2`, `X =>`, `catch (X)`
  if (new RegExp(`\\b(?:let|const|var)\\s+${n}\\s*(?:=(?!=)|,|;|\\s(?:of|in)\\b)|,\\s*${n}\\s*=(?!=)|(?:^|[^\\w$.])${n}\\s*=>|\\bcatch\\s*\\(\\s*${n}\\s*\\)`).test(body))
    return true;
  // a parameter: `function f(a, X)` or `(a, X) =>`
  for (const m of body.matchAll(/\bfunction\s*\*?\s*[\w$]*\s*\(([^()]*)\)|\(([^()]*)\)\s*=>/g))
    if ((m[1] ?? m[2]).split(`,`).some(x => x.trim().replace(/=.*$/, ``).trim() === t))
      return true;
  return false;
};

const no = (why: string): null => {
  if (process.env.NM_DELTA_TOOLING_DEBUG)
    process.stderr.write(`[nm-delta] riskyCodeUnchanged: ${why}\n`);
  return null;
};

function canonical(side: Side, name: string, memo: Map<string, string | null>, active: Set<string>): string | null {
  if (memo.has(name))
    return memo.get(name)!;
  const list = side.defs.get(name);
  if (!list || list.length !== 1 || active.has(name))
    return null;
  active.add(name);
  const body = side.text.slice(list[0].start, list[0].end);
  const local = new Map<string, string>();
  let out = ``;
  let prev = ``;
  for (const m of body.matchAll(TOKEN)) {
    const t = m[0];
    if (/^\s+$/.test(t))
      continue;
    if (/^[A-Za-z_$]/.test(t) && prev !== `.`) {
      if (t === name) {
        out += `@self `;
      } else if (side.defs.has(t)) {
        const c = canonical(side, t, memo, active);
        if (c === null) {
          active.delete(name);
          memo.set(name, null);
          return null;
        }
        out += `@fn:${crypto.createHash(`sha256`).update(c).digest(`hex`).slice(0, 16)} `;
      } else if (t.length <= 3 && !GLOBALS.has(t)) {
        // only names the function binds itself (parameters, its own declarations): a free one is bound
        // elsewhere in the plugin, where this cannot compare it
        if (!local.has(t) && !declaredIn(body, t)) {
          no(`${name}: free name ${t}`);
          active.delete(name);
          memo.set(name, null);
          return null;
        }
        if (!local.has(t))
          local.set(t, `$${local.size}`);
        out += `${local.get(t)} `;
      } else {
        out += `${t} `;
      }
    } else {
      out += `${t} `;
    }
    prev = t;
  }
  active.delete(name);
  memo.set(name, out);
  return out;
}

/**
 * The tree-changing places of a plugin all sit in named functions that only Yarn calls, as hooks, and those
 * hooks are the same code at A and B (with every function of the plugin they call, minifier renames aside):
 * the change is elsewhere and cannot reach them. Returns the hooks, or null when this cannot be shown
 */

export function riskyCodeUnchanged(textA: string, textB: string): Array<string> | null {
  if (textA === `` || textB === ``)
    return no(`r1`);
  const out: Array<Array<string>> = [];
  for (const text of [textA, textB]) {
    const pairs = bracketsOf(text);
    if (!pairs)
      return no(`r2`);
    const side: Side = {text, defs: functionsOf(text, pairs)};
    const roots = new Set<string>();
    for (const m of scanPluginMatches(text)) {
      let best: FunctionDef | null = null;
      for (const list of side.defs.values())
        for (const d of list)
          if (d.start <= m.index && m.index < d.end && (!best || d.end - d.start < best.end - best.start))
            best = d;
      if (!best)
        return no(`r3`);
      roots.add(best.name);
    }
    const memo = new Map<string, string | null>();
    const entries: Array<string> = [];
    for (const name of roots) {
      const d = side.defs.get(name);
      if (!d || d.length !== 1)
        return no(`r4`);
      // every reference to it outside its own body: `hookName: NAME` in a hooks object, nothing else
      const re = new RegExp(`(^|[^.\\w$])${name.replace(/\$/g, `\\$`)}(?![\\w$])`, `g`);
      const hooks: Array<string> = [];
      for (const m of text.matchAll(re)) {
        const at = m.index! + m[1].length;
        if (at >= d[0].start && at < d[0].end)
          continue;
        const hook = text.slice(Math.max(0, at - 40), at).match(/([A-Za-z_$][\w$]*)\s*:\s*$/);
        if (!hook)
          return no(`r5`);
        hooks.push(hook[1]);
      }
      if (hooks.length === 0)
        return no(`r6`);
      const c = canonical(side, name, memo, new Set());
      if (c === null)
        return no(`r7`);
      entries.push(`${hooks.sort().join(`,`)}=${c}`);
    }
    out.push(entries.sort());
  }
  if (out[0].join(`\n`) !== out[1].join(`\n`))
    return no(`r8`);
  return out[1].map(e => e.slice(0, e.indexOf(`=`)));
}

type Config = {values: Record<string, any>, plugins: Array<string>, yarnPath: string | null} | null;

const normalise = (p: string) => p.replace(/^\.\//, ``);

function parseConfig(text: Buffer | null): Config {
  if (text === null)
    return null;
  const values = parseSyml(text.toString(`utf8`)) ?? {};
  const plugins: Array<string> = [];
  for (const p of values.plugins ?? []) {
    const path = typeof p === `string` ? p : p?.path;
    if (typeof path === `string`)
      plugins.push(normalise(path));
  }
  return {values, plugins, yarnPath: typeof values.yarnPath === `string` ? normalise(values.yarnPath) : null};
}

/** Deep comparison with key order ignored */
export const stable = (v: any): string => {
  if (Array.isArray(v))
    return `[${v.map(stable).join(`,`)}]`;
  if (v && typeof v === `object`)
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(`,`)}}`;
  return JSON.stringify(v ?? null);
};

const basenameOf = (p: string) => {
  const b = p.slice(p.lastIndexOf(`/`) + 1);
  const dot = b.lastIndexOf(`.`);
  return dot > 0 ? b.slice(0, dot) : b;
};

/**
 * @param show the file at a commit, or null when it does not exist there
 * @param blobId the blob id of a file at a commit, or null
 * @param list every file under a folder at a commit
 * @param changedUnderYarn files under .yarn/releases and .yarn/plugins (and plugins registered elsewhere) that differ
 */
export function checkTooling({show, blobId, list, changedUnderYarn}: {
  show: (rev: `a` | `b`, path: string) => Buffer | null;
  blobId: (rev: `a` | `b`, path: string) => string | null;
  list: (rev: `a` | `b`, folder: string) => Array<string>;
  changedUnderYarn: Array<string>;
}): ToolingCheck {
  const res: ToolingCheck = {fallback: null, packageExtensions: false, inert: [], ignored: []};
  const fallBack = (what: string, detail: string) => {
    res.fallback = `${what} (${detail})`;
    return res;
  };
  const cfgA = parseConfig(show(`a`, `.yarnrc.yml`));
  const cfgB = parseConfig(show(`b`, `.yarnrc.yml`));
  if (cfgA === null || cfgB === null)
    return fallBack(`.yarnrc.yml`, cfgA === null ? `missing at A` : `missing at B`);

  // 1. Settings, parsed and compared key by key
  const linkerOf = (c: NonNullable<Config>) => c.values.nodeLinker ?? `pnp`;
  const nmBoth = linkerOf(cfgA) === `node-modules` && linkerOf(cfgB) === `node-modules`;
  for (const key of [...new Set([...Object.keys(cfgA.values), ...Object.keys(cfgB.values)])].sort()) {
    if (key === `plugins` || key === `yarnPath`)
      continue;
    if (stable(cfgA.values[key]) === stable(cfgB.values[key]))
      continue;
    if (key === `packageExtensions`)
      res.packageExtensions = true;
    else if (INERT_SETTINGS.has(key) || (nmBoth && OTHER_LINKER_SETTINGS.has(key)))
      res.inert.push(`.yarnrc.yml ${key}`);
    else
      return fallBack(`.yarnrc.yml`, `${key} changed`);
  }

  // 2. Bundle: the yarnPath file at A against the one at B; the same tree hash means the same tree-deciding sources
  const textCache = new Map<string, string>();
  const textOf = (rev: `a` | `b`, p: string) => {
    const k = `${rev}:${p}`;
    if (!textCache.has(k))
      textCache.set(k, show(rev, p)?.toString(`latin1`) ?? ``);
    return textCache.get(k)!;
  };
  if (cfgA.yarnPath !== cfgB.yarnPath || (cfgB.yarnPath !== null && blobId(`a`, cfgA.yarnPath!) !== blobId(`b`, cfgB.yarnPath))) {
    if (cfgA.yarnPath === null || cfgB.yarnPath === null)
      return fallBack(`Yarn bundle`, `yarnPath ${cfgA.yarnPath ?? `none`} -> ${cfgB.yarnPath ?? `none`}`);
    const hashA = textOf(`a`, cfgA.yarnPath).match(TREE_HASH)?.[0] ?? null;
    const hashB = textOf(`b`, cfgB.yarnPath).match(TREE_HASH)?.[0] ?? null;
    if (hashA === null || hashB === null)
      return fallBack(`Yarn bundle`, `changed, ${hashA === null ? `A's` : `B's`} has no tree hash`);
    if (hashA !== hashB)
      return fallBack(`Yarn bundle`, `changed its tree-deciding sources, ${hashA.slice(-12)} -> ${hashB.slice(-12)}`);
    res.inert.push(`Yarn bundle ${cfgB.yarnPath} (same tree hash ${hashB.slice(-12)})`);
  }

  // 3. Plugins: registered at A or B, and the files under .yarn/plugins they name (transitively)
  const registered = new Set([...cfgA.plugins, ...cfgB.plugins]);
  const candidates = new Set([...list(`a`, `.yarn/plugins`), ...list(`b`, `.yarn/plugins`)]);
  const loadedBy = new Map<string, Set<string>>(); // file -> the registered plugins it is loaded through
  for (const p of registered)
    loadedBy.set(p, new Set([p]));
  const bundles = ([[`a`, cfgA.yarnPath], [`b`, cfgB.yarnPath]] as Array<[`a` | `b`, string | null]>).filter(([, p]) => p !== null) as Array<[`a` | `b`, string]>;
  const changedSet = new Set(changedUnderYarn);
  for (let grew = true; grew;) {
    grew = false;
    for (const c of candidates) {
      if (loadedBy.has(c))
        continue;
      const name = basenameOf(c);
      const owners = new Set<string>();
      if (name.length >= 3)
        for (const [f, roots] of loadedBy)
          for (const rev of [`a`, `b`] as const)
            if (textOf(rev, f).includes(name))
              for (const r of roots)
                owners.add(r);
      // a bundle naming the file itself (read only for files that changed)
      if (changedSet.has(c))
        for (const [rev, p] of bundles)
          if (textOf(rev, p).includes(c))
            owners.add(`(bundle)`);
      if (owners.size > 0) {
        loadedBy.set(c, owners);
        grew = true;
      }
    }
  }

  const changedPlugins = new Map<string, Array<string>>(); // registered plugin -> its changed files
  const addChanged = (plugin: string, file: string) => {
    let l = changedPlugins.get(plugin);
    if (!l)
      changedPlugins.set(plugin, l = []);
    if (!l.includes(file))
      l.push(file);
  };
  for (const p of registered)
    if (!cfgA.plugins.includes(p) || !cfgB.plugins.includes(p) || blobId(`a`, p) !== blobId(`b`, p))
      addChanged(p, p);
  // hooks run in registration order: plugins kept but in another order count as changed
  const keptA = cfgA.plugins.filter(p => cfgB.plugins.includes(p));
  const keptB = cfgB.plugins.filter(p => cfgA.plugins.includes(p));
  if (stable(keptA) !== stable(keptB))
    for (const p of keptB)
      addChanged(p, p);
  for (const f of changedUnderYarn) {
    if (f === cfgA.yarnPath || f === cfgB.yarnPath || registered.has(f))
      continue;
    const owners = loadedBy.get(f);
    if (!owners) {
      res.ignored.push(f);
      continue;
    }
    for (const o of owners) {
      if (o === `(bundle)`)
        return fallBack(`plugin ${f}`, `changed, the Yarn bundle names it`);
      addChanged(o, f);
    }
  }
  for (const [plugin, files] of [...changedPlugins].sort()) {
    const state = !cfgA.plugins.includes(plugin) ? `added` : !cfgB.plugins.includes(plugin) ? `removed` : `changed`;
    const why = new Set<string>();
    for (const f of files)
      for (const rev of [`a`, `b`] as const)
        for (const w of scanPlugin(textOf(rev, f)))
          why.add(w);
    const what = `plugin ${plugin} ${state}${files.length > 1 || files[0] !== plugin ? ` (${files.join(`, `)})` : ``}`;
    const detail = `${state}${files.length > 1 || files[0] !== plugin ? `: ${files.join(`, `)}` : ``}`;
    if (why.size > 0) {
      // the plugin can change the tree, but maybe not through what changed (one file, hooks only Yarn calls)
      const same = files.length === 1 ? riskyCodeUnchanged(textOf(`a`, files[0]), textOf(`b`, files[0])) : null;
      if (same === null)
        return fallBack(`plugin ${plugin}`, `${detail}; ${[...why].join(`, `)}`);
      res.inert.push(`${what} (its ${same.join(`, `)} hook code, which ${[...why].join(`, `)}, is unchanged)`);
      continue;
    }
    res.inert.push(what);
  }
  return res;
}

/**
 * A .yarnrc.yml's packageExtensions in the shape the bake records them (`\0extensions`, state.ts), as
 * Configuration.getPackageExtensions builds them: per selector, its dependencies, peer dependencies and peer
 * meta, through Manifest.load; a selector with none is left out
 */
export function userPackageExtensions(values: any): Array<[string, string, Array<Array<string | boolean | number | null>>]> {
  const {Manifest, structUtils, semverUtils} = require(`@yarnpkg/core`);
  const out: Array<[string, string, Array<Array<string | boolean | number | null>>]> = [];
  for (const [key, data] of Object.entries<any>(values?.packageExtensions ?? {})) {
    const descriptor = structUtils.parseDescriptor(key, true);
    if (!semverUtils.validRange(descriptor.range))
      throw new Error(`packageExtensions: ${key} is not a semver range`);
    const m = new Manifest();
    m.load(data, {yamlCompatibilityMode: true});
    const ops: Array<Array<string | boolean | number | null>> = [];
    for (const d of m.dependencies.values())
      ops.push([`d`, structUtils.stringifyDescriptor(d)]);
    for (const d of m.peerDependencies.values())
      ops.push([`p`, structUtils.stringifyDescriptor(d)]);
    for (const [selector, meta] of m.peerDependenciesMeta)
      for (const [k, v] of Object.entries<any>(meta))
        ops.push([`m`, selector, k, v]);
    if (ops.length > 0)
      out.push([structUtils.stringifyIdent(descriptor), descriptor.range, ops]);
  }
  return out;
}
