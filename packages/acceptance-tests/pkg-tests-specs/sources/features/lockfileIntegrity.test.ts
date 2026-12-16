import {Filename, PortablePath, ppath, xfs} from '@yarnpkg/fslib';
import crypto                               from 'crypto';
import {tests}                              from 'pkg-tests-core';

// the integrity of the archive the registry serves for a package (as its `dist.integrity` gives it)
const integrityOf = async (name: string, version: string) => {
  const archive = await xfs.readFilePromise(await tests.getPackageArchivePath(name, version));
  return `sha512-${crypto.createHash(`sha512`).update(archive).digest(`base64`)}`;
};

const readLockfile = (path: PortablePath) => xfs.readFilePromise(ppath.join(path, Filename.lockfile), `utf8`);
const writeLockfile = (path: PortablePath, content: string) => xfs.writeFilePromise(ppath.join(path, Filename.lockfile), content);

// the lockfile entry whose header starts with `"<key>`
const entryOf = (lockfile: string, key: string) => lockfile.split(`\n\n`).find(entry => entry.startsWith(`"${key}`)) ?? null;

// without its cache (and with no mirror), the next install downloads every archive again
const dropCache = (path: PortablePath) => xfs.removePromise(ppath.join(path, `.yarn/cache` as PortablePath));

// the archives in the project's cache
const cachedArchivesOf = async (path: PortablePath) => {
  const cache = ppath.join(path, `.yarn/cache` as PortablePath);
  return (await xfs.existsPromise(cache)) ? (await xfs.readdirPromise(cache)).filter(name => name.endsWith(`.zip`)) : [];
};

const RC = {enableMirror: false, enableTarballIntegrity: true};
// the default: integrities already in the lockfile are kept and checked, none are added
const RC_OFF = {enableMirror: false};
const INTEGRITY_ON = {env: {YARN_ENABLE_TARBALL_INTEGRITY: `true`}};

const NO_DEPS_PATCH = `diff --git a/index.js b/index.js
index bb9c6f687..5b141d3df 100644
--- a/index.js
+++ b/index.js
@@ -1,5 +1,7 @@
 module.exports = require(\`./package.json\`);

+module.exports.hello = \`world\`;
+
 for (const key of [\`dependencies\`, \`devDependencies\`, \`peerDependencies\`]) {
   for (const dep of Object.keys(module.exports[key] || {})) {
     module.exports[key][dep] = require(dep);
`;

