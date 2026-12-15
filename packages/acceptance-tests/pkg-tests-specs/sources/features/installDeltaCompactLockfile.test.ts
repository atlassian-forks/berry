import {Filename, PortablePath, ppath, xfs, npath} from '@yarnpkg/fslib';
import {createRequire}                             from 'module';
import {exec}                                      from 'pkg-tests-core';

const {execFile} = exec;

const ROOT = {
  private: true,
  workspaces: [`packages/*`],
  // the bake's install reads it (plugin-global-lockfile)
  fullyEnrolledProducts: [],
};

const WORKSPACES = {
  [`packages/app`]: {
    name: `app`,
    dependencies: {
      [`no-deps`]: `1.0.0`,
    },
  },
};

// no-deps only through a range, so that the lockfile alone picks its version
const RANGE_WORKSPACES = {
  [`packages/app`]: {
    name: `app`,
    dependencies: {
      [`one-range-dep`]: `1.0.0`,
    },
  },
};

const FULL = {
  nodeLinker: `node-modules`,
  deltaVersion: `1`,
  // install --delta writes hardlinks, and Yarn clones folders on macOS
  nmDirClone: false,
};

const C4 = {
  ...FULL,
  enableInstanceGraph: true,
  compactLockfile: [`workspaceResolutions`, `npmResolutions`],
};

// AFM's next wave: workspace entries leave out their manifest `workspace:` dependencies
const WS_EDGES = {
  ...C4,
  compactLockfile: [`workspaceEdges`, `workspaceResolutions`, `npmResolutions`],
};

// app and other use the lib workspace: their entries leave that edge out
const EDGE_WORKSPACES = {
  [`packages/app`]: {
    name: `app`,
    dependencies: {
      [`lib`]: `workspace:^`,
      [`one-range-dep`]: `1.0.0`,
    },
  },
  [`packages/other`]: {
    name: `other`,
    dependencies: {
      [`lib`]: `workspace:^`,
    },
  },
  [`packages/lib`]: {
    name: `lib`,
    version: `1.0.0`,
    dependencies: {
      [`no-deps`]: `1.0.0`,
    },
  },
};

const CI_ENV = {env: {CI: `true`}};

const editManifest = async (path: PortablePath, workspace: string, edit: (manifest: any) => void) => {
  const manifestPath = ppath.join(path, `${workspace}/package.json` as PortablePath);
  const manifest = await xfs.readJsonPromise(manifestPath);
  edit(manifest);
  await xfs.writeJsonPromise(manifestPath, manifest);
};

// every folder and link under the project's node_modules folders, with where each link points
const layoutOf = async (path: PortablePath) =>
  (await execFile(`sh`, [`-c`, `find . -path ./.git -prune -o -path '*/node_modules/*' -not -name '.*' -not -path '*/.*/*' -print | sort | while read -r f; do echo "$f $(readlink "$f")"; done`], {cwd: path})).stdout;

const writeRc = (path: PortablePath, rc: {[key: string]: unknown}) => xfs.writeJsonPromise(ppath.join(path, Filename.rc), rc);
const git = (path: PortablePath, ...args: Array<string>) => execFile(`git`, args, {cwd: path});

const versionOf = async (path: PortablePath, name: string) =>
  (await xfs.readJsonPromise(ppath.join(path, `node_modules/${name}/package.json` as PortablePath))).version;

// the version Node resolves for `name` from `from`'s folder (a package nested under it goes first)
const versionFrom = (path: PortablePath, from: string, name: string) =>
  createRequire(npath.join(npath.fromPortablePath(path), `node_modules`, from, Filename.manifest))(`${name}/package.json`).version;

async function commit(path: PortablePath, message: string) {
  await git(path, `add`, `-A`);
  await git(path, `commit`, `--quiet`, `--no-verify`, `-m`, message);
}

// Commits the project as A and bakes the state file at A, then lets `change` make B (it may install, so
// node_modules goes back to tree A's before B is committed), and runs install --delta at B
async function deltaFromAToB(path: PortablePath, run: (...args: Array<any>) => Promise<any>, change: () => Promise<void>) {
  await xfs.writeFilePromise(ppath.join(path, `.gitignore` as PortablePath), `node_modules\n.yarn\n`);
  await git(path, `init`, `--quiet`);
  await git(path, `config`, `user.name`, `John Doe`);
  await git(path, `config`, `user.email`, `john.doe@example.org`);
  await git(path, `config`, `commit.gpgSign`, `false`);
  await commit(path, `A`);
  await run(`nm-delta`, `bake`, `--out`, `node_modules/.yarn-delta-state`, CI_ENV);

  const treeA = npath.fromPortablePath(ppath.join(path, `../tree-a` as PortablePath));
  const nodeModules = npath.fromPortablePath(ppath.join(path, Filename.nodeModules));
  await execFile(`cp`, [`-a`, nodeModules, treeA], {cwd: path});
  await change();
  await commit(path, `B`);
  await xfs.removePromise(npath.toPortablePath(nodeModules));
  await execFile(`mv`, [treeA, nodeModules], {cwd: path});

  return await run(`install`, `--delta`, CI_ENV);
}

