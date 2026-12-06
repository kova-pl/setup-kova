import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
  KEELC_PATH: 'keelc-path',
  SDK_DIR: 'sdk-dir',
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
const MAX_RELEASE_PAGES = 1000;
const INSTALL_RECORD = '.kova-install';
const CACHE_ARCHIVE_DIR = 'archives';
const CACHE_INSTALL_DIR = 'installs';
const RELEASE_TAG_PREFIX = 'release/v';
const VERSION_TAG_PREFIX = 'v';

/**
 * @typedef {object} KovaActionInputs
 * @property {ReturnType<typeof parseKovaVersion> & { tag?: string }} version Parsed version or channel selector.
 * @property {boolean} cache Whether local toolchain caching is enabled.
 * @property {string|undefined} token Optional GitHub token for release API requests.
 */

/**
 * @typedef {object} KovaActionResult
 * @property {string} version Exact resolved Kova version.
 * @property {string} target Canonical Kova release target.
 * @property {string} digest Lowercase SHA-256 digest of the verified archive.
 * @property {string} executablePath Absolute path to the installed Kova executable.
 * @property {string} [keelcPath] Absolute path to the installed keelc executable.
 * @property {string} [installDir] Absolute path to the installed toolchain root.
 * @property {boolean} cacheHit Whether the toolchain came from a valid local cache.
 */

