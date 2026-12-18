import {Manifest, structUtils}                                                              from '@yarnpkg/core';

import {applyFocusClass}                                                                    from '../sources/commands/focusRecursive';
import {focusView, isSingletonManifest, selectFocus, recursiveChildren, singletonReference} from '../sources/focusRecursive';
import type {FocusClass}                                                                    from '../sources/focusRecursive';

// what Yarn reads from a manifest, peer dependencies aside (the command clears those on every workspace)
const readByYarn = (m: Manifest) => ({
  dependencies: [...m.dependencies.values()].map(d => structUtils.stringifyDescriptor(d)).sort(),
  devDependencies: [...m.devDependencies.values()].map(d => structUtils.stringifyDescriptor(d)).sort(),
  dependenciesMeta: [...m.dependenciesMeta.keys()].sort(),
  scripts: [...m.scripts.keys()].sort(),
  selfReferences: m.installConfig?.selfReferences,
});

const RAW = {
  name: `@product/x`,
  dependencies: {lodash: `^4.0.0`, [`@scope/ws`]: `workspace:^`},
  optionalDependencies: {fsevents: `^2.0.0`},
  devDependencies: {jest: `^29.0.0`, [`@types/jest`]: `^29.0.0`, [`@typescript-eslint/parser`]: `^6.0.0`},
  dependenciesMeta: {lodash: {built: false}},
  scripts: {build: `tsc`, postinstall: `node x.js`},
  installConfig: {hoistingLimits: `workspaces`},
};

describe(`focusRecursive rules`, () => {
  it.each<FocusClass>([`full`, `runtime`, `cleared`])(`the command's edit for %s is what focusView gives`, cls => {
    const edited = Manifest.fromText(JSON.stringify(RAW));
    applyFocusClass(edited, cls, false);
    const viewed = Manifest.fromText(JSON.stringify(focusView(RAW, cls)));
    expect(readByYarn(edited)).toEqual(readByYarn(viewed));
  });

  it(`selects by the product's path as a string prefix`, () => {
    const children: Record<string, Array<string>> = {[`.`]: [`jira`, `confluence`], jira: [`jira/a`, `jira-foo`, `shared`], [`jira/a`]: [`jira/a/b`]};
    const classOf = selectFocus([`jira`], [`root-dep`], recursiveChildren(p => children[p] ?? []), `.`);
    expect([`.`, `jira`, `jira/a`, `jira/a/b`, `jira-foo`].map(classOf)).toEqual([`full`, `full`, `full`, `full`, `full`]);
    expect([`shared`, `root-dep`, `confluence`].map(classOf)).toEqual([`runtime`, `runtime`, `cleared`]);
  });

  it.each([
    [{atlassian: {singleton: true}}, true],
    [{atlassian: {singleton: true}, private: true}, true],
    [{publishConfig: {registry: `https://r`}}, true],
    [{publishConfig: {registry: `https://r`}, private: true}, false],
    [{publishConfig: {registry: 1}}, false],
    [{publishConfig: {registry: ``}}, false],
    [{}, false],
  ])(`singleton detection of %j`, (raw, expected) => {
    expect(isSingletonManifest(raw)).toBe(expected);
  });

  it(`gives a singleton the product's own workspace, else the product's range`, () => {
    const product = {dependencies: {s: `^1.0.0`}, devDependencies: {s: `^2.0.0`}};
    expect(singletonReference(`s`, `p/s`, new Set([`p/s`]), product)).toBe(`workspace:^`);
    expect(singletonReference(`s`, `other/s`, new Set([`p/s`]), product)).toBe(`^2.0.0`);
    expect(singletonReference(`t`, `other/t`, new Set(), product)).toBeNull();
  });
});
