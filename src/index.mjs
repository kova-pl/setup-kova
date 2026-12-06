import { constants, createReadStream } from 'node:fs';
import { access, copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  atomicInstallKovaToolchain,
  buildKovaCacheKey,
  KOVA_CACHE_DIR_NAME,
  KOVA_CACHE_KEY_PREFIX,
  resolveKovaCacheDir,
} from './cache.mjs';
import {
  normalizeKovaDigest,
  parseKovaSha256Sums,
  parseKovaVersion,
  resolveKovaReleaseManifest as resolveReleaseManifest,
  verifyKovaDigest,
} from './manifest.mjs';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS, KovaError, resolveKovaTarget } from './platform.mjs';

export {
  atomicInstallKovaToolchain,
  buildKovaCacheKey,
  KOVA_CACHE_DIR_NAME,
  KOVA_CACHE_KEY_PREFIX,
  resolveKovaCacheDir,
};

/** Action input names declared by action.yml. */
export const KOVA_ACTION_INPUTS = Object.freeze({
  VERSION: 'version',
  CHANNEL: 'channel',
  CACHE: 'cache',
  TOKEN: 'token',
});

/** Action output names declared by action.yml. */
export const KOVA_ACTION_OUTPUTS = Object.freeze({
  VERSION: 'version',
  TARGET: 'target',
  DIGEST: 'digest',
  KOVA_PATH: 'kova-path',
  CACHE_HIT: 'cache-hit',
});

/** File written by GitHub Actions after a package manager mutates `PATH`. */
export const KOVA_GITHUB_PATH_ENV = 'GITHUB_PATH';

/** File written by GitHub Actions for Action step outputs. */
export const KOVA_GITHUB_OUTPUT_ENV = 'GITHUB_OUTPUT';

const DEFAULT_RELEASE_REPOSITORY = 'kova-pl/kova';
const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const MAX_RELEASE_DOCUMENT_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const INSTALL_RECORD = '.kova-install';
const CACHE_ARCHIVE_DIR = 'archives';
const CACHE_INSTALL_DIR = 'installs';

/**
 * @typedef {object} KovaActionInputs
 * @property {ReturnType<typeof parseKovaVersion>} version Parsed version or channel selector.
 * @property {boolean} cache Whether local toolchain caching is enabled.
 * @property {string|undefined} token Optional GitHub token for release API requests.
 */

/**
 * @typedef {object} KovaActionResult
 * @property {string} version Exact resolved Kova version.
 * @property {string} target Canonical Kova release target.
 * @property {string} digest Lowercase SHA-256 digest of the verified archive.
 * @property {string} executablePath Absolute path to the installed Kova executable.
 * @property {boolean} cacheHit Whether the toolchain came from a valid local cache.
 */

/**
 * @typedef {object} KovaActionDependencies
 * @property {() => import('./platform.mjs').KovaTarget} [resolveTarget] Host target resolver.
 * @property {(request: {
 *   inputs: KovaActionInputs,
 *   target: import('./platform.mjs').KovaTarget,
 *   env: Record<string, string|undefined>,
 * }) => Promise<unknown>|unknown} [fetchRelease] Release manifest/catalog reader.
 * @property {(request: {
 *   release: ReturnType<typeof resolveReleaseManifest>,
 *   target: import('./platform.mjs').KovaTarget,
 *   inputs: KovaActionInputs,
 *   env: Record<string, string|undefined>,
 * }) => Promise<{ executablePath: string, cacheHit?: boolean }>|{ executablePath: string, cacheHit?: boolean }} [installRelease] Local installation override.
 * @property {(request: {
 *   release: ReturnType<typeof resolveReleaseManifest>,
 *   target: import('./platform.mjs').KovaTarget,
 *   inputs: KovaActionInputs,
 *   env: Record<string, string|undefined>,
 *   archivePath: string,
 * }) => Promise<string|void>|string|void} [downloadArchive] Archive downloader.
 * @property {(input: import('./cache.mjs').KovaAtomicInstallInput) => Promise<{ executablePath: string, installDir: string }>} [atomicInstall] Atomic cache installer.
 * @property {(env?: Record<string, string|undefined>, home?: string) => string|undefined} [resolveCacheDir] Cache directory resolver.
 * @property {(env: Record<string, string|undefined>) => string|undefined} [resolveReleaseRepository] Release repository resolver.
 * @property {(url: string, init?: object) => Promise<KovaTransportResponse>} [fetch] HTTP transport.
 * @property {() => Promise<string>} [createTemporaryDirectory] Temporary directory creator.
 * @property {(directory: string) => Promise<void>} [removeDirectory] Temporary directory cleaner.
 * @property {(name: string, value: string) => void|Promise<void>} [setOutput] Action output writer.
 * @property {(file: string, content: string) => void|Promise<void>} [appendFile] Appends content to a runner file.
 */

