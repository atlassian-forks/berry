import {Configuration, Manifest, Ident, structUtils, semverUtils} from '@yarnpkg/core';
import {PortablePath, ppath, xfs}                                 from '@yarnpkg/fslib';
import {parseSyml}                                                from '@yarnpkg/parsers';
import micromatch                                                 from 'micromatch';

export enum RegistryType {
  AUDIT_REGISTRY = `npmAuditRegistry`,
  FETCH_REGISTRY = `npmRegistryServer`,
  PUBLISH_REGISTRY = `npmPublishRegistry`,
}


export interface MapLike {
  get(key: string): any;
}

export function normalizeRegistry(registry: string) {
  return registry.replace(/\/$/, ``);
}

export function getAuditRegistry({configuration}: {configuration: Configuration}) {
  return getDefaultRegistry({configuration, type: RegistryType.AUDIT_REGISTRY});
}

export function getPublishRegistry(manifest: Manifest, {configuration}: {configuration: Configuration}) {
  if (manifest.publishConfig?.registry)
    return normalizeRegistry(manifest.publishConfig.registry);

  if (manifest.name)
    return getScopeRegistry(manifest.name.scope, {configuration, type: RegistryType.PUBLISH_REGISTRY});

  return getDefaultRegistry({configuration, type: RegistryType.PUBLISH_REGISTRY});
}

export function getScopeRegistry(scope: string | null, {configuration, type = RegistryType.FETCH_REGISTRY}: {configuration: Configuration, type?: RegistryType}): string {
  const scopeConfiguration = getScopeConfiguration(scope, {configuration});
  if (scopeConfiguration === null)
    return getDefaultRegistry({configuration, type});

  const scopeRegistry = scopeConfiguration.get(type);
  if (scopeRegistry === null)
    return getDefaultRegistry({configuration, type});

  return normalizeRegistry(scopeRegistry);
}

export function getDefaultRegistry({configuration, type = RegistryType.FETCH_REGISTRY}: {configuration: Configuration, type?: RegistryType}): string {
  const defaultRegistry = configuration.get(type);
  if (defaultRegistry !== null)
    return normalizeRegistry(defaultRegistry);

  return normalizeRegistry(configuration.get(RegistryType.FETCH_REGISTRY));
}

export function getRegistryConfiguration(registry: string, {configuration}: {configuration: Configuration}): MapLike | null {
  const registryConfigurations = configuration.get(`npmRegistries`);
  const normalizedRegistry = normalizeRegistry(registry);

  const exactEntry = registryConfigurations.get(normalizedRegistry);
  if (typeof exactEntry !== `undefined`)
    return exactEntry;

  const noProtocolEntry = registryConfigurations.get(normalizedRegistry.replace(/^[a-z]+:/, ``));
  if (typeof noProtocolEntry !== `undefined`)
    return noProtocolEntry;

  return null;
}

const JSR_DEFAULT_SCOPE_CONFIGURATION = new Map([
  [`npmRegistryServer`, `https://npm.jsr.io/`],
]);

/**
 * How a registry names the tarball of `@scope/name@version`; anything that
 * doesn't match the selected layout gets an explicit `__archiveUrl`.
 */
export const TarballLayout = {
  /** `<registry>/@scope/name/-/name-version.tgz` */
  NPM: `npm`,
  /** `<registry>/@scope/name/-/@scope/name-version.tgz` */
  ARTIFACTORY: `artifactory`,
} as const;

export type TarballLayout = typeof TarballLayout[keyof typeof TarballLayout];

export function getTarballLayout(registry: string, {configuration}: {configuration: Configuration}): TarballLayout {
  const layoutRegistries = getArtifactoryLayoutRegistries({configuration});
  const normalizedRegistry = normalizeRegistry(registry);

  if (layoutRegistries.has(normalizedRegistry) || layoutRegistries.has(normalizedRegistry.replace(/^[a-z]+:/, ``)))
    return TarballLayout.ARTIFACTORY;

  return TarballLayout.NPM;
}

const artifactoryLayoutRegistriesCache = new WeakMap<Configuration, ReadonlySet<string>>();

function getArtifactoryLayoutRegistries({configuration}: {configuration: Configuration}): ReadonlySet<string> {
  let registries = artifactoryLayoutRegistriesCache.get(configuration);
  if (typeof registries === `undefined`) {
    registries = parseArtifactoryLayoutRegistries(getProjectArtifactoryLayoutRegistries({configuration}));
    artifactoryLayoutRegistriesCache.set(configuration, registries);
  }

  return registries;
}

