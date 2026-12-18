import {FocusUnsupported, workspaceChildren} from '../sources/delta/focus';

const WS = [
  ``,
  `avp`,
  `avp/packages/a`,
  `avp/packages/b`,
  `avp/packages/b/c`,
  `avp/packages/b/c/d`,
  `avp/packages/.hidden`,
  `avp/packages/b/.hidden/e`,
  `avp/other/x`,
  `avp-two/packages/a`,
  `platform/packages/p`,
];

const children = (patterns: Record<string, Array<string>>) =>
  workspaceChildren(WS, p => patterns[p] ?? []);

describe(`workspaceChildren`, () => {
  it(`matches plain and \`*\` segments at their depth only`, () => {
    const of = children({avp: [`packages/*`, `packages/*/*`]});
    expect(of(`avp`).sort()).toEqual([`avp/packages/a`, `avp/packages/b`, `avp/packages/b/c`]);
  });

  it(`matches \`**\` at any depth below the workspace, skipping dot folders`, () => {
    const of = children({avp: [`packages/**/*`]});
    expect(of(`avp`).sort()).toEqual([`avp/packages/a`, `avp/packages/b`, `avp/packages/b/c`, `avp/packages/b/c/d`]);
  });

  it(`does not reach a sibling folder sharing the workspace's name as a prefix`, () => {
    const of = children({avp: [`**`]});
    expect(of(`avp`)).not.toContain(`avp-two/packages/a`);
    expect(of(`avp`)).toContain(`avp/other/x`);
  });

  it(`keeps literal paths, \`../\` included`, () => {
    const of = children({avp: [`../platform/packages/p`, `packages/a`]});
    expect(of(`avp`).sort()).toEqual([`avp/packages/a`, `platform/packages/p`]);
  });

  it(`stops on negated patterns, braces and globs above the workspace`, () => {
    expect(() => children({avp: [`!packages/a`]})(`avp`)).toThrow(FocusUnsupported);
    expect(() => children({avp: [`packages/{a,b}`]})(`avp`)).toThrow(FocusUnsupported);
    expect(() => children({avp: [`../*/packages/*`]})(`avp`)).toThrow(FocusUnsupported);
  });
});
