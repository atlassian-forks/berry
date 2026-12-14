import {BaseCommand}                                   from '@yarnpkg/cli';
import {Configuration, Locator, Project, StreamReport} from '@yarnpkg/core';
import {afmScripts, scriptUtils, structUtils}          from '@yarnpkg/core';
import {npath}                                         from '@yarnpkg/fslib';
import {Command, Option, Usage, UsageError}            from 'clipanion';

// eslint-disable-next-line arca/no-default-export
export default class BinCommand extends BaseCommand {
  static paths = [
    [`bin`],
  ];

  static usage: Usage = Command.Usage({
    description: `get the path to a binary script`,
    details: `
      When used without arguments, this command will print the list of all the binaries available in the current workspace. Adding the \`-v,--verbose\` flag will cause the output to contain both the binary name and the locator of the package that provides the binary.

      When an argument is specified, this command will just print the path to the binary on the standard output and exit. Note that the reported path may be stored within a zip archive.
    `,
    examples: [[
      `List all the available binaries`,
      `$0 bin`,
    ], [
      `Print the path to a specific binary`,
      `$0 bin eslint`,
    ]],
  });

  verbose = Option.Boolean(`-v,--verbose`, false, {
    description: `Print both the binary name and the locator of the package that provides the binary`,
  });

  json = Option.Boolean(`--json`, false, {
    description: `Format the output as an NDJSON stream`,
  });

  name = Option.String({required: false});

  async execute() {
    const configuration = await Configuration.find(this.context.cwd, this.context.plugins);

    // AFM: from yarn.lock and node_modules/.yarn-state.yml, without loading the project (see afmScripts); the list
    // keeps the normal path, as the order of a package's binaries is only in the install state
    if (this.name && configuration.get(`enableAfmScriptsFastPath`)) {
      const installed = afmScripts.findInstalledWorkspace(configuration, npath.fromPortablePath(this.context.cwd));
      const binaries = installed && await afmScripts.installedBinaries(installed);
      if (installed && binaries) {
        return await this.print(configuration, installed.pkg.locator, async () => binaries);
      }
    }

    const {project, locator} = await Project.find(configuration, this.context.cwd);

    await project.restoreInstallState();

    return await this.print(configuration, locator, async () => await scriptUtils.getPackageAccessibleBinaries(locator, {project}));
  }

  private async print(configuration: Configuration, locator: Locator, getBinaries: () => Promise<scriptUtils.PackageAccessibleBinaries>) {
    if (this.name) {
      const binaries = await getBinaries();

      const binary = binaries.get(this.name);
      if (!binary)
        throw new UsageError(`Couldn't find a binary named "${this.name}" for package "${structUtils.prettyLocator(configuration, locator)}"`);

      const [/*pkg*/, binaryFile] = binary;
      this.context.stdout.write(`${binaryFile}\n`);

      return 0;
    }

    const report = await StreamReport.start({
      configuration,
      json: this.json,
      stdout: this.context.stdout,
    }, async report => {
      const binaries = await getBinaries();

      const keys = Array.from(binaries.keys());
      const maxKeyLength = keys.reduce((max, key) => Math.max(max, key.length), 0);

      for (const [name, [pkg, binaryFile]] of binaries) {
        report.reportJson({
          name,
          source: structUtils.stringifyIdent(pkg),
          path: binaryFile,
        });
      }

      if (this.verbose) {
        for (const [name, [pkg]] of binaries) {
          report.reportInfo(null, `${name.padEnd(maxKeyLength, ` `)}   ${structUtils.prettyLocator(configuration, pkg)}`);
        }
      } else {
        for (const name of binaries.keys()) {
          report.reportInfo(null, name);
        }
      }
    });

    return report.exitCode();
  }
}