describe(`Features`, () => {
  describe(`Lockfile integrity, with enableTarballIntegrity off`, () => {
    test(
      `it should not record an integrity for a package new to the lockfile, and otherwise write the lockfile as with it on`,
      makeTemporaryEnv({dependencies: {[`one-fixed-dep`]: `1.0.0`}}, RC_OFF, async ({path, run}) => {
        await run(`install`);
        const lockfile = await readLockfile(path);
        expect(lockfile).not.toContain(`integrity:`);

        await xfs.removePromise(ppath.join(path, Filename.lockfile));
        await dropCache(path);
        await run(`install`, INTEGRITY_ON);
        const withIntegrity = await readLockfile(path);
        expect(withIntegrity).toContain(`\n  integrity: ${await integrityOf(`one-fixed-dep`, `1.0.0`)}\n`);

        expect(withIntegrity.replace(/\n {2}integrity: [^\n]+/g, ``)).toEqual(lockfile);
      }),
    );

    test(
      `it should keep the integrities already in the lockfile, and pass --immutable`,
      makeTemporaryEnv({dependencies: {[`one-fixed-dep`]: `1.0.0`}}, RC_OFF, async ({path, run}) => {
        await run(`install`, INTEGRITY_ON);
        const lockfile = await readLockfile(path);
        expect(lockfile).toContain(`\n  integrity: `);

        // every archive is downloaded again, with the setting off
        await dropCache(path);
        await run(`install`, `--immutable`);

        await expect(readLockfile(path)).resolves.toEqual(lockfile);
      }),
    );

    test(
      `it should still refuse an archive that doesn't match the integrity in the lockfile`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, RC_OFF, async ({path, run}) => {
        await run(`install`, INTEGRITY_ON);
        const wrong = await integrityOf(`no-deps`, `2.0.0`);
        await writeLockfile(path, (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`));

        await dropCache(path);
        await expect(run(`install`)).rejects.toThrow(/YN0018[^\n]*doesn't match the integrity in the lockfile/);
      }),
    );

    test(
      `it should still replace an integrity that doesn't match the archive when checksumBehavior is update`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, {...RC_OFF, checksumBehavior: `update`}, async ({path, run}) => {
        await run(`install`, INTEGRITY_ON);
        const lockfile = await readLockfile(path);
        const wrong = await integrityOf(`no-deps`, `2.0.0`);
        await writeLockfile(path, lockfile.replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`));

        await dropCache(path);
        await run(`install`);

        await expect(readLockfile(path)).resolves.toEqual(lockfile);
      }),
    );
  });

  describe(`Lockfile integrity, with enableTarballIntegrity on`, () => {
    test(
      `it should record the integrity of the archive of a package new to the lockfile`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`);

        const entry = entryOf(await readLockfile(path), `no-deps@npm:1.0.0`);
        expect(entry).toContain(`\n  integrity: ${await integrityOf(`no-deps`, `1.0.0`)}\n`);
        // between the checksum and the language name, in the lockfile's order of fields
        expect(entry).toMatch(/\n {2}checksum: [^\n]+\n {2}integrity: sha512-[^\n]+\n {2}languageName: node\n/);
      }),
    );

    test(
      `it should keep the integrity when it downloads the archive again, and pass --immutable`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`);
        const lockfile = await readLockfile(path);

        await dropCache(path);
        await run(`install`, `--immutable`);

        await expect(readLockfile(path)).resolves.toEqual(lockfile);
      }),
    );

    test(
      `it should not add an integrity to a package the lockfile already lists`,
      makeTemporaryEnv({dependencies: {[`one-fixed-dep`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`);
        const lockfile = (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/g, ``);
        await writeLockfile(path, lockfile);

        // every archive is downloaded (and hashed) again
        await dropCache(path);
        await run(`install`, `--immutable`);

        await expect(readLockfile(path)).resolves.toEqual(lockfile);
      }),
    );

    test(
      `it should record the integrity of a package added later, and leave the other entries as they are`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`);
        await writeLockfile(path, (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/g, ``));

        await dropCache(path);
        await run(`add`, `one-fixed-dep@1.0.0`);

        const lockfile = await readLockfile(path);
        expect(entryOf(lockfile, `no-deps@npm:1.0.0`)).not.toContain(`integrity:`);
        expect(entryOf(lockfile, `one-fixed-dep@npm:1.0.0`)).toContain(`\n  integrity: ${await integrityOf(`one-fixed-dep`, `1.0.0`)}\n`);
      }),
    );

    test(
      `it should not record an integrity for a conditional package, which has no checksum`,
      makeTemporaryEnv({dependencies: {[`optional-native`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`, {env: {YARN_CPU_OVERRIDE: `x64`, YARN_OS_OVERRIDE: `foo`, YARN_LIBC_OVERRIDE: `none`}});

        const lockfile = await readLockfile(path);
        expect(entryOf(lockfile, `native-foo-x64@npm:1.0.0`)).toContain(`\n  conditions: `);
        expect(entryOf(lockfile, `native-foo-x64@npm:1.0.0`)).not.toContain(`integrity:`);
        expect(entryOf(lockfile, `optional-native@npm:1.0.0`)).toContain(`\n  integrity: ${await integrityOf(`optional-native`, `1.0.0`)}\n`);
      }),
    );

    test(
      `it should record the integrity of a patched package's source archive, and none for the patched package`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `patch:no-deps@1.0.0#my-patch.patch`}}, RC, async ({path, run}) => {
        await xfs.writeFilePromise(ppath.join(path, `my-patch.patch` as PortablePath), NO_DEPS_PATCH);
        await run(`install`);

        const lockfile = await readLockfile(path);
        expect(entryOf(lockfile, `no-deps@npm:1.0.0`)).toContain(`\n  integrity: ${await integrityOf(`no-deps`, `1.0.0`)}\n`);
        expect(entryOf(lockfile, `no-deps@patch:`)).toContain(`\n  checksum: `);
        expect(entryOf(lockfile, `no-deps@patch:`)).not.toContain(`integrity:`);
      }),
    );

    test(
      `it should not record the integrity of a package new to the lockfile whose archive comes from the mirror (nothing is downloaded)`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, {...RC, enableMirror: true}, async ({path, run}) => {
        await run(`install`);
        expect(entryOf(await readLockfile(path), `no-deps@npm:1.0.0`)).toContain(`\n  integrity: `);

        // the mirror keeps the archive; the entry and the project's cache go
        await run(`remove`, `no-deps`);
        await dropCache(path);
        await run(`add`, `no-deps@1.0.0`);

        const entry = entryOf(await readLockfile(path), `no-deps@npm:1.0.0`);
        expect(entry).toContain(`\n  checksum: `);
        expect(entry).not.toContain(`integrity:`);
      }),
    );

    test(
      `it should refuse an archive that doesn't match the integrity in the lockfile`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, RC, async ({path, run}) => {
        await run(`install`);
        const wrong = await integrityOf(`no-deps`, `2.0.0`);
        await writeLockfile(path, (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`));

        await dropCache(path);
        await expect(run(`install`)).rejects.toThrow(/YN0018[^\n]*doesn't match the integrity in the lockfile/);

        // checked before the cache: the archive refused isn't kept, and the next install refuses it too
        await expect(cachedArchivesOf(path)).resolves.toEqual([]);
        await expect(run(`install`)).rejects.toThrow(/YN0018[^\n]*doesn't match the integrity in the lockfile/);
      }),
    );

    test(
      `it should refuse an archive that doesn't match the integrity in the lockfile with --check-cache, whatever checksumBehavior is`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, {...RC, checksumBehavior: `update`}, async ({path, run}) => {
        await run(`install`);
        const wrong = await integrityOf(`no-deps`, `2.0.0`);
        await writeLockfile(path, (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`));

        // (the archive is in the cache: --check-cache downloads it again)
        await expect(run(`install`, `--check-cache`)).rejects.toThrow(/YN0018[^\n]*doesn't match the integrity in the lockfile/);
      }),
    );

    // as a checksum that doesn't match the archive: kept in the lockfile (reset makes the cache archive again)
    for (const checksumBehavior of [`ignore`, `reset`]) {
      test(
        `it should keep an integrity that doesn't match the archive when checksumBehavior is ${checksumBehavior}`,
        makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, {...RC, checksumBehavior}, async ({path, run}) => {
          await run(`install`);
          const wrong = await integrityOf(`no-deps`, `2.0.0`);
          const lockfile = (await readLockfile(path)).replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`);
          await writeLockfile(path, lockfile);

          await dropCache(path);
          await run(`install`, `--immutable`);

          await expect(readLockfile(path)).resolves.toEqual(lockfile);
        }),
      );
    }

    test(
      `it should replace an integrity that doesn't match the archive when checksumBehavior is update`,
      makeTemporaryEnv({dependencies: {[`no-deps`]: `1.0.0`}}, {...RC, checksumBehavior: `update`}, async ({path, run}) => {
        await run(`install`);
        const lockfile = await readLockfile(path);
        const wrong = await integrityOf(`no-deps`, `2.0.0`);
        await writeLockfile(path, lockfile.replace(/\n {2}integrity: [^\n]+/, `\n  integrity: ${wrong}`));

        await dropCache(path);
        await run(`install`);

        await expect(readLockfile(path)).resolves.toEqual(lockfile);
      }),
    );
  });
});
