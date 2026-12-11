import {Filename, PortablePath, ppath, xfs}                from '@yarnpkg/fslib';

import {Configuration}                                     from '../sources/Configuration';
import {CompactOption, deriveResolution, getLockfileShape} from '../sources/lockfileShape';
import {parseCompactMetadata, stringifyCompactOptions}     from '../sources/lockfileShape';
import * as structUtils                                    from '../sources/structUtils';

const ALL = new Set(Object.values(CompactOption));

const derive = (key: string, version: string | null, compact: ReadonlySet<CompactOption> = ALL) => {
  return deriveResolution(key.split(`, `).map(descriptor => structUtils.parseDescriptor(descriptor)), version, compact);
};

async function withProject<T>(rc: {[key: string]: {}} | null, cb: (configuration: Configuration, dir: PortablePath) => Promise<T>) {
  return await xfs.mktempPromise(async dir => {
    await xfs.writeJsonPromise(ppath.join(dir, Filename.manifest), {name: `root`});
    await xfs.writeFilePromise(ppath.join(dir, Filename.lockfile), ``);
    if (rc !== null)
      await Configuration.updateConfiguration(dir, rc);

    return await cb(await Configuration.find(dir, null, {strict: false}), dir);
  });
}

describe(`lockfileShape`, () => {
  describe(`getLockfileShape`, () => {
    it(`should be off by default`, async () => {
      await withProject(null, async configuration => {
        expect(getLockfileShape(configuration)).toEqual({instanceGraph: false});
      });
    });

    it(`should read both settings`, async () => {
      await withProject({enableInstanceGraph: true, compactLockfile: [`npmResolutions`, `workspaceEdges`]}, async configuration => {
        expect(getLockfileShape(configuration)).toEqual({instanceGraph: true, compact: new Set([`npmResolutions`, `workspaceEdges`])});
      });
    });

    it(`should reject compactLockfile without enableInstanceGraph`, async () => {
      await withProject({compactLockfile: [`workspaceEdges`]}, async configuration => {
        expect(() => getLockfileShape(configuration)).toThrow(`The compactLockfile setting requires enableInstanceGraph`);
      });
    });

    it(`should reject an unknown compactLockfile option`, async () => {
      await expect(withProject({enableInstanceGraph: true, compactLockfile: [`shortEntropies`]}, async () => {})).rejects.toThrow(`expected one of workspaceEdges, workspaceResolutions, npmResolutions`);
    });

    it(`should not apply a parent project's settings to a nested project`, async () => {
      await withProject({enableInstanceGraph: true, compactLockfile: [`workspaceEdges`]}, async (_, dir) => {
        const nested = ppath.join(dir, `nested`);
        await xfs.mkdirPromise(nested);
        await xfs.writeJsonPromise(ppath.join(nested, Filename.manifest), {name: `nested`});
        await xfs.writeFilePromise(ppath.join(nested, Filename.lockfile), ``);

        const configuration = await Configuration.find(nested, null, {strict: false});
        expect(configuration.projectCwd).toEqual(nested);
        expect(configuration.get(`enableInstanceGraph`)).toEqual(true);
        expect(getLockfileShape(configuration)).toEqual({instanceGraph: false});
      });
    });
  });

  describe(`__metadata.compactLockfile`, () => {
    it(`should write the options in a fixed order and read them back`, () => {
      const value = stringifyCompactOptions(new Set([`npmResolutions`, `workspaceEdges`, `workspaceResolutions`] as const));
      expect(value).toEqual(`workspaceEdges, workspaceResolutions, npmResolutions`);
      expect(parseCompactMetadata(value)).toEqual(ALL);
      expect(parseCompactMetadata(undefined)).toEqual(new Set());
    });

    it(`should reject an unknown option`, () => {
      expect(() => parseCompactMetadata(`workspaceEdges, shortEntropies`)).toThrow(`Unknown __metadata.compactLockfile option shortEntropies`);
    });
  });

  describe(`deriveResolution`, () => {
    it(`should derive a workspace resolution from the key's workspace path`, () => {
      expect(derive(`b@workspace:^, b@workspace:packages/b`, `0.0.0-use.local`)).toEqual(`b@workspace:packages/b`);
      expect(derive(`root@workspace:.`, `0.0.0-use.local`)).toEqual(`root@workspace:.`);
      expect(derive(`b@workspace:^, b@workspace:packages/b`, `0.0.0-use.local`, new Set([CompactOption.NpmResolutions]))).toEqual(null);
    });

    it(`should derive an npm resolution from the first key ident and the version`, () => {
      expect(derive(`no-deps@npm:^1.0.0, no-deps@npm:1.0.0`, `1.0.0`)).toEqual(`no-deps@npm:1.0.0`);
      expect(derive(`no-deps@npm:1.0.0`, `1.0.0`, new Set([CompactOption.WorkspaceResolutions]))).toEqual(null);
    });

    // The writer only leaves `resolution` out when it equals the derived value
    it(`should derive something else than the resolution of aliases`, () => {
      expect(derive(`alias@npm:no-deps@1.0.0`, `1.0.0`)).toEqual(`alias@npm:1.0.0`);
    });
  });
});