// The layout decides what the lockfile records, so only the rc file next to
// the lockfile may turn it on: a nested project with its own lockfile must not
// get any entry from a parent folder's (or the home folder's) rc file
function getProjectArtifactoryLayoutRegistries({configuration}: {configuration: Configuration}): unknown {
  const value = configuration.get(`artifactoryLayoutRegistries`);
  const source = configuration.sources.get(`artifactoryLayoutRegistries`);
  if (typeof source === `undefined` || configuration.projectCwd === null)
    return value;

  // Rc files are recorded by absolute path; anything else is the environment
  // or an explicit `configuration.use`, which applies as is
  const sources = source.split(`, `);
  if (sources.some(entry => !ppath.isAbsolute(entry as PortablePath)))
    return value;

  const projectRcPath = ppath.join(configuration.projectCwd, configuration.get(`rcFilename`));
  if (!sources.includes(projectRcPath))
    return false;
  if (sources.length === 1)
    return value;

  // Yarn concatenates lists across rc files, and the merged value no longer
  // says which file each entry came from, so read the project's own entries
  const projectRc = parseSyml(xfs.readFileSync(projectRcPath, `utf8`));
  return projectRc.artifactoryLayoutRegistries;
}

function parseArtifactoryLayoutRegistries(value: unknown): ReadonlySet<string> {
  if (value === false || value === `false` || typeof value === `undefined`)
    return new Set();

  if (!Array.isArray(value) || !value.every(entry => typeof entry === `string`))
    throw new Error(`Expected the "artifactoryLayoutRegistries" setting to be a list of registry URLs or false, got ${JSON.stringify(value)}`);

  return new Set(value.map(entry => normalizeRegistry(entry)));
}

export function getScopeConfiguration(scope: string | null, {configuration}: {configuration: Configuration}): MapLike | null {
  if (scope === null)
    return null;

  const scopeConfigurations = configuration.get(`npmScopes`);

  const scopeConfiguration = scopeConfigurations.get(scope);
  if (scopeConfiguration)
    return scopeConfiguration;

  if (scope === `jsr`)
    return JSR_DEFAULT_SCOPE_CONFIGURATION;

  return null;
}

export function getAuthConfiguration(registry: string, {configuration, ident}: {configuration: Configuration, ident?: Ident}): MapLike {
  const scopeConfiguration = ident && getScopeConfiguration(ident.scope, {configuration});

  if (scopeConfiguration?.get(`npmAuthIdent`) || scopeConfiguration?.get(`npmAuthToken`))
    return scopeConfiguration;

  const registryConfiguration = getRegistryConfiguration(registry, {configuration});

  // An entry that sets no auth field must not hide the top-level credentials
  if (registryConfiguration?.get(`npmAuthIdent`) || registryConfiguration?.get(`npmAuthToken`) || registryConfiguration?.get(`npmAlwaysAuth`))
    return registryConfiguration;

  return configuration;
}

export function getMinimalAgeGate(ident: Ident | null, {configuration}: {configuration: Configuration}): number {
  if (ident?.scope) {
    const scopeConfiguration = getScopeConfiguration(ident.scope, {configuration});
    const scopeGate = scopeConfiguration?.get(`npmMinimalAgeGate`);
    if (typeof scopeGate === `number`) {
      return scopeGate;
    }
  }

  return configuration.get(`npmMinimalAgeGate`);
}

function shouldBeQuarantined({configuration, ident, version, publishTimes}: IsPackageApprovedOptions) {
  const minimalAgeGate = getMinimalAgeGate(ident, {configuration});

  if (minimalAgeGate) {
    const versionTime = publishTimes?.[version];
    if (typeof versionTime === `undefined`)
      return true;

    const ageMinutes = (new Date().getTime() - new Date(versionTime).getTime()) / 60 / 1000;
    if (ageMinutes < minimalAgeGate) {
      return true;
    }
  }

  return false;
}

function checkIdent(ident: Ident, version: string, entry: string) {
  const validator = structUtils.tryParseDescriptor(entry);
  if (!validator)
    return false;

  if (validator.identHash !== ident.identHash && !micromatch.isMatch(structUtils.stringifyIdent(ident), structUtils.stringifyIdent(validator)))
    return false;

  if (validator.range === `unknown`)
    return true;

  const validatorRange = semverUtils.validRange(validator.range);
  if (!validatorRange)
    return false;

  if (!validatorRange.test(version))
    return false;

  return true;
}

export type IsPackageApprovedOptions = {
  configuration: Configuration;
  ident: Ident;
  version: string;
  publishTimes?: Record<string, string>;
};

function isPreapproved({configuration, ident, version}: IsPackageApprovedOptions) {
  return configuration.get(`npmPreapprovedPackages`).some(entry => {
    return checkIdent(ident, version, entry);
  });
}

export function isPackageApproved(params: IsPackageApprovedOptions) {
  return !shouldBeQuarantined(params) || isPreapproved(params);
}