describe(`Features`, () => {
  describe(`install --delta with a compact lockfile`, () => {
    test(
      `it should apply a lockfile-only change between two compact lockfiles on the fast path`,
      makeTemporaryMonorepoEnv(ROOT, RANGE_WORKSPACES, async ({path, run}) => {
        await writeRc(path, C4);
        await run(`install`);
        await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.0.0`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`1.0.0`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.1.0`);
        });

        expect(stdout).toContain(`1 yarn.lock entries`);
        // one section per step, as a normal install prints them
        expect(stdout).toMatch(/┌ Planning step\n[^]*└ Completed[^]*┌ Fetch and link step\n[^]*fetched 1 packages[^]*└ Completed/);
        expect(stdout).not.toContain(`YN0000`);
        expect(stdout).toContain(`Done with the fast path`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`1.1.0`);
      }),
    );

    test(
      `it should apply a workspace manifest change between two compact lockfiles on the fast path`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, C4);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          const manifestPath = ppath.join(path, `packages/app/package.json` as PortablePath);
          const manifest = await xfs.readJsonPromise(manifestPath);
          manifest.dependencies[`no-deps`] = `2.0.0`;
          await xfs.writeJsonPromise(manifestPath, manifest);
          await run(`install`);
        });

        expect(stdout).toContain(`1 package.json fields`);
        expect(stdout).toContain(`Done with the fast path`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);
      }),
    );

    test(
      `it should apply a change on the fast path when the lockfile also switches from the full format to a compact one`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, FULL);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await writeRc(path, C4);
          const manifestPath = ppath.join(path, `packages/app/package.json` as PortablePath);
          const manifest = await xfs.readJsonPromise(manifestPath);
          manifest.dependencies[`no-deps`] = `2.0.0`;
          await xfs.writeJsonPromise(manifestPath, manifest);
          await run(`install`);
        });

        expect(stdout).toContain(`Done with the fast path`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);
      }),
    );

    test(
      `it should apply a lockfile-only change on the fast path when the lockfile leaves out workspace edges`,
      makeTemporaryMonorepoEnv(ROOT, EDGE_WORKSPACES, async ({path, run}) => {
        await writeRc(path, WS_EDGES);
        await run(`install`);
        await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.0.0`);
        await expect(xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`)).resolves.not.toContain(`lib: "workspace:^"`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.1.0`);
        });

        expect(stdout).toContain(`1 yarn.lock entries`);
        expect(stdout).toContain(`Done with the fast path`);
        expect(versionFrom(path, `one-range-dep`, `no-deps`)).toEqual(`1.1.0`);
      }),
    );

    test(
      `it should apply a workspace manifest change on the fast path when the lockfile leaves out workspace edges`,
      makeTemporaryMonorepoEnv(ROOT, EDGE_WORKSPACES, async ({path, run}) => {
        await writeRc(path, WS_EDGES);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await editManifest(path, `packages/lib`, manifest => {
            manifest.dependencies[`no-deps`] = `2.0.0`;
          });
          await run(`install`);
        });

        expect(stdout).toContain(`1 package.json fields`);
        expect(stdout).toContain(`Done with the fast path`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);
      }),
    );

    test(
      `it should follow a workspace edge the lockfile does not record on the fast path`,
      makeTemporaryMonorepoEnv(ROOT, EDGE_WORKSPACES, async ({path, run}) => {
        await writeRc(path, WS_EDGES);
        await run(`install`);
        const lockA = await xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          // other drops lib, which app still uses: the lockfile's bytes stay the same
          await editManifest(path, `packages/other`, manifest => {
            delete manifest.dependencies.lib;
          });
          await run(`install`);
        });

        await expect(xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`)).resolves.toEqual(lockA);
        expect(stdout).toContain(`1 package.json fields`);
        expect(stdout).toContain(`Done with the fast path`);
        const afterDelta = await layoutOf(path);
        await run(`install`);
        expect(afterDelta).toEqual(await layoutOf(path));
      }),
    );

    test(
      `it should place a lockfile-only bump below a workspace whose entry leaves out its workspace edges as Yarn does`,
      makeTemporaryMonorepoEnv(ROOT, {
        ...EDGE_WORKSPACES,
        // its own npm dependencies sort around the workspace one the lockfile leaves out (walk windows read them all)
        [`packages/other`]: {name: `other`, dependencies: {[`a-dep`]: `npm:no-deps@^1.0.0`, [`lib`]: `workspace:^`, [`z-dep`]: `npm:no-deps@^1.0.0`}},
      }, async ({path, run}) => {
        await writeRc(path, WS_EDGES);
        await run(`install`);
        await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.0.0`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await run(`set`, `resolution`, `no-deps@npm:^1.0.0`, `npm:1.1.0`);
        });

        expect(stdout).toContain(`Done with the fast path`);
        const afterDelta = await layoutOf(path);
        await run(`install`);
        expect(afterDelta).toEqual(await layoutOf(path));
      }),
    );

    test(
      `it should apply a change on the fast path when the lockfile starts leaving out workspace edges`,
      makeTemporaryMonorepoEnv(ROOT, EDGE_WORKSPACES, async ({path, run}) => {
        await writeRc(path, C4);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await writeRc(path, WS_EDGES);
          await editManifest(path, `packages/lib`, manifest => {
            manifest.dependencies[`no-deps`] = `2.0.0`;
          });
          await run(`install`);
        });

        expect(stdout).toContain(`Done with the fast path`);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);
        const afterDelta = await layoutOf(path);
        await run(`install`);
        expect(afterDelta).toEqual(await layoutOf(path));
      }),
    );
  });
});
