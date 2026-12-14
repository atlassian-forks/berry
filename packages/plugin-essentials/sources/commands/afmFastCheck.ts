import {BaseCommand}                                     from '@yarnpkg/cli';
import {Configuration, Project, afmScripts, scriptUtils} from '@yarnpkg/core';
import {structUtils}                                     from '@yarnpkg/core';
import {npath, ppath, PortablePath}                      from '@yarnpkg/fslib';
import {parseSyml}                                       from '@yarnpkg/parsers';
import {Command, Option}                                 from 'clipanion';
import fs                                                from 'fs';

// TEST ONLY (afm/fast-yarn-commands-test): getPackageAccessibleBinaries vs afmScripts.installedBinaries, every workspace
// eslint-disable-next-line arca/no-default-export
export default class AfmFastCheckCommand extends BaseCommand {
  static paths = [[`afm-fast-check`]];
  static usage = Command.Usage({description: `test only`});

  sub = Option.String(`--sub`, `src`);
  limit = Option.String(`--limit`, `0`);
  yml = Option.Array(`--yml`);

  async execute() {
    if (this.yml) {
      for (const file of this.yml) {
        const text = fs.readFileSync(file, `utf8`);
        let t = Date.now();
        const scanned = null;
        const scanMs = Date.now() - t;
        t = Date.now();
        const parsed = parseSyml(text);
        const parseMs = Date.now() - t;
        for (const [key, value] of Object.entries<any>(parsed))
          if (key !== `__metadata`)
            delete value.bin;
        const same = scanned !== null && JSON.stringify(scanned) === JSON.stringify(parsed);
        this.context.stdout.write(`${same ? `SAME` : scanned === null ? `NULL` : `DIFF`} ${Object.keys(parsed).length} scan=${scanMs}ms parse=${parseMs}ms ${file}\n`);
      }
      return 0;
    }

    const configuration = await Configuration.find(this.context.cwd, this.context.plugins);
    const {project} = await Project.find(configuration, this.context.cwd);
    await project.restoreInstallState();

    const limit = Number(this.limit);
    const out = {workspaces: 0, cases: 0, same: 0, diffs: [] as Array<any>, notInstalled: 0, fallbacks: {} as Record<string, number>, fallbackSamples: {} as Record<string, string>, stockErrors: {} as Record<string, number>, locatorOnlyDiffs: 0, bins: 0};
    const ser = (bins: scriptUtils.PackageAccessibleBinaries) => [...bins].map(([name, [locator, p, isNode]]) => `${name}\t${structUtils.stringifyIdent(locator)}\t${p}\t${isNode}`);
    const serLoc = (bins: scriptUtils.PackageAccessibleBinaries) => [...bins].map(([name, [locator]]) => `${name}\t${structUtils.stringifyLocator(locator)}`);

    for (const workspace of project.workspaces) {
      if (limit && out.workspaces >= limit)
        break;
      out.workspaces++;

      for (const start of [workspace.cwd, ppath.join(workspace.cwd, this.sub as PortablePath)]) {
        out.cases++;
        (configuration as any).startingCwd = start;

        let stock: scriptUtils.PackageAccessibleBinaries | null = null;
        let stockError: string | null = null;
        try {
          stock = await scriptUtils.getPackageAccessibleBinaries(workspace.anchoredLocator, {project});
        } catch (error) {
          stockError = String(error.message).slice(0, 120);
        }

        const installed = afmScripts.findInstalledWorkspace(configuration, npath.fromPortablePath(start));
        if (installed === null) {
          out.notInstalled++;
          continue;
        }
        if (installed.pkg.locator.locatorHash !== workspace.anchoredLocator.locatorHash) {
          out.diffs.push({workspace: workspace.relativeCwd, start, kind: `locator`, fast: structUtils.stringifyLocator(installed.pkg.locator)});
          continue;
        }

        let reason = ``;
        const fast = await afmScripts.installedBinaries(installed, {onFallback: r => reason = r});
        if (fast === null) {
          const key = reason.replace(/\/[^\s:]+/g, `<path>`).replace(/@(npm|virtual|patch|link|workspace):[^\s,]+/g, `@<ref>`).slice(0, 100);
          out.fallbacks[key] = (out.fallbacks[key] ?? 0) + 1;
          out.fallbackSamples[key] ??= `${workspace.relativeCwd}: ${reason}`;
          if (stockError)
            out.stockErrors[stockError] = (out.stockErrors[stockError] ?? 0) + 1;
          continue;
        }

        if (stockError !== null) {
          out.diffs.push({workspace: workspace.relativeCwd, start, kind: `stock-error`, stockError});
          continue;
        }

        const a = ser(stock!), b = ser(fast);
        out.bins += a.length;
        if (JSON.stringify(a) === JSON.stringify(b)) {
          out.same++;
          if (JSON.stringify(serLoc(stock!)) !== JSON.stringify(serLoc(fast)))
            out.locatorOnlyDiffs++;
        } else {
          const onlyStock = a.filter(x => !b.includes(x)), onlyFast = b.filter(x => !a.includes(x));
          out.diffs.push({workspace: workspace.relativeCwd, start, kind: onlyStock.length || onlyFast.length ? `content` : `order`, onlyStock: onlyStock.slice(0, 5), onlyFast: onlyFast.slice(0, 5)});
        }
      }
    }

    this.context.stdout.write(`${JSON.stringify({...out, diffs: out.diffs.slice(0, 200), diffCount: out.diffs.length}, null, 1)}\n`);
  }
}
