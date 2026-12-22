// Yarn plugins a scenario can load (`plugins` in a scenario), written into the project's .yarn/plugins.

// `root-protocol`: a `root:<anything>` dependency takes the range the top-level manifests give the same name, the
// model plugin-nm's delta planner follows (RULES.md, `root:`). The range is read, as written, from `resolutions`,
// then `dependencies`, then `devDependencies`: of the workspace's product folder first when the root manifest sets
// `"rootProtocol": "products"` (the first path segment of the workspace), then of the root manifest. A root
// `resolutions` entry for that name and range replaces it. A range with no protocol gets `npm:`.
const ROOT_PROTOCOL = `module.exports = {
  name: 'delta-scenarios-root-protocol',
  factory: require => {
    const fs = require('fs');
    const path = require('path');
    const {structUtils} = require('@yarnpkg/core');
    const read = file => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    };
    const pick = (raw, name) => raw ? raw.resolutions?.[name] || raw.dependencies?.[name] || raw.devDependencies?.[name] : undefined;
    return {
      hooks: {
        reduceDependency: async (dependency, project, locator, initialDependency, {resolver, resolveOptions}) => {
          if (!dependency.range.startsWith('root:'))
            return dependency;
          const top = project.topLevelWorkspace;
          const name = structUtils.stringifyIdent(dependency);
          const product = top.manifest.raw.rootProtocol === 'products' && locator.reference.startsWith('workspace:')
            ? locator.reference.slice('workspace:'.length).split('/')[0]
            : null;
          let range = product !== null ? pick(read(path.join(top.cwd, product, 'package.json')), name) : undefined;
          range = range || pick(top.manifest.raw, name);
          const resolution = range && top.manifest.resolutions.find(({pattern}) => pattern.descriptor.fullName === name && pattern.descriptor.description === range);
          if (resolution) {
            range = resolution.reference.includes(':')
              ? resolver.bindDescriptor(structUtils.makeDescriptor(dependency, resolution.reference), top.anchoredLocator, resolveOptions).range
              : resolution.reference;
          }
          if (!range)
            throw new Error(\`root: protocol: no range for \${name} in the top-level manifests (from \${structUtils.stringifyLocator(locator)})\`);
          return structUtils.makeDescriptor(dependency, range.includes(':') ? range : \`npm:\${range}\`);
        },
      },
    };
  },
};
`;

export const TEST_PLUGINS: Record<string, string> = {
  [`root-protocol`]: ROOT_PROTOCOL,
};
