import {Hooks, Plugin, SettingsType}        from '@yarnpkg/core';
import {xfs}                                from '@yarnpkg/fslib';
import {NodeModulesHoistingLimits}          from '@yarnpkg/nm';
import {workerData}                         from 'worker_threads';

import {NodeModulesLinker, NodeModulesMode} from './NodeModulesLinker';
import {getDirCloneStore}                   from './NodeModulesLinker';
import {getGlobalHardlinksStore}            from './NodeModulesLinker';
import {isNodeModulesUpToDate}              from './NodeModulesLinker';
import {PnpLooseLinker}                     from './PnpLooseLinker';
import {NmDeltaArchiveWorkerCommand}        from './delta/archiveWorker';
import {NmDeltaBakeCommand}                 from './delta/commands';
import {NmDeltaScenariosCommand}            from './delta/scenarios';

export {NodeModulesLinker};
export {runInstallDelta} from './delta/ci';
export {NodeModulesMode};
export {PnpLooseLinker};

declare module '@yarnpkg/core' {
  interface ConfigurationValueMap {
    deltaVersion: string | null;
    nmDeltaDirectExtract: boolean;
    nmDirClone: boolean;
    nmHoistingLimits: NodeModulesHoistingLimits;
    nmMode: NodeModulesMode;
    nmSelfReferences: boolean;
  }
}

const plugin: Plugin<Hooks> = {
  hooks: {
    cleanGlobalArtifacts: async configuration => {
      const globalHardlinksDirectory = getGlobalHardlinksStore(configuration);
      await xfs.removePromise(globalHardlinksDirectory);
      await xfs.removePromise(getDirCloneStore(configuration));
    },
    isInstallUpToDate: async (upToDate, project) => {
      if (upToDate === false || project.configuration.get(`nodeLinker`) !== `node-modules`)
        return upToDate;

      return await isNodeModulesUpToDate(project);
    },
  },
  configuration: {
    deltaVersion: {
      description: `The version of what Yarn writes to \`node_modules\`, for \`install --delta\`. \`nm-delta bake\` records it, and \`install --delta\` runs a normal install when the project's \`.yarnrc.yml\` holds another value. Bump it with any change to Yarn, its plugins or its settings that changes what an install writes.`,
      type: SettingsType.STRING,
      default: null,
    },
    nmDeltaDirectExtract: {
      description: `If true, \`install --delta\` writes the npm packages it downloads that have no lockfile checksum (such as platform-specific packages) straight from the tarball into \`node_modules\`, without writing them to the cache. Packages with a lockfile checksum still go through the cache, which checks them.`,
      type: SettingsType.BOOLEAN,
      default: false,
    },
    nmDirClone: {
      description: `On macOS, extract each package once into the global folder and clone it into \`node_modules\` as a whole directory with \`clonefile(2)\`, instead of writing it file by file. Applies to the \`classic\` and \`hardlinks-local\` modes, and falls back to copying when the volume cannot clone.`,
      type: SettingsType.BOOLEAN,
      default: true,
    },
    nmHoistingLimits: {
      description: `Prevents packages to be hoisted past specific levels`,
      type: SettingsType.STRING,
      values: [
        NodeModulesHoistingLimits.WORKSPACES,
        NodeModulesHoistingLimits.DEPENDENCIES,
        NodeModulesHoistingLimits.NONE,
      ],
      default: NodeModulesHoistingLimits.NONE,
    },
    nmMode: {
      description: `Defines in which measure Yarn must use hardlinks and symlinks when generated \`node_modules\` directories.`,
      type: SettingsType.STRING,
      values: [
        NodeModulesMode.CLASSIC,
        NodeModulesMode.HARDLINKS_LOCAL,
        NodeModulesMode.HARDLINKS_GLOBAL,
      ],
      default: NodeModulesMode.CLASSIC,
    },
    nmSelfReferences: {
      description: `Defines whether the linker should generate self-referencing symlinks for workspaces.`,
      type: SettingsType.BOOLEAN,
      default: true,
    },
  },
  linkers: [
    NodeModulesLinker,
    PnpLooseLinker,
  ],
  commands: [
    NmDeltaBakeCommand,
    NmDeltaScenariosCommand,
    ...(workerData?.afmArchiveRoot ? [NmDeltaArchiveWorkerCommand] : []),
  ],
};

// eslint-disable-next-line arca/no-default-export
export default plugin;