/**
 * Minimal HTTP response accepted from the default or an injected transport.
 * @typedef {object} KovaTransportResponse
 * @property {number} status HTTP status code.
 * @property {string} [url] Final response URL.
 * @property {Record<string, unknown>|{ get(name: string): string|null }} [headers] Response headers.
 * @property {unknown} [body] Response body.
 * @property {() => Promise<string>} [text] Standard Response text reader.
 * @property {() => Promise<ArrayBuffer>} [arrayBuffer] Standard Response binary reader.
 */

/**
 * Apply a completed installation to the runner.
 *
 * `GITHUB_PATH` receives the directory containing the installed executable and
 * `GITHUB_OUTPUT` receives the declared Action outputs. The caller supplies
 * `appendFile` so this step remains testable without touching the runner.
 *
 * @param {KovaActionResult} result Installation result.
 * @param {Record<string, string|undefined>} env Runner environment.
 * @param {(file: string, content: string) => void|Promise<void>} appendFile File writer.
 * @returns {Promise<Readonly<KovaActionResult>>} Normalized result.
 * @throws {KovaError} `KOVA_INVALID_ACTION_INPUT` or `KOVA_INVALID_DIGEST` for invalid runner state.
 */
export async function applyKovaActionResult(result, env, appendFile) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova installToolchain must return a result object.');
  }

  if (typeof result.target !== 'string' || typeof result.version !== 'string' || typeof result.executablePath !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action result is missing version, target, or executablePath.');
  }

  if (!path.isAbsolute(result.executablePath) || containsLineBreak(result.executablePath)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova executable path must be a safe absolute path.');
  }

  if (typeof appendFile !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action appendFile dependency must be a function.');
  }

  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action environment must be an object.');
  }

  if (typeof env[KOVA_GITHUB_PATH_ENV] !== 'string' || env[KOVA_GITHUB_PATH_ENV] === '') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'GITHUB_PATH must identify the runner PATH file.');
  }

  if (typeof env[KOVA_GITHUB_OUTPUT_ENV] !== 'string' || env[KOVA_GITHUB_OUTPUT_ENV] === '') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'GITHUB_OUTPUT must identify the runner output file.');
  }

  const digest = normalizeKovaDigest(result.digest);
  const version = parseKovaVersion(result.version);

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova Action result version must be exact.', {
      details: { version: result.version },
    });
  }

  if (containsLineBreak(result.target)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action result target must not contain line breaks.');
  }

  await appendFile(env[KOVA_GITHUB_PATH_ENV], `${path.dirname(result.executablePath)}\n`);
  await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${formatKovaOutput(KOVA_ACTION_OUTPUTS.VERSION, version.value)}\n`);
  await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${formatKovaOutput(KOVA_ACTION_OUTPUTS.TARGET, result.target)}\n`);
  await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${formatKovaOutput(KOVA_ACTION_OUTPUTS.DIGEST, digest)}\n`);
  await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${formatKovaOutput(KOVA_ACTION_OUTPUTS.KOVA_PATH, result.executablePath)}\n`);
  await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${formatKovaOutput(KOVA_ACTION_OUTPUTS.CACHE_HIT, String(Boolean(result.cacheHit)))}\n`);

  return Object.freeze({
    version: version.value,
    target: result.target,
    digest,
    executablePath: result.executablePath,
    cacheHit: Boolean(result.cacheHit),
  });
}

/**
 * Parse GitHub Action inputs from the process environment.
 *
 * `version` and `channel` are mutually exclusive. When neither is supplied,
 * `latest` is selected. An empty cache input uses its default.
 *
 * @param {Record<string, string|undefined>} [env] Environment mapping.
 * @returns {Readonly<KovaActionInputs>} Validated action inputs.
 * @throws {KovaError} `KOVA_INVALID_ACTION_INPUT` or `KOVA_INVALID_VERSION`.
 */
export function parseKovaActionInputs(env = process.env) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action environment must be an object.');
  }

  const versionInput = readActionInput(env, ['INPUT_VERSION']);
  const channelInput = readActionInput(env, ['INPUT_CHANNEL']);

  if (versionInput !== undefined && channelInput !== undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Specify only one of the version or channel inputs.');
  }

  if (channelInput !== undefined && channelInput !== 'latest' && channelInput !== 'nightly') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova channel input must be latest or nightly.', {
      details: { channel: channelInput },
    });
  }

  const version = parseKovaVersion(channelInput ?? versionInput ?? 'latest');
  const cache = parseActionBoolean(readActionInput(env, ['INPUT_CACHE']) ?? 'true', KOVA_ACTION_INPUTS.CACHE);
  const token = readActionInput(env, ['INPUT_TOKEN']);

  return Object.freeze({ version, cache, token });
}

/**
 * Run the setup-kova Action through injectable side effects.
 *
 * The default dependency chain resolves one release identity, downloads the
 * exact archive, verifies its digest, installs it atomically, and only then
 * writes runner outputs. Tests can replace every external edge.
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   dependencies?: KovaActionDependencies,
 * }} [options]
 * @returns {Promise<Readonly<KovaActionResult>>} Installed toolchain result.
 * @throws {KovaError} Input validation, token, release, download, verification, or installation errors.
 */
export async function runKovaAction({ env = process.env, dependencies = {} } = {}) {
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action dependencies must be an object.');
  }

  validateOptionalDependencies(dependencies);
  const inputs = parseKovaActionInputs(env);
  const resolveTarget = dependencies.resolveTarget ?? resolveKovaTarget;

  if (typeof resolveTarget !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action resolveTarget dependency must be a function.');
  }

  const target = await resolveTarget();

  if (target === null || typeof target !== 'object' || typeof target.id !== 'string' ||
    !Object.hasOwn(KOVA_PLATFORMS, target.id) || KOVA_PLATFORMS[target.id].id !== target.id) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_PLATFORM, 'Kova Action target resolver must return a supported target.');
  }

  let result;

  if (dependencies.installToolchain !== undefined) {
    if (typeof dependencies.installToolchain !== 'function') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action installToolchain dependency must be a function.');
    }

    result = await dependencies.installToolchain({ inputs, target, env });
  } else {
    result = await installToolchainFromRelease({ inputs, target, env, dependencies });
  }

  if (result?.target !== target.id) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action result target does not match the resolved target.', {
      details: { expected: target.id, actual: result?.target },
    });
  }

  const appendFile = dependencies.appendFile ?? appendGitHubFile;
  const normalized = await applyKovaActionResult(result, env, appendFile);
  const setOutput = dependencies.setOutput;

  if (setOutput !== undefined) {
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.VERSION, normalized.version);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.TARGET, normalized.target);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.DIGEST, normalized.digest);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.KOVA_PATH, normalized.executablePath);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.CACHE_HIT, String(normalized.cacheHit));
  }

  return normalized;
}

async function installToolchainFromRelease({ inputs, target, env, dependencies }) {
  const release = await resolveActionRelease({ inputs, target, env, dependencies });
  const installer = dependencies.installRelease;

  if (installer !== undefined) {
    const installation = validateInstallation(await installer({ release, target, inputs, env }), target);

    return Object.freeze({
      version: release.version,
      target: release.target,
      digest: release.digest,
      executablePath: installation.executablePath,
      cacheHit: Boolean(installation.cacheHit),
    });
  }

  const cacheDir = inputs.cache
    ? (dependencies.resolveCacheDir ?? resolveKovaCacheDir)(env)
    : await (dependencies.createTemporaryDirectory ?? createTemporaryDirectory)();

  if (typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Could not resolve an absolute Kova cache directory.');
  }

  const cacheKey = buildKovaCacheKey({
    target: release.target,
    version: release.version,
    digest: release.digest,
  });
  const layout = {
    archivePath: path.join(cacheDir, CACHE_ARCHIVE_DIR, `${cacheKey}.${release.format}`),
    installDir: path.join(cacheDir, CACHE_INSTALL_DIR, cacheKey),
    temporaryRoot: inputs.cache ? undefined : cacheDir,
  };
  const cached = await inspectCachedInstallation(layout.installDir, release, target, inputs.cache);
  let installedSuccessfully = false;

  try {
    const archivePath = await ensureReleaseArchive({ release, inputs, env, dependencies, layout });
    const install = dependencies.atomicInstall ?? atomicInstallKovaToolchain;

    if (typeof install !== 'function') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action atomicInstall dependency must be a function.');
    }

    const installed = validateInstallation(await install({
      target: release.target,
      archivePath,
      installDir: layout.installDir,
      digest: release.digest,
      version: release.version,
    }), target);

    installedSuccessfully = true;

    return Object.freeze({
      version: release.version,
      target: release.target,
      digest: release.digest,
      executablePath: installed.executablePath,
      cacheHit: cached !== undefined && installed.executablePath === cached.executablePath,
    });
  } finally {
    if (layout.temporaryRoot !== undefined && !installedSuccessfully) {
      const remove = dependencies.removeDirectory ?? removeTemporaryDirectory;

      try {
        await remove(layout.temporaryRoot);
      } catch (cause) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Could not clean up the Kova install directory.', {
          cause,
          details: { directory: layout.temporaryRoot },
        });
      }
    }
  }
}

async function resolveActionRelease({ inputs, target, env, dependencies }) {
  const reader = dependencies.fetchRelease;
  let document;

  if (reader !== undefined) {
    document = await reader({ inputs, target, env });
  } else {
    document = await fetchDefaultRelease({ inputs, target, env, dependencies });
  }

  return normalizeReleaseDocument(document, target, inputs.version);
}

function normalizeReleaseDocument(document, target, selector) {
  let release = document;

  if (!isResolvedRelease(document)) {
    release = resolveReleaseManifest(document, target.id, undefined, { selector: selector.value });
  }

  return validateResolvedRelease(release, target, selector);
}

function isResolvedRelease(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.version === 'string' && typeof value.target === 'string' &&
    typeof value.digest === 'string' && typeof value.url === 'string' && typeof value.archive === 'string';
}

function validateResolvedRelease(value, target, selector) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release reader must return a release object.');
  }

  const version = parseKovaVersion(value.version);

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova resolved release version must be exact.');
  }

  if (!versionMatchesSelector(version.value, selector)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova resolved release version does not match the requested version.');
  }

  if (value.target !== target.id) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova resolved release target does not match the runner.');
  }

  if (typeof value.archive !== 'string' || value.archive === '' || /[/\\\r\n]/.test(value.archive)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova resolved release archive must be a bare file name.');
  }

  const digest = normalizeKovaDigest(value.digest);
  const expectedArchive = `kova-v${version.value}-${target.id}.${target.archiveFormat}`;

  if (value.archive !== expectedArchive) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova resolved release archive does not match its version and target.');
  }

  if (!isHttpsUrl(value.url)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova resolved release URL must be an absolute HTTPS URL.');
  }

  return Object.freeze({
    version: version.value,
    target: target.id,
    digest,
    archive: value.archive,
    url: value.url,
    format: target.archiveFormat,
  });
}

function versionMatchesSelector(version, selector) {
  if (selector.kind === 'latest') return !hasPrerelease(version);
  if (selector.kind === 'nightly') return hasPrerelease(version);
  if (selector.kind === 'exact') return version === selector.value;

  const parts = selector.value.split('.');

  if (parts.length === 2 || (parts.length === 3 && parts[2] === 'x')) {
    return !hasPrerelease(version) && version.startsWith(`${parts[0]}.${parts[1]}.`);
  }

  if (parts.length === 4 && parts[3] === 'x') {
    return version === `${parts[0]}.${parts[1]}.${parts[2]}` ||
      (!hasPrerelease(version) && version.startsWith(`${parts[0]}.${parts[1]}.${parts[2]}.`)) ||
      version.startsWith(`${parts[0]}.${parts[1]}.${parts[2]}-`);
  }

  return false;
}

async function fetchDefaultRelease({ inputs, target, env, dependencies }) {
  const repository = readReleaseRepository(env, dependencies.resolveReleaseRepository);
  const transport = dependencies.fetch ?? globalThis.fetch;

  if (typeof transport !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action requires a fetch implementation.');
  }

  const apiUrl = readGitHubApiUrl(env);
  const selector = inputs.version;
  const endpoint = selector.kind === 'exact'
    ? `${apiUrl}/repos/${repository}/releases/tags/v${selector.value}`
    : `${apiUrl}/repos/${repository}/releases?per_page=100`;
  const payload = await requestJson({
    url: endpoint,
    token: inputs.token,
    transport,
    maxBytes: MAX_RELEASE_DOCUMENT_BYTES,
  });
  const record = selectGitHubRelease(payload, selector, repository);
  const version = releaseVersionFromRecord(record);
  const checksums = new Map();

  for (const asset of Array.isArray(record.assets) ? record.assets : []) {
    if (typeof asset?.name !== 'string' || typeof asset?.digest !== 'string') continue;

    try {
      checksums.set(asset.name, normalizeKovaDigest(asset.digest));
    } catch {
      // An unusable API digest is ignored; SHA256SUMS.txt remains authoritative.
    }
  }

  const manifestAsset = findReleaseAsset(record, 'manifest.json');
  const sumsAsset = findReleaseAsset(record, 'SHA256SUMS.txt');
  let manifest;
  let sumsText;

  if (manifestAsset !== undefined) {
    const response = await requestText({
      url: readAssetUrl(manifestAsset),
      token: inputs.token,
      transport,
      maxBytes: MAX_RELEASE_DOCUMENT_BYTES,
    });

    try {
      manifest = JSON.parse(response);
    } catch (cause) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release manifest is not valid JSON.', { cause });
    }

    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release manifest must be an object.');
    }

    if (manifest.version === undefined) manifest = { ...manifest, version };
  }

  if (sumsAsset !== undefined) {
    sumsText = await requestText({
      url: readAssetUrl(sumsAsset),
      token: inputs.token,
      transport,
      maxBytes: MAX_RELEASE_DOCUMENT_BYTES,
    });

    for (const [archive, digest] of parseKovaSha256Sums(sumsText)) {
      checksums.set(archive, digest);
    }
  }

  if (manifest === undefined) {
    manifest = {
      version,
      assets: syntheticReleaseAssets(version, record, checksums),
    };
  }

  return resolveReleaseManifest(manifest, target.id, checksums, { selector: selector.value });
}

function selectGitHubRelease(payload, selector, repository) {
  const records = Array.isArray(payload) ? payload : [payload];

  if (records.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, `Could not find Kova release ${selector.value}.`);
  }

  const candidates = [];

  for (const record of records) {
    if (record === null || typeof record !== 'object' || Array.isArray(record) || record.draft === true) continue;

    let version;

    try {
      version = releaseVersionFromRecord(record);
    } catch {
      continue;
    }

    if (!versionMatchesSelector(version, selector)) continue;

    if (selector.kind === 'latest' && hasPrerelease(version)) continue;
    if (selector.kind === 'nightly' && !hasPrerelease(version)) continue;

    candidates.push({ record, version, prerelease: hasPrerelease(version) });
  }

  if (candidates.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, `Could not find Kova release ${selector.value} in ${repository}.`, {
      details: { selector: selector.value },
    });
  }

  if (selector.kind === 'wildcard') {
    const stable = candidates.filter((candidate) => !candidate.prerelease);

    if (stable.length > 0) {
      candidates.splice(0, candidates.length, ...stable);
    }
  }

  candidates.sort((left, right) => compareSemver(right.version, left.version));

  if (candidates.length > 1 && compareSemver(candidates[0].version, candidates[1].version) === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release index contains an ambiguous matching release.', {
      details: { versions: [candidates[0].version, candidates[1].version] },
    });
  }

  return candidates[0].record;
}

function releaseVersionFromRecord(record) {
  const raw = typeof record?.tag_name === 'string' ? record.tag_name : record?.name;

  if (typeof raw !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release index entry is missing a version tag.');
  }

  const version = parseKovaVersion(raw.trim().replace(/^v/, ''));

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release index entry must contain an exact SemVer version.');
  }

  return version.value;
}

function findReleaseAsset(record, name) {
  if (!Array.isArray(record?.assets)) return undefined;

  return record.assets.find((asset) => typeof asset?.name === 'string' && asset.name === name);
}

function readAssetUrl(asset) {
  const value = asset?.browser_download_url ?? asset?.url;

  if (typeof value !== 'string' || !isHttpsUrl(value)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release asset URL must be an absolute HTTPS URL.');
  }

  return value;
}

function syntheticReleaseAssets(version, record, checksums) {
  const result = [];
  const available = Array.isArray(record.assets) ? record.assets : [];

  for (const [targetId, platform] of Object.entries(KOVA_PLATFORMS)) {
    const archive = `kova-v${version}-${targetId}.${platform.archiveFormat}`;
    const asset = available.find((candidate) => candidate?.name === archive);

    if (asset === undefined) continue;

    const digest = checksums.get(archive);

    if (digest === undefined) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, `Release asset is missing a SHA-256 digest: ${archive}`);
    }

    result.push({
      target: targetId,
      archive,
      sha256: digest,
      url: readAssetUrl(asset),
    });
  }

  return result;
}

function hasPrerelease(version) {
  return version.split('+', 1)[0].includes('-');
}

function compareSemver(left, right) {
  const leftParsed = parseComparableSemver(left);
  const rightParsed = parseComparableSemver(right);

  for (const field of ['major', 'minor', 'patch']) {
    const compared = compareNumericText(leftParsed[field], rightParsed[field]);

    if (compared !== 0) return compared;
  }

  if (leftParsed.prerelease.length === 0 && rightParsed.prerelease.length === 0) return 0;
  if (leftParsed.prerelease.length === 0) return 1;
  if (rightParsed.prerelease.length === 0) return -1;

  const length = Math.max(leftParsed.prerelease.length, rightParsed.prerelease.length);

  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = leftParsed.prerelease[index];
    const rightIdentifier = rightParsed.prerelease[index];

    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;

    const leftNumeric = /^\d+$/.test(leftIdentifier);
    const rightNumeric = /^\d+$/.test(rightIdentifier);

    if (leftNumeric && rightNumeric) {
      const compared = compareNumericText(leftIdentifier, rightIdentifier);
      if (compared !== 0) return compared;
      continue;
    }

    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;

    const compared = leftIdentifier < rightIdentifier ? -1 : leftIdentifier > rightIdentifier ? 1 : 0;
    if (compared !== 0) return compared;
  }

  return 0;
}

function parseComparableSemver(version) {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);

  if (match === null) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release version must be exact SemVer.');
  }

  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4]?.split('.') ?? [],
  };
}

function compareNumericText(left, right) {
  const normalizedLeft = left.replace(/^0+/, '') || '0';
  const normalizedRight = right.replace(/^0+/, '') || '0';

  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length < normalizedRight.length ? -1 : 1;
  }

  return normalizedLeft < normalizedRight ? -1 : normalizedLeft > normalizedRight ? 1 : 0;
}

async function ensureReleaseArchive({ release, inputs, env, dependencies, layout }) {
  if (await fileHasDigest(layout.archivePath, release.digest)) {
    return layout.archivePath;
  }

  await rm(layout.archivePath, { force: true });
  await mkdir(path.dirname(layout.archivePath), { recursive: true });
  const temporary = `${layout.archivePath}.${randomUUID()}.download`;

  try {
    if (typeof dependencies.downloadArchive === 'function') {
      const downloaded = await dependencies.downloadArchive({
        release,
        target: targetDescriptorFor(release.target),
        inputs,
        env,
        archivePath: temporary,
      });
      const source = typeof downloaded === 'string' ? downloaded : temporary;

      if (!path.isAbsolute(source)) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova downloadArchive must return an absolute archive path.');
      }

      if (source !== temporary) {
        await copyFile(source, temporary);
      }
    } else {
      const response = await requestWithRedirects({ url: release.url, token: inputs.token, transport: dependencies.fetch });
      await writeFile(temporary, await readResponseBytes(response));
    }

    await verifyKovaDigest(release.digest, await hashFile(temporary));

    if (await fileHasDigest(layout.archivePath, release.digest)) {
      return layout.archivePath;
    }

    try {
      await rename(temporary, layout.archivePath);
    } catch (cause) {
      if (!(await fileHasDigest(layout.archivePath, release.digest))) throw cause;
    }

    return layout.archivePath;
  } finally {
    await rm(temporary, { force: true });
  }
}

function targetDescriptorFor(target) {
  return KOVA_PLATFORMS[target];
}

async function inspectCachedInstallation(installDir, release, target, cacheEnabled) {
  if (!cacheEnabled) return undefined;

  const executablePath = path.join(installDir, target.executable);
  const identity = JSON.stringify([target.id, release.version, release.digest]);

  try {
    if (!(await lstat(installDir)).isDirectory()) return undefined;
    if ((await readFile(path.join(installDir, INSTALL_RECORD), 'utf8')) !== identity) return undefined;
    const info = await lstat(executablePath);

    if (!info.isFile() || info.nlink !== 1 || info.size === 0) return undefined;
    if (process.platform !== 'win32' && ((info.mode & 0o7777) !== 0o755 || !(await accessible(executablePath)))) {
      return undefined;
    }

    return { executablePath, hash: await hashFile(executablePath) };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return undefined;
    throw error;
  }
}

async function accessible(file) {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function validateInstallation(result, target) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova installer must return an object.');
  }

  if (typeof result.executablePath !== 'string' || !path.isAbsolute(result.executablePath)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova installer must return an absolute executable path.');
  }

  if (path.basename(result.executablePath) !== target.executable) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova installer returned an unexpected executable name.');
  }

  return Object.freeze({
    executablePath: result.executablePath,
    cacheHit: typeof result.cacheHit === 'boolean' ? result.cacheHit : undefined,
  });
}

async function fileHasDigest(file, digest) {
  try {
    if (!(await lstat(file)).isFile()) return false;
    return await hashFile(file) === digest;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function createTemporaryDirectory() {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  return mkdtemp(path.join(tmpdir(), 'setup-kova-'));
}

async function removeTemporaryDirectory(directory) {
  const { rm } = await import('node:fs/promises');
  await rm(directory, { recursive: true, force: true });
}

async function requestJson({ url, token, transport, maxBytes }) {
  const text = await requestText({ url, token, transport, maxBytes });

  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release metadata is not valid JSON.', { cause });
  }
}

async function requestText({ url, token, transport, maxBytes }) {
  const response = await requestWithRedirects({ url, token, transport });
  const text = await readResponseText(response);

  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release metadata exceeds the size limit.');
  }

  return text;
}

async function requestWithRedirects({ url, token, transport }) {
  let current = url;

  if (typeof transport !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action requires a fetch implementation.');
  }

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (!isHttpsUrl(current)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request URL must use HTTPS.');
    }

    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'setup-kova',
    };

    if (typeof token === 'string' && token !== '' && isTrustedReleaseUrl(current)) {
      headers.Authorization = `Bearer ${token}`;
    }

    let response;

    try {
      response = await transport(current, { method: 'GET', redirect: 'manual', headers });
    } catch (cause) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release transport failed.', { cause });
    }

    if (!response || typeof response.status !== 'number') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release transport returned an invalid response.');
    }

    if (response.status >= 300 && response.status < 400) {
      const location = readResponseHeader(response, 'location');

      if (typeof location !== 'string' || location === '') {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release redirect is missing a Location header.');
      }

      if (redirects === MAX_REDIRECTS) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request exceeded the redirect limit.');
      }

      current = new URL(location, current).href;
      continue;
    }

    if (response.status === 404) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release request returned 404.', {
        details: { url: current },
      });
    }

    if (response.status < 200 || response.status >= 300) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request failed.', {
        details: { status: response.status, url: current },
      });
    }

    return response;
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request exceeded the redirect limit.');
}

async function readResponseText(response) {
  if (typeof response.text === 'function') {
    return response.text();
  }

  if (typeof response.body === 'string') {
    return response.body;
  }

  if (response.body instanceof Uint8Array) {
    return Buffer.from(response.body).toString('utf8');
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova transport response has no readable text body.');
}

async function readResponseBytes(response) {
  if (typeof response.arrayBuffer === 'function') {
    return new Uint8Array(await response.arrayBuffer());
  }

  if (typeof response.body === 'string') {
    return Buffer.from(response.body, 'utf8');
  }

  if (response.body instanceof Uint8Array) {
    return response.body;
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova transport response has no readable binary body.');
}

function readResponseHeader(response, name) {
  const headers = response?.headers;

  if (headers === undefined || headers === null) return undefined;

  if (typeof headers.get === 'function') {
    return headers.get(name) ?? undefined;
  }

  const target = name.toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value[0] : value;
    }
  }

  return undefined;
}

function isTrustedReleaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'api.github.com');
  } catch {
    return false;
  }
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function readReleaseRepository(env, resolver) {
  const configured = typeof resolver === 'function' ? resolver(env) : env.KOVA_RELEASE_REPOSITORY;
  const repository = typeof configured === 'string' && configured.trim() !== ''
    ? configured.trim()
    : DEFAULT_RELEASE_REPOSITORY;

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release repository must be owner/name.', {
      details: { repository },
    });
  }

  return repository;
}

function readGitHubApiUrl(env) {
  const configured = env.KOVA_GITHUB_API_URL;

  if (configured === undefined || configured === '') return DEFAULT_GITHUB_API_URL;
  if (!isHttpsUrl(configured)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'KOVA_GITHUB_API_URL must be an absolute HTTPS URL.');
  }

  return configured.replace(/\/$/, '');
}

function validateOptionalDependencies(dependencies) {
  for (const name of ['resolveTarget', 'fetchRelease', 'installRelease', 'downloadArchive', 'atomicInstall',
    'resolveCacheDir', 'resolveReleaseRepository', 'fetch', 'createTemporaryDirectory', 'removeDirectory',
    'setOutput', 'appendFile']) {
    if (dependencies[name] !== undefined && typeof dependencies[name] !== 'function') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, `Kova Action ${name} dependency must be a function.`);
    }
  }
}

function containsLineBreak(value) {
  return /[\r\n]/.test(value);
}

/** @param {Record<string, string|undefined>} env @param {string[]} names @returns {string|undefined} */
function readActionInput(env, names) {
  for (const name of names) {
    const value = env[name];

    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }

  return undefined;
}

/** @param {string} value @param {string} name @returns {boolean} */
function parseActionBoolean(value, name) {
  const normalized = value.toLowerCase();

  if (normalized === 'true') return true;
  if (normalized === 'false') return false;

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, `Kova ${name} input must be true or false.`, {
    details: { value },
  });
}

/** @param {string} name @param {string} value @returns {string} */
function formatKovaOutput(name, value) {
  return `${name}=${value.replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D')}`;
}

/** @param {string} file @param {string} content @returns {Promise<void>} */
async function appendGitHubFile(file, content) {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(file, content, 'utf8');
}

/** @returns {boolean} */
function isDirectExecution() {
  if (typeof process.argv[1] !== 'string') return false;

  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runKovaAction().catch((error) => {
    const token = readActionInput(process.env, ['INPUT_TOKEN']);
    let message;

    if (error instanceof KovaError) {
      message = `${error.code}: ${error.message}`;
    } else if (error instanceof Error) {
      message = `${error.name}: ${error.message}`;
    } else {
      message = String(error);
    }

    if (typeof token === 'string' && token !== '') {
      message = message.replaceAll(token, '[REDACTED]');
    }

    console.error(`setup-kova: ${message}`);
    process.exitCode = 1;
  });
}
