import {Plugin, SettingsType}            from '@yarnpkg/core';

import {WorkspacesFocusRecursiveCommand} from './commands/focusRecursive';
import type {FocusRecursiveHooks}        from './commands/focusRecursive';
import WorkspacesFocusCommand            from './commands/focus';
import WorkspacesForeachCommand          from './commands/foreach';
import * as focusRecursiveUtils          from './focusRecursive';

export {WorkspacesFocusCommand};
export {WorkspacesFocusRecursiveCommand};
export {applyFocusClass} from './commands/focusRecursive';
export {WorkspacesForeachCommand};
export {focusRecursiveUtils};
export type Hooks = FocusRecursiveHooks;

declare module '@yarnpkg/core' {
  interface ConfigurationValueMap {
    focusRecursiveAlwaysInclude: Array<string>;
  }
}

const plugin: Plugin<Hooks> = {
  configuration: {
    focusRecursiveAlwaysInclude: {
      description: `Workspaces (package names) \`workspaces focus-recursive\` installs along with the products it is given`,
      type: SettingsType.STRING,
      isArray: true,
      default: [],
    },
  },
  commands: [
    WorkspacesFocusCommand,
    WorkspacesFocusRecursiveCommand,
    WorkspacesForeachCommand,
  ],
};

// eslint-disable-next-line arca/no-default-export
export default plugin;
