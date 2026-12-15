import {Filename, PortablePath, ppath, xfs, npath} from '@yarnpkg/fslib';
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

const CI_ENV = {env: {CI: `true`}};

const writeRc = (path: PortablePath, rc: {[key: string]: unknown}) => xfs.writeJsonPromise(ppath.join(path, Filename.rc), rc);
const git = (path: PortablePath, ...args: Array<string>) => execFile(`git`, args, {cwd: path});

const versionOf = async (path: PortablePath, name: string) =>
  (await xfs.readJsonPromise(ppath.join(path, `node_modules/${name}/package.json` as PortablePath))).version;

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
  });
});
