import '@yarnpkg/cli/polyfills';
import {npath, ppath}           from '@yarnpkg/fslib';

import {runExit}                from './lib';
import {getPluginConfiguration} from './tools/getPluginConfiguration';

const {workerData, isMainThread, parentPort} = require('node:worker_threads');
if (!isMainThread && workerData?.afmArchiveQueue === true) {
  const plugins = getPluginConfiguration();
  require('@yarnpkg/plugin-nm').runArchiveWorker(plugins).catch((err: Error) => {
    parentPort.postMessage({failed: true, type: err.name});
  });
} else {
  runExit(process.argv.slice(2), {
    cwd: ppath.cwd(),
    selfPath: npath.toPortablePath(npath.resolve(process.argv[1])),
    pluginConfiguration: getPluginConfiguration(),
  });
}
