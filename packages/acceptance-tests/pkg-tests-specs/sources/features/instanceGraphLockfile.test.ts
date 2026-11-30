import {Filename, PortablePath, ppath, xfs} from '@yarnpkg/fslib';
import {parseSyml}                          from '@yarnpkg/parsers';

const ROOT = {
  private: true,
  workspaces: [`packages/*`],
};

// `a` depends on a workspace, on a plain package, on an alias and on a
// package with a peer dependency (which gets a virtual instance)
const WORKSPACES = {
  [`packages/a`]: {
    name: `a`,
    dependencies: {
      [`b`]: `workspace:^`,
      [`no-deps`]: `1.0.0`,
      [`no-deps-alias`]: `npm:no-deps@2.0.0`,
      [`peer-deps`]: `1.0.0`,
    },
  },
  [`packages/b`]: {
    name: `b`,
    devDependencies: {
      [`no-deps`]: `1.0.0`,
    },
  },
};

const COMPACT_LEVELS = [
  [`workspaceEdges`],
  [`workspaceEdges`, `workspaceResolutions`],
  [`workspaceEdges`, `workspaceResolutions`, `npmResolutions`],
];

const readLockfile = (path: PortablePath) => xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`);
const writeRc = (path: PortablePath, rc: {[key: string]: unknown}) => xfs.writeJsonPromise(ppath.join(path, Filename.rc), rc);

describe(`Features`, () => {
  describe(`Instance graph lockfile`, () => {
    test(
      `it should write the same lockfile as today when both settings are off`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await run(`install`);
        const full = await readLockfile(path);
        expect(Object.keys(parseSyml(full).__metadata)).toEqual([`version`, `cacheKey`]);

        await writeRc(path, {enableInstanceGraph: false, compactLockfile: []});
        await run(`install`);
        await expect(readLockfile(path)).resolves.toEqual(full);
      }),
    );

    test(
      `it should reject compactLockfile without enableInstanceGraph`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, {compactLockfile: [`workspaceEdges`]});
        await expect(run(`install`)).rejects.toMatchObject({
          stdout: expect.stringContaining(`The compactLockfile setting requires enableInstanceGraph`),
        });
      }),
    );

    test(
      `it should record the virtual instances and the edges a key lookup doesn't give`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, {enableInstanceGraph: true});
        await run(`install`);

        const lockfile = parseSyml(await readLockfile(path));
        expect(lockfile.__metadata).toEqual({version: expect.any(String), cacheKey: expect.any(String), instanceGraph: `1`});

        const [name, ...others] = Object.keys(lockfile[`peer-deps@npm:1.0.0`].virtuals);
        expect(others).toEqual([]);
        expect(name).toMatch(/^[0-9a-f]{12}$/);
        expect(lockfile[`peer-deps@npm:1.0.0`].virtuals[name]).toEqual({
          [`no-deps`]: `no-deps@npm:1.0.0`,
        });

        expect(lockfile[`a@workspace:packages/a`].dependencyOverrides).toEqual({
          [`peer-deps`]: `virtual:${name}`,
        });

        await expect(run(`install`, `--immutable`)).resolves.toMatchObject({code: 0});
      }),
    );

    test(
      `it should list a virtual instance without overrides`,
      makeTemporaryEnv({
        dependencies: {[`peer-deps`]: `1.0.0`},
      }, async ({path, run}) => {
        await writeRc(path, {enableInstanceGraph: true});
        await run(`install`);

        // peer-deps' peer isn't provided, so its virtual instance has the same edges as its own
        const content = await readLockfile(path);
        expect(content).toMatch(/\n {2}virtuals:\n {4}[0-9a-f]{12}: \{\}\n/);
        expect(Object.values(parseSyml(content)[`peer-deps@npm:1.0.0`].virtuals)).toEqual([{}]);
      }),
    );

    test(
      `it should leave out the virtual instances of published workspace copies that only same-name edges reach`,
      makeTemporaryMonorepoEnv(ROOT, {
        // A workspace of the same name as a registry package: AFM's AP sends
        // edges to the published copy to the workspace, but keeps aliased ones
        [`packages/peer-deps`]: {name: `peer-deps`, version: `2.0.0`},
        [`packages/a`]: {name: `a`, dependencies: {[`no-deps`]: `1.0.0`, [`peer-deps`]: `1.0.0`}},
        [`packages/c`]: {name: `c`, dependencies: {[`no-deps`]: `1.0.0`, [`peer-alias`]: `npm:peer-deps@1.0.0`}},
      }, async ({path, run}) => {
        await writeRc(path, {enableInstanceGraph: true});
        await run(`install`);

        const lockfile = parseSyml(await readLockfile(path));
        const published = Object.values<any>(lockfile).find(entry => entry.resolution === `peer-deps@npm:1.0.0`);
        const [name, ...others] = Object.keys(published.virtuals);
        expect(others).toEqual([]);

        expect(lockfile[`a@workspace:packages/a`]).not.toHaveProperty(`dependencyOverrides`);
        expect(lockfile[`c@workspace:packages/c`].dependencyOverrides).toEqual({
          [`peer-alias`]: `virtual:${name}`,
        });
      }),
    );

    for (const compactLockfile of COMPACT_LEVELS) {
      test(
        `it should write a stable lockfile with compactLockfile ${compactLockfile.join(`, `)} that reads back to the full one`,
        makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
          await writeRc(path, {enableInstanceGraph: true});
          await run(`install`);
          const graph = await readLockfile(path);

          await writeRc(path, {enableInstanceGraph: true, compactLockfile});
          await run(`install`);
          const compact = await readLockfile(path);
          expect(parseSyml(compact).__metadata.compactLockfile).toEqual(compactLockfile.join(`, `));

          await expect(run(`install`, `--immutable`)).resolves.toMatchObject({code: 0});
          await expect(readLockfile(path)).resolves.toEqual(compact);

          // Without an install state, Yarn resolves from the lockfile and the manifests alone
          await xfs.removePromise(ppath.join(path, `.yarn/install-state.gz`));
          await expect(run(`why`, `no-deps`)).resolves.toMatchObject({
            stdout: expect.stringContaining(`a@workspace:packages/a`),
          });
          await run(`install`, `--mode=update-lockfile`);
          await expect(readLockfile(path)).resolves.toEqual(compact);

          await writeRc(path, {enableInstanceGraph: true});
          await run(`install`);
          await expect(readLockfile(path)).resolves.toEqual(graph);
        }),
      );
    }

    test(
      `it should only leave out what readers derive back`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, {enableInstanceGraph: true, compactLockfile: [`workspaceEdges`, `workspaceResolutions`, `npmResolutions`]});
        await run(`install`);
        const lockfile = parseSyml(await readLockfile(path));

        // The `workspace:` edge goes, the others stay
        expect(lockfile[`a@workspace:packages/a`].dependencies).toEqual({
          [`no-deps`]: `npm:1.0.0`,
          [`no-deps-alias`]: `npm:no-deps@2.0.0`,
          [`peer-deps`]: `npm:1.0.0`,
        });

        expect(lockfile[`b@workspace:^, b@workspace:packages/b`]).not.toHaveProperty(`resolution`);
        expect(lockfile[`no-deps@npm:1.0.0`]).not.toHaveProperty(`resolution`);

        // `no-deps-alias@npm:2.0.0` isn't the resolution of the alias
        expect(lockfile[`no-deps-alias@npm:no-deps@2.0.0`].resolution).toEqual(`no-deps@npm:2.0.0`);
      }),
    );

    test(
      `it should keep a full lockfile in a nested project`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        const nested = ppath.join(path, `nested`);
        await xfs.mkdirPromise(nested);
        await xfs.writeJsonPromise(ppath.join(nested, Filename.manifest), {dependencies: {[`peer-deps`]: `1.0.0`}});
        await xfs.writeFilePromise(ppath.join(nested, Filename.lockfile), ``);

        await writeRc(path, {enableInstanceGraph: true, compactLockfile: [`workspaceEdges`, `workspaceResolutions`, `npmResolutions`]});
        await run(`install`, {cwd: nested});

        const lockfile = parseSyml(await readLockfile(nested));
        expect(Object.keys(lockfile.__metadata)).toEqual([`version`, `cacheKey`]);
        expect(lockfile[`peer-deps@npm:1.0.0`].resolution).toEqual(`peer-deps@npm:1.0.0`);
      }),
    );
  });
});
