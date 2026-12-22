import {Filename, PortablePath, ppath, xfs, npath} from '@yarnpkg/fslib';
import crypto                                      from 'crypto';
import {exec, tests}                               from 'pkg-tests-core';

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

const RC = {
  nodeLinker: `node-modules`,
  deltaVersion: `1`,
  // install --delta writes hardlinks, and Yarn clones folders on macOS
  nmDirClone: false,
  // the archives install --delta writes are only in the cache it empties (as on CI, where the bake's cache holds
  // tree A's archives only)
  enableMirror: false,
  // B's install records the integrity of the package it adds
  enableTarballIntegrity: true,
};

const CI_ENV = {env: {CI: `true`}};

const integrityOf = async (name: string, version: string) => {
  const archive = await xfs.readFilePromise(await tests.getPackageArchivePath(name, version));
  return `sha512-${crypto.createHash(`sha512`).update(archive).digest(`base64`)}`;
};

const writeRc = (path: PortablePath, rc: {[key: string]: unknown}) => xfs.writeJsonPromise(ppath.join(path, Filename.rc), rc);
const git = (path: PortablePath, ...args: Array<string>) => execFile(`git`, args, {cwd: path});
const readLockfile = (path: PortablePath) => xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`);
const writeLockfile = (path: PortablePath, content: string) => xfs.writeFilePromise(ppath.join(path, Filename.lockfile), content);

// every file, folder and link under the project's node_modules folders: its mode, its content's hash, where a link points
const treeOf = async (path: PortablePath) =>
  (await execFile(`sh`, [`-c`, `find . -path ./.git -prune -o -path '*/node_modules/*' -not -name '.*' -not -path '*/.*/*' -print | sort | while read -r f; do if [ -f "$f" ] && [ ! -L "$f" ]; then echo "$f $(stat -c %a "$f") $(sha1sum < "$f")"; else echo "$f $(readlink "$f")"; fi; done`], {cwd: path})).stdout;

const versionOf = async (path: PortablePath, name: string) =>
  (await xfs.readJsonPromise(ppath.join(path, `node_modules/${name}/package.json` as PortablePath))).version;

const cachedArchivesOf = async (path: PortablePath) => {
  const cache = ppath.join(path, `.yarn/cache` as PortablePath);
  return (await xfs.existsPromise(cache)) ? (await xfs.readdirPromise(cache)).filter(name => name.endsWith(`.zip`)) : [];
};

const timingsOf = (stdout: string) => JSON.parse(stdout.match(/timings (\{[^\n]*\})/)![1]);

async function commit(path: PortablePath, message: string) {
  await git(path, `add`, `-A`);
  await git(path, `commit`, `--quiet`, `--no-verify`, `-m`, message);
}

// Commits the project as A and bakes the state file at A, then lets `change` make B (it may install, so node_modules
// goes back to tree A's before B is committed), empties the cache and runs install --delta at B
async function deltaFromAToB(path: PortablePath, run: (...args: Array<any>) => Promise<any>, change: () => Promise<void>, env: Record<string, string> = {}) {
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
  await xfs.removePromise(ppath.join(path, `.yarn/cache` as PortablePath));

  return await run(`install`, `--delta`, {env: {...CI_ENV.env, ...env}});
}

// B: app's no-deps moves to 2.0.0, a package new to the lockfile (`edit` then changes B's lockfile)
const bumpNoDeps = (path: PortablePath, run: (...args: Array<any>) => Promise<any>, edit: (lockfile: string) => string = lockfile => lockfile) => async () => {
  const manifestPath = ppath.join(path, `packages/app/package.json` as PortablePath);
  const manifest = await xfs.readJsonPromise(manifestPath);
  manifest.dependencies[`no-deps`] = `2.0.0`;
  await xfs.writeJsonPromise(manifestPath, manifest);
  await run(`install`);
  await writeLockfile(path, edit(await readLockfile(path)));
};

// what a normal install writes from B, from scratch
async function normalTreeOf(path: PortablePath, run: (...args: Array<any>) => Promise<any>) {
  await xfs.removePromise(ppath.join(path, Filename.nodeModules));
  await run(`install`, `--immutable`);
  return await treeOf(path);
}

describe(`Features`, () => {
  describe(`install --delta with lockfile integrities`, () => {
    // the checked tarball is read into a stored archive in Yarn's worker pool, which the writers read out (without
    // writers, NM_DELTA_WRITERS=0, the main thread)
    for (const writers of [null, `0`]) {
      test(
        `it should write a package with a lockfile integrity straight from its archive, as a normal install writes it (${writers === null ? `writers` : `no writers`})`,
        makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
          await writeRc(path, RC);
          await run(`install`);

          const {stdout} = await deltaFromAToB(path, run, bumpNoDeps(path, run), writers === null ? {} : {NM_DELTA_WRITERS: writers});

          expect(await readLockfile(path)).toContain(`\n  integrity: ${await integrityOf(`no-deps`, `2.0.0`)}\n`);
          expect(stdout).toContain(`Done with the fast path`);
          expect(timingsOf(stdout)).toMatchObject({applyDirect: 1, applyDirectVerified: 1, applyDirectStored: 1});
          await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);
          // no archive went through the cache
          await expect(cachedArchivesOf(path)).resolves.toEqual([]);

          const afterDelta = await treeOf(path);
          expect(afterDelta).toEqual(await normalTreeOf(path, run));
        }),
      );
    }

    test(
      `it should write a package with a lockfile integrity straight from its archive with enableTarballIntegrity off`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, RC);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, async () => {
          await bumpNoDeps(path, run)();
          await writeRc(path, {...RC, enableTarballIntegrity: false});
        });

        expect(await readLockfile(path)).toContain(`\n  integrity: ${await integrityOf(`no-deps`, `2.0.0`)}\n`);
        expect(stdout).toContain(`Done with the fast path`);
        expect(timingsOf(stdout)).toMatchObject({applyDirect: 1, applyDirectVerified: 1});

        const afterDelta = await treeOf(path);
        expect(afterDelta).toEqual(await normalTreeOf(path, run));
      }),
    );

    test(
      `it should take the zip route for a package without a lockfile integrity`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, RC);
        await run(`install`);

        const {stdout} = await deltaFromAToB(path, run, bumpNoDeps(path, run, lockfile => lockfile.replace(/\n {2}integrity: [^\n]+/g, ``)));

        expect(stdout).toContain(`Done with the fast path`);
        expect(timingsOf(stdout)).toMatchObject({applyDirect: 0, applyDirectVerified: 0});
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`2.0.0`);

        const afterDelta = await treeOf(path);
        expect(afterDelta).toEqual(await normalTreeOf(path, run));
      }),
    );

    test(
      `it should refuse an archive that doesn't match its lockfile integrity, and leave B to a normal install`,
      makeTemporaryMonorepoEnv(ROOT, WORKSPACES, async ({path, run}) => {
        await writeRc(path, RC);
        await run(`install`);
        const wrong = await integrityOf(`no-deps`, `1.1.0`);

        const outcome = deltaFromAToB(path, run, bumpNoDeps(path, run, lockfile => {
          return lockfile.replace(`\n  integrity: ${lockfile.match(/"no-deps@npm:2\.0\.0"[^]*?\n {2}integrity: ([^\n]+)/)![1]}`, `\n  integrity: ${wrong}`);
        }));

        // nothing written: the caller's normal install then checks the archive against the integrity too
        await expect(outcome).rejects.toThrow(/the fast path stopped: cannot apply: the archive of no-deps@npm:2\.0\.0 doesn't match the integrity in the lockfile[^]*nothing was written \(exit 3\)/);
        await expect(versionOf(path, `no-deps`)).resolves.toEqual(`1.0.0`);
        await expect(run(`install`)).rejects.toThrow(/YN0018[^\n]*doesn't match the integrity in the lockfile/);
      }),
    );
  });
});