/**
 * @typedef {Pick<KovaActionResult, 'executablePath' | 'installDir' | 'keelcPath'> & { cacheHit?: boolean }} KovaInstallation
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
 * }) => Promise<KovaInstallation>|KovaInstallation} [installRelease] Local installation override.
 * @property {(request: {
 *   release: ReturnType<typeof resolveReleaseManifest>,
 *   target: import('./platform.mjs').KovaTarget,
 *   inputs: KovaActionInputs,
 *   env: Record<string, string|undefined>,
 *   archivePath: string,
 * }) => Promise<string|void>|string|void} [downloadArchive] Archive downloader.
 * @property {(input: import('./cache.mjs').KovaAtomicInstallInput) => Promise<KovaInstallation>} [atomicInstall] Atomic cache installer.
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

  const { executablePath, installDir, keelcPath } = result;
  for (const outputPath of [installDir, keelcPath]) {
    if (outputPath !== undefined && (typeof outputPath !== 'string' || !path.isAbsolute(outputPath) || /[\0\r\n]/.test(outputPath))) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova installation output paths must be safe absolute paths.');
    }
  }

  const normalized = Object.freeze({
    version: version.value,
    target: result.target,
    digest,
    executablePath,
    cacheHit: Boolean(result.cacheHit),
    ...(installDir === undefined ? {} : { installDir }),
    ...(keelcPath === undefined ? {} : { keelcPath }),
  });

  await appendFile(env[KOVA_GITHUB_PATH_ENV], `${path.dirname(executablePath)}\n`);
  for (const [name, value] of kovaOutputEntries(normalized)) {
    await appendFile(env[KOVA_GITHUB_OUTPUT_ENV], `${name}=${value}\n`);
  }
  return normalized;
}

function kovaOutputEntries(result) {
  const names = KOVA_ACTION_OUTPUTS;
  const entries = [
    [names.VERSION, result.version],
    [names.TARGET, result.target],
    [names.DIGEST, result.digest],
    [names.KOVA_PATH, result.executablePath],
    [names.CACHE_HIT, String(result.cacheHit)],
  ];
  if (result.installDir !== undefined || result.keelcPath !== undefined) {
    entries.push([names.KEELC_PATH, result.keelcPath ?? '']);
  }
  if (result.installDir !== undefined) entries.push([names.SDK_DIR, result.installDir]);
  return entries;
}

/**
 * Parse GitHub Action inputs from the process environment.
 *
 * `version` and `channel` are mutually exclusive. Exact versions may carry an
 * explicit `v` or `release/v` tag prefix. When neither input is supplied,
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

  const version = parseKovaActionVersion(channelInput ?? versionInput ?? 'latest');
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
  const transport = dependencies.fetch ?? globalThis.fetch;
  const resolvedDependencies = transport === undefined
    ? dependencies
    : Object.freeze({ ...dependencies, fetch: transport });

  if (dependencies.installToolchain !== undefined) {
    if (typeof dependencies.installToolchain !== 'function') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action installToolchain dependency must be a function.');
    }

    result = await dependencies.installToolchain({ inputs, target, env });
  } else {
    result = await installToolchainFromRelease({ inputs, target, env, dependencies: resolvedDependencies });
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
    for (const [name, value] of kovaOutputEntries(normalized)) {
      await setOutput.call(dependencies, name, value);
    }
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
      ...installation,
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
  const installsRoot = path.join(cacheDir, CACHE_INSTALL_DIR);
  const layout = {
    archivePath: path.join(cacheDir, CACHE_ARCHIVE_DIR, `${cacheKey}.${release.format}`),
    installDir: path.join(installsRoot, cacheKey),
    installsRoot,
    cacheKey,
    temporaryRoot: inputs.cache ? undefined : cacheDir,
  };
  let installedSuccessfully = false;

  try {
    const archive = await ensureReleaseArchive({ release, inputs, env, dependencies, layout });

    try {
      const installed = await installVerifiedArchive({
        release,
        target,
        archivePath: archive.archivePath,
        layout,
        cache: inputs.cache,
        install: dependencies.atomicInstall ?? atomicInstallKovaToolchain,
      });

      installedSuccessfully = true;

      return Object.freeze({
        version: release.version,
        target: release.target,
        digest: release.digest,
        ...installed,
      });
    } finally {
      if (archive.cleanupPath !== undefined) {
        await rm(archive.cleanupPath, { force: true });
      }
    }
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

  if (reader === undefined) {
    const release = await fetchDefaultRelease({ inputs, target, env, dependencies });
    return validateResolvedRelease(release, target);
  }

  const document = await reader({ inputs, target, env });
  return normalizeReleaseDocument(document, target, inputs.version);
}

function normalizeReleaseDocument(document, target, selector) {
  if (!isResolvedRelease(document)) {
    const release = resolveReleaseManifest(document, target.id, undefined, { selector: selector.value });
    return validateResolvedRelease(release, target);
  }

  if (document.target !== target.id) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova resolved release target does not match the runner.');
  }

  const release = resolveReleaseManifest({
    version: document.version,
    channel: document.channel ?? document.distTag ?? document.dist_tag,
    prerelease: document.prerelease,
    assets: {
      [target.id]: {
        archive: document.archive,
        sha256: document.digest,
        url: document.url,
      },
    },
    checksums: [`${document.digest}  ${document.archive}`],
  }, target.id, undefined, { selector: selector.value });

  return validateResolvedRelease(release, target);
}

function isResolvedRelease(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.version === 'string' && typeof value.target === 'string' &&
    typeof value.digest === 'string' && typeof value.url === 'string' && typeof value.archive === 'string';
}

function validateResolvedRelease(value, target) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release reader must return a release object.');
  }

  const version = parseKovaVersion(value.version);

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova resolved release version must be exact.');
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

async function fetchDefaultRelease({ inputs, target, env, dependencies }) {
  const repository = readReleaseRepository(env, dependencies.resolveReleaseRepository);
  const transport = dependencies.fetch;

  if (typeof transport !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova Action requires a fetch implementation.');
  }

  const apiUrl = readGitHubApiUrl(env);
  const selector = inputs.version;
  const payload = selector.kind === 'exact'
    ? await fetchExactReleasePayload({
      apiUrl,
      repository,
      selector,
      token: inputs.token,
      transport,
    })
    : await requestReleaseCatalog({
      apiUrl,
      repository,
      token: inputs.token,
      transport,
    });
  const { record, version } = selectGitHubRelease(payload, selector, target);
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

    manifest = bindManifestToRelease(manifest, version);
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

  return resolveReleaseManifest(manifest, target.id, checksums, { selector: version });
}

async function fetchExactReleasePayload({ apiUrl, repository, selector, token, transport }) {
  const tags = selector.tag === undefined
    ? [`${VERSION_TAG_PREFIX}${selector.value}`, `${RELEASE_TAG_PREFIX}${selector.value}`]
    : [selector.tag];

  for (let index = 0; index < tags.length; index += 1) {
    const tag = tags[index];

    try {
      const payload = await requestJson({
        url: `${apiUrl}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`,
        token,
        transport,
        maxBytes: MAX_RELEASE_DOCUMENT_BYTES,
      });

      assertReleaseTag(payload, tag);
      return payload;
    } catch (error) {
      if (selector.tag === undefined && index === 0 && isMissingReleaseTag(error)) continue;
      throw error;
    }
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release tag lookup did not return a release.');
}

function assertReleaseTag(payload, expected) {
  const actual = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload.tag_name
    : undefined;

  if (actual !== expected) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release tag does not match the requested tag.', {
      details: { expected, actual },
    });
  }
}

function isMissingReleaseTag(error) {
  return error instanceof KovaError &&
    error.code === KOVA_ERROR_CODES.INVALID_VERSION &&
    error.details?.status === 404;
}

async function requestReleaseCatalog({ apiUrl, repository, token, transport }) {
  const records = [];
  const visited = new Set();
  let nextUrl = `${apiUrl}/repos/${repository}/releases?per_page=100`;

  while (nextUrl !== undefined) {
    if (visited.has(nextUrl)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release pagination contains a loop.');
    }

    if (visited.size >= MAX_RELEASE_PAGES) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release pagination exceeds the page limit.');
    }

    visited.add(nextUrl);
    const { value, response } = await requestJsonDocument({
      url: nextUrl,
      token,
      transport,
      maxBytes: MAX_RELEASE_DOCUMENT_BYTES,
    });

    if (!Array.isArray(value)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release catalog must be an array.');
    }

    records.push(...value);
    nextUrl = readNextReleasePage(response, nextUrl, apiUrl, repository);
  }

  return records;
}

function readNextReleasePage(response, currentUrl, apiUrl, repository) {
  const link = readResponseHeader(response, 'link');

  if (typeof link !== 'string' || link === '') return undefined;

  const match = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(link);

  if (match === null) return undefined;

  let next;

  try {
    next = new URL(match[1], currentUrl);
  } catch (cause) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release pagination URL is invalid.', { cause });
  }

  const api = new URL(apiUrl);
  const basePath = api.pathname.replace(/\/$/, '');
  const releasesPath = `${basePath}/repos/${repository}/releases`;
  const repositoryIdPath = new RegExp(`^${escapeRegExp(basePath)}/repositories/[0-9]+/releases/?$`);

  if (next.protocol !== 'https:' || next.origin !== api.origin ||
    (next.pathname !== releasesPath && !repositoryIdPath.test(next.pathname))) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release pagination URL is outside the configured API.');
  }

  next.hash = '';
  return next.href;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bindManifestToRelease(manifest, version) {
  const declared = [];
  const boundManifest = { ...manifest };

  for (const name of ['version', 'tag_name', 'tag']) {
    if (manifest[name] === undefined) continue;

    const raw = manifest[name];
    const text = typeof raw === 'string' ? raw.trim() : '';
    const normalized = normalizeReleaseTag(text);

    if (!declared.includes(normalized)) declared.push(normalized);
  }

  if (declared.length > 1) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release manifest contains conflicting version identities.', {
      details: { versions: declared },
    });
  }

  if (declared.length === 0) return { ...manifest, version };

  if (declared[0] !== version) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release manifest version does not match the selected release tag.', {
      details: { selected: version, manifest: declared[0] },
    });
  }

  for (const name of ['version', 'tag_name', 'tag']) {
    if (manifest[name] !== undefined) boundManifest[name] = version;
  }

  return boundManifest;
}

function selectGitHubRelease(payload, selector, target) {
  const records = Array.isArray(payload) ? payload : [payload];
  const recordsByVersion = new Map();
  const catalog = [];
  const selectionDigest = '0'.repeat(64);

  for (const record of records) {
    if (record === null || typeof record !== 'object' || Array.isArray(record) || record.draft === true) continue;

    let version;
    let tag;

    try {
      tag = releaseTagFromRecord(record);
      version = normalizeReleaseTag(tag);
    } catch {
      continue;
    }

    const existing = recordsByVersion.get(version);

    if (existing === undefined || (tag.startsWith(VERSION_TAG_PREFIX) && !existing.tag.startsWith(VERSION_TAG_PREFIX))) {
      recordsByVersion.set(version, { record, tag });
    }
  }

  for (const [version, { record }] of recordsByVersion) {
    // The resolver requires an asset to return the selected version. Only the
    // selected GitHub record supplies the real download URL and digest.
    const archive = `kova-v${version}-${target.id}.${target.archiveFormat}`;
    catalog.push({
      version,
      channel: record.prerelease === true ? 'nightly' : (record.channel ?? record.distTag ?? record.dist_tag),
      asset: {
        target: target.id,
        archive,
        sha256: selectionDigest,
        url: 'https://example.invalid/',
      },
      checksums: { [archive]: selectionDigest },
    });
  }

  const { version } = resolveReleaseManifest(catalog, target.id, undefined, { selector: selector.value });
  return { version, record: recordsByVersion.get(version).record };
}

function releaseTagFromRecord(record) {
  const raw = typeof record?.tag_name === 'string' ? record.tag_name : record?.name;

  if (typeof raw !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release index entry is missing a version tag.');
  }

  return raw.trim();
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

async function ensureReleaseArchive({ release, inputs, env, dependencies, layout }) {
  if (await fileHasDigest(layout.archivePath, release.digest)) {
    return { archivePath: layout.archivePath };
  }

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

      await verifyKovaDigest(release.digest, await hashFile(temporary));
    } else {
      const response = await requestWithRedirects({ url: release.url, token: inputs.token, transport: dependencies.fetch });
      const digest = await writeResponseToFile(response, temporary);
      verifyKovaDigest(release.digest, digest);
    }

    if (await fileHasDigest(layout.archivePath, release.digest)) {
      await rm(temporary, { force: true });
      return { archivePath: layout.archivePath };
    }

    try {
      await rename(temporary, layout.archivePath);
      return { archivePath: layout.archivePath };
    } catch (cause) {
      if (await fileHasDigest(layout.archivePath, release.digest)) {
        await rm(temporary, { force: true });
        return { archivePath: layout.archivePath };
      }

      if (await fileHasDigest(temporary, release.digest)) {
        return { archivePath: temporary, cleanupPath: temporary };
      }

      throw cause;
    }
  } catch (cause) {
    await rm(temporary, { force: true });
    throw cause;
  }
}

function targetDescriptorFor(target) {
  return KOVA_PLATFORMS[target];
}

async function installVerifiedArchive({ release, target, archivePath, layout, cache, install }) {
  const installAt = async (installDir) => validateInstallation(await install({
    target: release.target,
    archivePath,
    installDir,
    digest: release.digest,
    version: release.version,
  }), target);

  if (!cache) {
    return { ...await installAt(layout.installDir), cacheHit: false };
  }

  // Try published recovery directories first. The installer still verifies
  // each candidate against the archive before it can be reused.
  const directories = await findRecoveryDirectories(layout);

  for (const installDir of [...directories, layout.installDir]) {
    const status = await inspectCachedInstallation(installDir, release, target);

    if (status === 'invalid' || (status === 'missing' && installDir !== layout.installDir)) continue;

    try {
      const installed = await installAt(installDir);
      return {
        ...installed,
        cacheHit: status === 'candidate' && [
          path.join(installDir, target.executable),
          path.join(installDir, 'bin', target.executable),
        ].includes(installed.executablePath),
      };
    } catch (cause) {
      if (!isInstallDirectoryCollision(cause, installDir)) throw cause;
    }
  }

  // A published path can still be in use by another run. Recover at a vacant
  // path and leave the previous installation in place.
  const recoveryDir = path.join(layout.installsRoot, `${layout.cacheKey}.recovery-${randomUUID()}`);
  return { ...await installAt(recoveryDir), cacheHit: false };
}

function isInstallDirectoryCollision(error, installDir) {
  // The atomic installer preserves occupied directories and reports the
  // underlying rename or rmdir error when publication collides.
  return error instanceof KovaError && error.code === KOVA_ERROR_CODES.INVALID_ARGUMENT &&
    error.details.installDir === installDir && ['rename', 'rmdir'].includes(error.cause?.syscall) &&
    ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.cause?.code);
}

async function inspectCachedInstallation(installDir, release, target) {
  try {
    if (!(await lstat(installDir)).isDirectory()) return 'invalid';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }

  const record = path.join(installDir, INSTALL_RECORD);
  const identity = JSON.stringify([target.id, release.version, release.digest]);

  try {
    const recordInfo = await lstat(record);
    if (!recordInfo.isFile() || recordInfo.nlink !== 1 || recordInfo.size !== Buffer.byteLength(identity)) return 'invalid';
    if ((await readFile(record, 'utf8')) !== identity) return 'invalid';
    return 'candidate';
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return 'invalid';
    throw error;
  }
}

async function findRecoveryDirectories(layout) {
  let entries;

  try {
    entries = await readdir(layout.installsRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const prefix = `${layout.cacheKey}.recovery-`;
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => path.join(layout.installsRoot, entry.name))
    .sort();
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
    installDir: result.installDir,
    keelcPath: result.keelcPath,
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
  return (await requestJsonDocument({ url, token, transport, maxBytes })).value;
}

async function requestJsonDocument({ url, token, transport, maxBytes }) {
  const response = await requestWithRedirects({ url, token, transport });
  const text = await readResponseText(response, maxBytes);

  try {
    return { value: JSON.parse(text), response };
  } catch (cause) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release metadata is not valid JSON.', { cause });
  }
}

async function requestText({ url, token, transport, maxBytes }) {
  const response = await requestWithRedirects({ url, token, transport });
  return readResponseText(response, maxBytes);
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
        await cancelResponseBody(response);
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release redirect is missing a Location header.');
      }

      if (redirects === MAX_REDIRECTS) {
        await cancelResponseBody(response);
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request exceeded the redirect limit.');
      }

      await cancelResponseBody(response);
      current = new URL(location, current).href;
      continue;
    }

    if (response.status === 404) {
      await cancelResponseBody(response);
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release request returned 404.', {
        details: { status: response.status, url: current },
      });
    }

    if (response.status < 200 || response.status >= 300) {
      await cancelResponseBody(response);
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request failed.', {
        details: { status: response.status, url: current },
      });
    }

    return response;
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release request exceeded the redirect limit.');
}

async function readResponseText(response, maxBytes) {
  const chunks = [];
  let bytes = 0;

  for await (const chunk of readResponseChunks(response)) {
    bytes += chunk.byteLength;

    if (bytes > maxBytes) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova release metadata exceeds the size limit.');
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks, bytes).toString('utf8');
}

async function writeResponseToFile(response, file) {
  const hash = createHash('sha256');

  async function* hashingChunks() {
    for await (const chunk of readResponseChunks(response)) {
      hash.update(chunk);
      yield chunk;
    }
  }

  await pipeline(Readable.from(hashingChunks(), { objectMode: false }), createWriteStream(file, { flags: 'wx' }));
  return hash.digest('hex');
}

async function* readResponseChunks(response) {
  const body = response?.body;

  if (body !== undefined && body !== null) {
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      let completed = false;

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            completed = true;
            return;
          }

          yield responseChunkBuffer(value);
        }
      } finally {
        if (!completed) {
          try {
            await reader.cancel();
          } catch {}
        }
      }
    }

    if (typeof body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of body) yield responseChunkBuffer(chunk);
      return;
    }

    yield responseChunkBuffer(body);
    return;
  }

  if (typeof response?.arrayBuffer === 'function') {
    yield responseChunkBuffer(await response.arrayBuffer());
    return;
  }

  if (typeof response?.text === 'function') {
    yield Buffer.from(await response.text(), 'utf8');
    return;
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova transport response has no readable body.');
}

async function cancelResponseBody(response) {
  const body = response?.body;

  if (body === undefined || body === null) return;

  try {
    if (typeof body.cancel === 'function') {
      await body.cancel();
    } else if (typeof body.getReader === 'function') {
      await body.getReader().cancel();
    } else if (typeof body.destroy === 'function') {
      body.destroy();
    }
  } catch {}
}

function responseChunkBuffer(chunk) {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'Kova transport response returned an invalid body chunk.');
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

function parseKovaActionVersion(value) {
  if (typeof value !== 'string') return parseKovaVersion(value);

  const tag = value.trim();
  const prefix = tag.startsWith(RELEASE_TAG_PREFIX)
    ? RELEASE_TAG_PREFIX
    : tag.startsWith(VERSION_TAG_PREFIX)
      ? VERSION_TAG_PREFIX
      : undefined;

  if (prefix === undefined) return parseKovaVersion(tag);

  return Object.freeze({ value: normalizeReleaseTag(tag), floating: false, kind: 'exact', tag });
}

function normalizeReleaseTag(value) {
  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release tag must be a string.', {
      details: { value },
    });
  }

  const tag = value.trim();
  const versionText = tag.startsWith(RELEASE_TAG_PREFIX)
    ? tag.slice(RELEASE_TAG_PREFIX.length)
    : tag.startsWith(VERSION_TAG_PREFIX)
      ? tag.slice(VERSION_TAG_PREFIX.length)
      : tag;
  const version = parseKovaVersion(versionText);

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release tag must contain an exact SemVer version.', {
      details: { tag },
    });
  }

  return version.value;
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
