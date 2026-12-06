import { isDeepStrictEqual } from 'node:util';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS, KovaError } from './platform.mjs';

/** Maximum accepted release manifest size, in bytes. */
export const KOVA_MANIFEST_MAX_BYTES = 1024 * 1024;

/** Maximum accepted checksum manifest size, in bytes. */
export const KOVA_SHA256SUMS_MAX_BYTES = 256 * 1024;

/** Prefix for every signed Kova release archive. */
export const KOVA_ARCHIVE_PREFIX = 'kova-v';

const SEMVER_NUMBER = '(?:0|[1-9][0-9]*)';
const SEMVER_PRERELEASE_IDENTIFIER = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_PRERELEASE = `${SEMVER_PRERELEASE_IDENTIFIER}(?:\\.${SEMVER_PRERELEASE_IDENTIFIER})*`;
const SEMVER_BUILD = `[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*`;
const EXACT_SEMVER_PATTERN = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE})?(?:\\+${SEMVER_BUILD})?$`,
);
const EXACT_SEMVER_CAPTURE = new RegExp(
  `^(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})(?:-(${SEMVER_PRERELEASE}))?(?:\\+(${SEMVER_BUILD}))?$`,
);
const WILDCARD_VERSION_PATTERN = new RegExp(
  `^(?:${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.x|${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.x|${SEMVER_NUMBER}\\.${SEMVER_NUMBER})$`,
);
const DEFAULT_KOVA_RELEASE_REPOSITORY = 'kova-pl/kova';

/**
 * @typedef {object} KovaReleaseAsset
 * @property {string} target Canonical target ID.
 * @property {string} archive File name, never a path.
 * @property {string} digest Lowercase 64-character SHA-256 digest.
 * @property {string} url Absolute HTTPS download URL.
 * @property {string} format Archive format (`tar.gz` or `zip`).
 */

/**
 * @typedef {object} KovaRelease
 * @property {string} version Exact SemVer version without a `v` prefix.
 * @property {string} target Canonical target ID.
 * @property {string} digest Lowercase SHA-256 digest of the archive.
 * @property {string} archive File name of the archive.
 * @property {string} url Absolute HTTPS download URL.
 * @property {string} format Archive format (`tar.gz` or `zip`).
 */

/**
 * Parse a user-provided version or channel selector.
 *
 * Accepted values are `latest`, `nightly`, exact SemVer (`0.4.3`), or a
 * constrained minor/patch wildcard (`0.4.x`, `0.4`, `0.4.1.x`).
 *
 * @param {unknown} value Action `version` or `channel` input.
 * @returns {{ value: string, floating: boolean, kind: 'latest'|'nightly'|'exact'|'wildcard' }}
 * @throws {KovaError} `KOVA_INVALID_VERSION` for malformed selectors.
 */
export function parseKovaVersion(value) {
  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova version must be a string.', {
      details: { value },
    });
  }

  const selector = value.trim();

  if (selector === 'latest' || selector === 'nightly') {
    return Object.freeze({ value: selector, floating: true, kind: selector });
  }

  if (EXACT_SEMVER_PATTERN.test(selector)) {
    return Object.freeze({ value: selector, floating: false, kind: 'exact' });
  }

  if (WILDCARD_VERSION_PATTERN.test(selector)) {
    return Object.freeze({ value: selector, floating: true, kind: 'wildcard' });
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, `Invalid Kova version selector: ${selector}`, {
    details: { value: selector },
  });
}

/**
 * Normalize a SHA-256 digest.
 *
 * Accepts either a bare 64-character hex digest or the conventional
 * `sha256:<hex>` spelling. Digest values are case-insensitive and are always
 * returned lowercase so cache keys cannot diverge by casing.
 *
 * @param {unknown} value Digest text.
 * @returns {string} Lowercase 64-character SHA-256 digest.
 * @throws {KovaError} `KOVA_INVALID_DIGEST` for malformed or truncated digests.
 */
export function normalizeKovaDigest(value) {
  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Kova digest must be a string.', {
      details: { value },
    });
  }

  const match = /^(?:sha256:)?([a-fA-F0-9]{64})$/i.exec(value.trim());

  if (match === null) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Kova digest must be a SHA-256 hex digest.', {
      details: { value },
    });
  }

  return match[1].toLowerCase();
}

/**
 * Parse one `<64 hex characters><two spaces><file name>` checksum line.
 * Optional `*` binary markers are accepted for common checksum tools.
 *
 * @param {string} line One non-empty checksum line.
 * @returns {{ digest: string, archive: string }}
 * @throws {KovaError} `KOVA_INVALID_DIGEST` or `KOVA_INVALID_ARGUMENT`.
 */
export function parseKovaChecksumLine(line) {
  if (typeof line !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Checksum line must be a string.');
  }

  const match = /^([a-fA-F0-9]{64}) (?:[ *])([^/\\\r\n]+)$/.exec(line.trimEnd());

  if (match === null) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Malformed SHA256SUMS.txt line.', {
      details: { line },
    });
  }

  return Object.freeze({
    digest: normalizeKovaDigest(match[1]),
    archive: match[2],
  });
}

/**
 * Index a `SHA256SUMS.txt` document by archive name. Duplicate archive names,
 * paths, traversal segments, blank commentary, and malformed records are rejected.
 *
 * @param {string} text Full checksum document.
 * @returns {ReadonlyMap<string, string>} Archive name to lowercase digest.
 * @throws {KovaError} `KOVA_INVALID_DIGEST` for malformed or duplicate entries.
 */
export function parseKovaSha256Sums(text) {
  if (typeof text !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'SHA256SUMS.txt content must be a string.');
  }

  if (Buffer.byteLength(text, 'utf8') > KOVA_SHA256SUMS_MAX_BYTES) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'SHA256SUMS.txt exceeds the size limit.');
  }

  const entries = new Map();
  const content = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = content.split(/\r?\n/).filter((line) => line !== '');

  for (const line of lines) {
    const { digest, archive } = parseKovaChecksumLine(line);

    if (entries.has(archive)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, `Duplicate checksum entry: ${archive}`, {
        details: { archive },
      });
    }

    entries.set(archive, digest);
  }

  if (entries.size === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'SHA256SUMS.txt contains no entries.');
  }

  return entries;
}

/**
 * Validate and select a release asset from a release manifest or release index.
 *
 * The legacy manifest contract remains supported:
 *
 * ```json
 * {
 *   "version": "0.4.3",
 *   "assets": [
 *     { "target": "linux-x86_64", "archive": "kova-v0.4.3-linux-x86_64.tar.gz",
 *       "sha256": "...", "url": "https://github.com/..." }
 *   ]
 * }
 * ```
 *
 * The selected release identity is resolved exactly once. Every later asset
 * and checksum lookup uses that same exact version, so a concurrently moving
 * channel pointer cannot mix assets from different releases.
 *
 * @param {string|object|Array<object>} input Parsed manifest, request, or release index.
 * @param {string} [target] Canonical target ID.
 * @param {Map<string, string>|object|string|Array} [checksums] Result of
 * {@link parseKovaSha256Sums}, raw checksum text, or an equivalent digest mapping.
 * @param {string|object} [options] Optional selector or request overrides.
 * @param {string} [actualDigest] Optional SHA-256 computed from downloaded bytes.
 * @returns {KovaRelease} Exact version, target, digest, archive, URL, and format.
 * @throws {KovaError} `KOVA_INVALID_VERSION`, `KOVA_INVALID_DIGEST`,
 * `KOVA_UNSUPPORTED_PLATFORM`, or `KOVA_INVALID_ARGUMENT`.
 */
export function resolveKovaReleaseManifest(input, target, checksums, options = undefined, actualDigest = undefined) {
  const request = normalizeKovaReleaseRequest(input, target, checksums, options, actualDigest);
  const targetId = request.target;

  if (typeof targetId !== 'string' || targetId.trim() === '') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_PLATFORM, 'Kova target must be a non-empty string.');
  }

  const platform = Object.hasOwn(KOVA_PLATFORMS, targetId) ? KOVA_PLATFORMS[targetId] : undefined;

  if (platform === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM, `Kova target is not supported: ${targetId}.`, {
      details: { target: targetId, supported: Object.keys(KOVA_PLATFORMS) },
    });
  }

  const release = resolveKovaReleaseIdentity(request);
  const manifest = release.manifest;

  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release manifest must be an object.');
  }

  if (manifest.schema_version !== undefined && manifest.schema_version !== 1) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest uses an unsupported schema version.', {
      details: { schema_version: manifest.schema_version },
    });
  }

  const selected = selectKovaReleaseAsset(manifest, release.version, targetId, platform, request.baseUrl, release.baseUrl);
  const archive = selected.archive;
  assertKovaArchiveName(archive);
  const expectedArchive = `${KOVA_ARCHIVE_PREFIX}${release.version}-${targetId}.${platform.archiveFormat}`;

  if (archive !== expectedArchive) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset file name does not match version and target.', {
      details: { archive, expected: expectedArchive },
    });
  }

  const assetDigest = readKovaAssetDigest(selected.asset);

  if (assetDigest === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Release asset is missing a SHA-256 digest.', {
      details: { archive },
    });
  }

  const checksumEntries = collectKovaChecksums([
    ...request.checksumSources,
    ...release.checksumSources,
  ]);
  const checksumDigest = checksumEntries.get(archive);

  if (checksumDigest === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, `Release asset is missing from SHA256SUMS.txt: ${archive}`, {
      details: { archive },
    });
  }

  let digest;

  try {
    digest = verifyKovaDigest(assetDigest, checksumDigest);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Release asset digest does not match SHA256SUMS.txt.', {
      cause: error,
      details: { archive, manifest: assetDigest, checksum: checksumDigest },
    });
  }

  if (request.actualDigest !== undefined) {
    verifyKovaDigest(digest, request.actualDigest);
  }

  const url = resolveKovaAssetUrl(selected, manifest, release, request, platform, archive);

  return Object.freeze({
    version: release.version,
    target: targetId,
    digest,
    archive,
    url,
    format: platform.archiveFormat,
  });
}

/**
 * Classify whether a declared digest matches a computed file digest.
 * @returns {string} Lowercase digest when they match.
 * @throws {KovaError} `KOVA_INVALID_DIGEST` when either digest is malformed or differs.
 */
export function verifyKovaDigest(expected, actual) {
  const normalizedExpected = normalizeKovaDigest(expected);
  const normalizedActual = normalizeKovaDigest(actual);

  if (normalizedExpected !== normalizedActual) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Downloaded Kova archive failed SHA-256 verification.', {
      details: { expected: normalizedExpected, actual: normalizedActual },
    });
  }

  return normalizedActual;
}

/**
 * Test whether a parsed checksum entry names this exact Kova release.
 *
 * @param {string} archive Archive file name.
 * @param {string} version Exact SemVer version.
 * @param {string} target Canonical target ID.
 * @returns {boolean} `true` only for the expected Kova archive name.
 */
export function isKovaReleaseArchive(archive, version, target) {
  if (typeof archive !== 'string' || typeof version !== 'string' || typeof target !== 'string') {
    return false;
  }

  const platform = Object.hasOwn(KOVA_PLATFORMS, target) ? KOVA_PLATFORMS[target] : undefined;

  if (platform === undefined) {
    return false;
  }

  let parsed;

  try {
    parsed = parseKovaVersion(version);
  } catch {
    return false;
  }

  return parsed.kind === 'exact' &&
    archive === `${KOVA_ARCHIVE_PREFIX}${parsed.value}-${target}.${platform.archiveFormat}`;
}

/** @param {string} text @returns {any} */
function parseKovaManifestJson(text) {
  if (Buffer.byteLength(text, 'utf8') > KOVA_MANIFEST_MAX_BYTES) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest exceeds the size limit.');
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest is not valid JSON.', { cause: error });
  }
}

function isKovaObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstKovaProperty(object, names) {
  for (const name of names) {
    if (Object.hasOwn(object, name)) {
      return object[name];
    }
  }

  return undefined;
}

function parseKovaDocument(value, label) {
  if (typeof value !== 'string') {
    return value;
  }

  try {
    return parseKovaManifestJson(value);
  } catch (error) {
    if (error instanceof KovaError) {
      throw new KovaError(error.code, `${label} is not valid JSON.`, {
        cause: error,
        details: error.details,
      });
    }

    throw error;
  }
}

function isKovaManifestShaped(value) {
  if (!isKovaObject(value)) {
    return false;
  }

  return Object.hasOwn(value, 'assets') ||
    Object.hasOwn(value, 'artifacts') ||
    Object.hasOwn(value, 'asset') ||
    (typeof value.target === 'string' &&
      ['archive', 'filename', 'name'].some((name) => Object.hasOwn(value, name)));
}

function isKovaCatalogShaped(value) {
  if (Array.isArray(value) || value instanceof Map) {
    return true;
  }

  if (!isKovaObject(value)) {
    return false;
  }

  if (['releases', 'manifests', 'versions', 'catalog', 'index'].some((name) => Object.hasOwn(value, name))) {
    return true;
  }

  if (['latest', 'nightly', 'stable', 'preview'].some((name) => Object.hasOwn(value, name))) {
    return true;
  }

  const keys = Object.keys(value);

  return keys.length > 0 && keys.every((key) => isKovaConcreteVersionText(key));
}

function isKovaConcreteVersionText(value) {
  try {
    return parseKovaVersion(value.startsWith('v') ? value.slice(1) : value).kind === 'exact';
  } catch {
    return false;
  }
}

function isKovaDigestText(value) {
  return typeof value === 'string' && /^(?:sha256:)?[a-fA-F0-9]{64}$/i.test(value.trim());
}

function normalizeKovaReleaseRequest(input, target, checksums, options, explicitActualDigest) {
  const request = {
    selector: undefined,
    target: undefined,
    manifest: undefined,
    catalog: undefined,
    checksumSources: [],
    actualDigest: undefined,
    baseUrl: undefined,
  };

  setKovaRequestTarget(request, target);
  appendKovaChecksumSource(request, checksums);
  applyKovaRequestOptions(request, options);

  let decoded = input;

  if (typeof decoded === 'string') {
    const trimmed = decoded.trim();

    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      try {
        const selector = parseKovaVersion(trimmed);
        decoded = { selector: selector.value };
      } catch {
        decoded = parseKovaManifestJson(decoded);
      }
    } else {
      decoded = parseKovaManifestJson(decoded);
    }
  }

  if (Array.isArray(decoded)) {
    setKovaRequestCatalog(request, decoded);
  } else if (isKovaObject(decoded)) {
    applyKovaRequestDocument(request, decoded);
  } else if (decoded !== undefined) {
    setKovaRequestManifest(request, decoded);
  }

  setKovaRequestActualDigest(request, explicitActualDigest);

  return request;
}

function applyKovaRequestDocument(request, document) {
  if (Array.isArray(document)) {
    setKovaRequestCatalog(request, document);
    return;
  }

  if (!isKovaObject(document)) {
    setKovaRequestManifest(request, document);
    return;
  }

  if (isKovaManifestShaped(document)) {
    setKovaRequestManifest(request, document);
    appendKovaChecksumSource(
      request,
      firstKovaProperty(document, ['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt']),
    );
    return;
  }

  const nestedManifest = firstKovaProperty(document, ['manifest', 'releaseManifest']);
  const release = document.release;
  const hasRelease = Object.hasOwn(document, 'release');
  const catalogShaped = isKovaCatalogShaped(document);
  const selectorNames = ['selector', 'requestedVersion', 'versionSelector', 'version', 'channel'];
  const hasSelector = selectorNames.some((name) => Object.hasOwn(document, name));

  if (nestedManifest !== undefined) {
    setKovaRequestManifest(request, parseKovaDocument(nestedManifest, 'Release manifest'));
  }

  const hasRequestOverrides = ['actualDigest', 'actual_digest', 'computedDigest', 'computed_digest', 'actual',
    'baseUrl', 'base_url', 'downloadBaseUrl', 'download_base_url', 'checksums', 'sha256sums', 'sha256Sums',
    'SHA256SUMS', 'SHA256SUMS.txt', 'target'].some((name) => Object.hasOwn(document, name));

  if (hasRequestOverrides && nestedManifest === undefined && !Object.hasOwn(document, 'release') &&
    !['selector', 'requestedVersion', 'versionSelector', 'version', 'channel'].some((name) => Object.hasOwn(document, name)) &&
    !isKovaCatalogShaped(document)) {
    setKovaRequestTarget(request, document.target);
    setKovaRequestBaseUrl(request, firstKovaProperty(document, ['baseUrl', 'base_url', 'downloadBaseUrl', 'download_base_url']));
    appendKovaChecksumSource(request, firstKovaProperty(document, ['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt']));
    setKovaRequestActualDigest(request, firstKovaProperty(document, ['actualDigest', 'actual_digest', 'computedDigest', 'computed_digest', 'actual']));
    return;
  }

  if (hasRelease) {
    if (isKovaObject(release) || (typeof release === 'string' && /^[\[{]/.test(release.trim()))) {
      setKovaRequestManifest(request, parseKovaDocument(release, 'Release manifest'));
    } else {
      setKovaRequestSelector(request, release);
    }
  }

  if (catalogShaped) {
    setKovaRequestCatalog(request, document);
  } else if (nestedManifest === undefined && !hasRelease && !hasSelector) {
    setKovaRequestManifest(request, document);
    return;
  }

  for (const name of selectorNames) {
    if (Object.hasOwn(document, name)) {
      setKovaRequestSelector(request, document[name]);
    }
  }

  setKovaRequestTarget(request, document.target);
  setKovaRequestBaseUrl(request, firstKovaProperty(document, ['baseUrl', 'base_url', 'downloadBaseUrl', 'download_base_url']));
  appendKovaChecksumSource(request, firstKovaProperty(document, ['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt']));
  setKovaRequestActualDigest(request, firstKovaProperty(document, ['actualDigest', 'actual_digest', 'computedDigest', 'computed_digest', 'actual']));
}

function applyKovaRequestOptions(request, options) {
  if (options === undefined || options === null) {
    return;
  }

  if (typeof options === 'string') {
    if (isKovaDigestText(options)) {
      setKovaRequestActualDigest(request, options);
    } else {
      setKovaRequestSelector(request, options);
    }

    return;
  }

  if (Array.isArray(options)) {
    setKovaRequestCatalog(request, options);
    return;
  }

  if (!isKovaObject(options)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release options must be an object or selector.');
  }

  applyKovaRequestDocument(request, options);
}

function setKovaRequestSelector(request, selector) {
  if (selector === undefined || selector === null || selector === '') {
    return;
  }

  const value = isKovaObject(selector) && typeof selector.value === 'string' ? selector.value : selector;

  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova version selector must be a string.', {
      details: { value: selector },
    });
  }

  if (request.selector !== undefined && request.selector !== value) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Conflicting Kova version selectors were provided.', {
      details: { requested: request.selector, conflicting: value },
    });
  }

  request.selector = value;
}

function setKovaRequestTarget(request, target) {
  if (target === undefined || target === null || target === '') {
    return;
  }

  if (request.target !== undefined && request.target !== target) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Conflicting Kova targets were provided.', {
      details: { target: request.target, conflicting: target },
    });
  }

  request.target = target;
}

function setKovaRequestManifest(request, manifest) {
  if (manifest === undefined) {
    return;
  }

  if (request.manifest !== undefined && request.manifest !== manifest) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Multiple Kova release manifests were provided.');
  }

  request.manifest = manifest;
}

function setKovaRequestCatalog(request, catalog) {
  if (catalog === undefined) {
    return;
  }

  if (request.catalog !== undefined && request.catalog !== catalog) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Multiple Kova release indices were provided.');
  }

  request.catalog = catalog;
}

function appendKovaChecksumSource(request, source) {
  if (source !== undefined) {
    request.checksumSources.push(source);
  }
}

function setKovaRequestActualDigest(request, digest) {
  if (digest === undefined || digest === null) {
    return;
  }

  const normalized = normalizeKovaDigest(digest);

  if (request.actualDigest !== undefined && request.actualDigest !== normalized) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Conflicting downloaded Kova digests were provided.', {
      details: { actual: request.actualDigest, conflicting: normalized },
    });
  }

  request.actualDigest = normalized;
}

function setKovaRequestBaseUrl(request, baseUrl) {
  if (baseUrl === undefined || baseUrl === null || baseUrl === '') {
    return;
  }

  if (typeof baseUrl !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova download base URL must be a string.', {
      details: { url: baseUrl },
    });
  }

  if (request.baseUrl !== undefined && request.baseUrl !== baseUrl) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Conflicting Kova download base URLs were provided.', {
      details: { url: request.baseUrl, conflicting: baseUrl },
    });
  }

  request.baseUrl = baseUrl;
}

/** @param {any} request @returns {{ version: string, manifest: any, checksumSources: any[], baseUrl: string|undefined }} */
function resolveKovaReleaseIdentity(request) {
  let selector;

  if (request.selector !== undefined) {
    selector = parseKovaVersion(request.selector);
  } else if (request.manifest !== undefined) {
    const rawVersion = readKovaManifestVersion(request.manifest);

    if (rawVersion !== undefined) {
      selector = parseKovaVersion(String(rawVersion).trim().startsWith('v') ? String(rawVersion).trim().slice(1) : rawVersion);
    }
  }

  if (selector === undefined && request.catalog === undefined) {
    if (request.manifest === undefined) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'A Kova version selector or release manifest is required.');
    }

    return resolveKovaManifestOnly(request.manifest, undefined);
  }

  if (selector === undefined) {
    selector = parseKovaVersion('latest');
  }

  if (request.catalog === undefined) {
    if (request.manifest === undefined) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'A Kova release manifest is required.');
    }

    return resolveKovaManifestOnly(request.manifest, selector);
  }

  const records = collectKovaReleaseRecords(request.catalog);
  const version = pinKovaReleaseVersion(request.catalog, selector, records);
  const record = records.get(version);

  if (record === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index has no release for the requested version.', {
      details: { selector: selector.value, version },
    });
  }

  let manifest = request.manifest;

  if (
    manifest !== undefined &&
    record?.manifest !== undefined &&
    manifest !== record.manifest &&
    !isDeepStrictEqual(manifest, record.manifest)
  ) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release index manifest conflicts with the explicit manifest.', {
      details: { version },
    });
  }

  if (manifest === undefined && record?.manifest !== undefined) {
    manifest = record.manifest;
  }

  if (manifest === undefined && record !== undefined && record.assets.length > 0) {
    manifest = { version, assets: record.assets };
  }

  if (manifest === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, `Release index has no manifest for ${version}.`, {
      details: { version },
    });
  }

  const manifestVersion = requireKovaManifestVersion(manifest);

  if (manifestVersion !== version) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Explicit Kova version conflicts with the resolved release.', {
      details: { requested: version, manifest: manifestVersion },
    });
  }

  if (record?.assets.length > 0 && request.target !== undefined) {
    const platform = KOVA_PLATFORMS[request.target];

    if (platform !== undefined) {
      const manifestAsset = selectKovaReleaseAsset(manifest, version, request.target, platform, request.baseUrl, record.baseUrl);
      const independentAssets = record.assets.filter((asset) => asset.target === request.target);

      for (const independentAsset of independentAssets) {
        const manifestArchive = manifestAsset.archive;
        const independentArchive = readKovaAssetArchive(independentAsset);
        const manifestDigest = readKovaAssetDigest(manifestAsset.asset);
        const independentDigest = readKovaAssetDigest(independentAsset);

        if (independentArchive !== undefined && independentArchive !== manifestArchive) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release index asset archive conflicts with its release manifest.', {
            details: { version, target: request.target, manifestArchive, independentArchive },
          });
        }

        if (independentDigest !== undefined && manifestDigest !== undefined && independentDigest !== manifestDigest) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Release index asset digest conflicts with its release manifest.', {
            details: { version, target: request.target, manifestDigest, independentDigest },
          });
        }
      }
    }
  }

  return {
    version,
    manifest,
    checksumSources: [
      ...(record?.checksums ?? []),
      ...readKovaManifestChecksumSources(manifest),
    ],
    baseUrl: request.baseUrl ?? record?.baseUrl,
  };
}

function resolveKovaManifestOnly(manifest, selector) {
  const version = requireKovaManifestVersion(manifest);

  if (selector !== undefined) {
    if (selector.kind === 'latest' || selector.kind === 'nightly') {
      const channel = firstKovaProperty(manifest, ['channel', 'distTag', 'dist_tag']);
      const nightly = hasKovaPrerelease(version) || isKovaNightlyChannel(channel) || manifest.prerelease === true;

      if ((selector.kind === 'nightly') !== nightly) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova version selector does not match the release manifest.', {
          details: { selector: selector.value, version },
        });
      }
    } else if (!kovaVersionMatchesSelector(version, selector)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova version selector does not match the release manifest.', {
        details: { selector: selector.value, version },
      });
    }
  }

  return {
    version,
    manifest,
    checksumSources: readKovaManifestChecksumSources(manifest),
    baseUrl: undefined,
  };
}

function requireKovaManifestVersion(manifest) {
  if (!isKovaObject(manifest)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release manifest must be an object.');
  }

  const candidates = [];

  for (const value of [manifest.version, manifest.tag_name, manifest.tag]) {
    if (value === undefined) {
      continue;
    }

    const parsed = parseKovaConcreteVersion(value, 'Release manifest must contain a concrete exact version.');

    if (!candidates.includes(parsed)) {
      candidates.push(parsed);
    }
  }

  if (candidates.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release manifest is missing a concrete exact version.', {
      details: { version: manifest.version },
    });
  }

  if (candidates.length > 1) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release manifest contains conflicting version identities.', {
      details: { versions: candidates },
    });
  }

  return candidates[0];
}

function readKovaManifestVersion(manifest) {
  if (!isKovaObject(manifest)) {
    return undefined;
  }

  return firstKovaProperty(manifest, ['version', 'tag_name', 'tag']);
}

function parseKovaConcreteVersion(value, message = 'Kova release version must be exact.') {
  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, message, { details: { version: value } });
  }

  const text = value.trim();
  const candidate = text.startsWith('v') ? text.slice(1) : text;
  const parsed = parseKovaVersion(candidate);

  if (parsed.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, message, { details: { version: value } });
  }

  return parsed.value;
}

/** @param {any} catalog @param {ReturnType<typeof parseKovaVersion>} selector @param {Map<string, any>} records @returns {string} */
function pinKovaReleaseVersion(catalog, selector, records) {
  if (selector.kind === 'exact') {
    return selector.value;
  }

  const pointerNames = selector.kind === 'nightly'
    ? ['nightly', 'preview']
    : ['latest', 'stable'];
  const pointer = readKovaCatalogPointer(catalog, pointerNames);

  if (pointer.present) {
    if (pointer.value === null || pointer.value === undefined || pointer.value === '') {
      if (selector.kind !== 'wildcard') {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, `Release index is missing its ${selector.kind} release.`, {
          details: { channel: selector.kind },
        });
      }
    } else {
      const version = pointer.version;
      const versions = pointer.document?.versions;
      const matchesPointer = selector.kind !== 'wildcard' || kovaVersionMatchesSelector(version, selector);

      if (matchesPointer) {
        if (selector.kind === 'latest' && (hasKovaPrerelease(version) || isKovaNightlyChannel(records.get(version)?.channel))) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index latest pointer names a prerelease or nightly release.', {
            details: { channel: selector.kind, version },
          });
        }

        if (versions !== undefined && (!Array.isArray(versions) || versions.length === 0)) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index has an invalid version list.', {
            details: { channel: selector.kind },
          });
        }

        if (Array.isArray(versions)) {
          const listed = versions.map((entry) => readKovaCatalogEntryVersion(entry, 'Release index contains an invalid version.'));

          if (!listed.includes(version)) {
            throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index pointer conflicts with its version list.', {
              details: { pointer: version, versions: listed },
            });
          }
        }

        if (records.size > 0 && !records.has(version)) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index pointer names a missing release.', {
            details: { channel: selector.kind, version },
          });
        }

        if (selector.kind === 'nightly' && !hasKovaPrerelease(version) &&
          !isKovaNightlyChannel(records.get(version)?.channel)) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index nightly pointer names a stable release.', {
            details: { channel: selector.kind, version },
          });
        }

        return version;
      }
    }
  }

  let candidates = [...records.values()].filter((record) => kovaVersionMatchesSelector(record.version, selector));

  if (selector.kind === 'latest') {
    candidates = candidates.filter((record) => !hasKovaPrerelease(record.version) && !isKovaNightlyChannel(record.channel));
  } else if (selector.kind === 'nightly') {
    candidates = candidates.filter((record) => hasKovaPrerelease(record.version) || isKovaNightlyChannel(record.channel));

    if (candidates.length === 0) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index has no nightly release.', {
        details: { channel: selector.kind },
      });
    }
  } else {
    const stable = candidates.filter((record) => !hasKovaPrerelease(record.version));

    if (stable.length > 0) {
      candidates = stable;
    }
  }

  if (candidates.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index has no release matching the selector.', {
      details: { selector: selector.value },
    });
  }

  candidates.sort((left, right) => compareKovaVersions(right.version, left.version));

  if (candidates.length > 1 && compareKovaVersions(candidates[0].version, candidates[1].version) === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index has an ambiguous matching release.', {
      details: { versions: [candidates[0].version, candidates[1].version] },
    });
  }

  return candidates[0].version;
}

function readKovaCatalogEntryVersion(value, message) {
  if (isKovaObject(value)) {
    const versions = [];

    for (const name of ['version', 'tag_name', 'tag']) {
      if (Object.hasOwn(value, name)) {
        const version = parseKovaConcreteVersion(value[name], message);

        if (!versions.includes(version)) {
          versions.push(version);
        }
      }
    }

    if (versions.length === 0) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, message, { details: { value } });
    }

    if (versions.length > 1) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index entry has conflicting version identities.', {
        details: { versions },
      });
    }

    return versions[0];
  }

  return parseKovaConcreteVersion(value, message);
}

function readKovaCatalogPointer(catalog, names) {
  let found;
  const includePreview = !names.includes('latest');

  for (const document of collectKovaCatalogDocuments(catalog, includePreview)) {
    for (const container of [document, document.channels, document['dist-tags'], document.distTags]) {
      if (!isKovaObject(container)) {
        continue;
      }

      for (const name of names) {
        if (!Object.hasOwn(container, name)) {
          continue;
        }

        const value = container[name];

        if (isKovaObject(value) && readKovaManifestVersion(value) === undefined) {
          continue;
        }

        const version = value === null || value === undefined || value === ''
          ? undefined
          : readKovaCatalogEntryVersion(value, `Release index ${name} pointer is invalid.`);

        if (found !== undefined && found.version !== version) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index contains conflicting channel pointers.', {
            details: { channel: name, version: found.version, conflicting: version },
          });
        }

        found ??= { present: true, value, version, document };
      }
    }
  }

  return found ?? { present: false };
}

function collectKovaCatalogDocuments(catalog, includePreview = true) {
  const documents = [];
  const queue = [catalog];
  const seen = new Set();

  while (queue.length > 0) {
    const value = queue.shift();

    if (!isKovaObject(value) || seen.has(value)) {
      continue;
    }

    seen.add(value);
    documents.push(value);

    for (const name of includePreview ? ['index', 'catalog', 'preview'] : ['index', 'catalog']) {
      if (!Object.hasOwn(value, name)) {
        continue;
      }

      const nested = typeof value[name] === 'string'
        ? parseKovaDocument(value[name], 'Release index')
        : value[name];

      if (isKovaObject(nested)) {
        queue.push(nested);
      }
    }

    if (isKovaObject(value.releases) && (Object.hasOwn(value.releases, 'latest') || Object.hasOwn(value.releases, 'versions'))) {
      queue.push(value.releases);
    }
  }

  return documents;
}

/** @param {any} catalog @returns {Map<string, { version: string, manifest: any, assets: any[], checksums: any[], channel: string|undefined, baseUrl: string|undefined }>} */
function collectKovaReleaseRecords(catalog) {
  const records = new Map();
  visitKovaCatalog(catalog, undefined, records);
  return records;
}

function visitKovaCatalog(source, forcedVersion, records) {
  const stack = [{ source, forcedVersion, depth: 0 }];
  const active = new WeakSet();
  const maxDepth = 256;

  while (stack.length > 0) {
    const item = stack.pop();
    const value = item.source;

    if (item.exit !== undefined) {
      active.delete(item.exit);
      continue;
    }

    if (item.depth > maxDepth) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release index exceeds the maximum nesting depth.');
    }

    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === 'string') {
      if (item.forcedVersion !== undefined) {
        addKovaReleaseRecord(records, value, item.forcedVersion);
      } else if (/^[{[]/.test(value.trim())) {
        stack.push({ source: parseKovaManifestJson(value), forcedVersion: undefined, depth: item.depth + 1 });
      } else {
        addKovaReleaseRecord(records, value, undefined);
      }

      continue;
    }

    if (typeof value !== 'object') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release index must be an object or array.');
    }

    if (active.has(value)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release index contains a cycle.');
    }

    active.add(value);
    stack.push({ exit: value });

    if (value instanceof Map) {
      const entries = [...value.entries()];
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [version, entry] = entries[index];
        stack.push({ source: entry, forcedVersion: version, depth: item.depth + 1 });
      }
      continue;
    }

    if (Array.isArray(value)) {
      const bytes = value.reduce((total, entry) => total + (typeof entry === 'string' ? Buffer.byteLength(entry, 'utf8') : 0), 0);

      if (bytes > KOVA_SHA256SUMS_MAX_BYTES) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'SHA256SUMS.txt exceeds the size limit.');
      }

      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ source: value[index], forcedVersion: item.forcedVersion, depth: item.depth + 1 });
      }
      continue;
    }

    if (!isKovaObject(value)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release index must be an object or array.');
    }

    if (item.forcedVersion !== undefined) {
      addKovaReleaseRecord(records, value, item.forcedVersion);
      continue;
    }

    const children = [];
    const hasCatalogContainer = ['releases', 'manifests', 'versions', 'catalog', 'index', 'preview'].some((name) => Object.hasOwn(value, name));

    if (!hasCatalogContainer && (isKovaManifestShaped(value) || isKovaReleaseRecordShaped(value))) {
      addKovaReleaseRecord(records, value, undefined);
      continue;
    }

    for (const name of ['releases', 'manifests', 'versions', 'catalog', 'index', 'preview']) {
      if (!Object.hasOwn(value, name)) continue;
      const nested = typeof value[name] === 'string' ? parseKovaDocument(value[name], 'Release index') : value[name];

      if (name === 'versions' && Array.isArray(nested)) {
        const versions = nested.map((entry) => readKovaCatalogEntryVersion(entry, 'Release index contains an invalid version.'));
        const duplicate = versions.find((version, index) => versions.indexOf(version) !== index);
        if (duplicate !== undefined) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index contains a duplicate release version.', { details: { version: duplicate } });
        }
      }

      children.push({ source: nested, forcedVersion: undefined });
    }

    for (const name of ['latest', 'nightly', 'stable']) {
      if (Object.hasOwn(value, name)) children.push({ source: value[name], forcedVersion: undefined });
    }

    for (const channels of [value.channels, value['dist-tags'], value.distTags]) {
      if (isKovaObject(channels)) children.push(...Object.values(channels).map((entry) => ({ source: entry, forcedVersion: undefined })));
    }

    for (const version of Object.keys(value).filter(isKovaConcreteVersionText)) {
      children.push({ source: value[version], forcedVersion: version });
    }

    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ ...children[index], depth: item.depth + 1 });
    }
  }
}

function isKovaReleaseRecordShaped(value) {
  if (!isKovaObject(value)) {
    return false;
  }

  if (!['version', 'tag_name', 'tag'].some((name) => Object.hasOwn(value, name))) {
    return false;
  }

  return ['manifest', 'releaseManifest', 'assets', 'artifacts', 'checksums', 'target', 'archive', 'filename', 'name'].some(
    (name) => Object.hasOwn(value, name),
  );
}

function addKovaReleaseRecord(records, entry, forcedVersion) {
  let version;
  let manifest;
  let assets = [];
  let checksums = [];
  let channel;
  let baseUrl;

  if (isKovaObject(entry)) {
    const nestedManifest = firstKovaProperty(entry, ['manifest', 'releaseManifest']);

    if (nestedManifest !== undefined) {
      manifest = parseKovaDocument(nestedManifest, 'Release manifest');
    } else if (
      typeof entry.target === 'string' &&
      ['archive', 'filename', 'name'].some((name) => Object.hasOwn(entry, name)) &&
      !Object.hasOwn(entry, 'assets') &&
      !Object.hasOwn(entry, 'artifacts')
    ) {
      assets = [entry];
    } else if (isKovaManifestShaped(entry)) {
      manifest = entry;
    }

    const rawVersion = forcedVersion ?? firstKovaProperty(entry, ['version', 'tag_name', 'tag']) ?? readKovaManifestVersion(manifest);

    if (rawVersion === undefined) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index entry is missing a concrete version.');
    }

    version = parseKovaConcreteVersion(rawVersion, 'Release index entry must contain a concrete exact version.');

    for (const value of [entry.version, entry.tag_name, entry.tag]) {
      if (value !== undefined && parseKovaConcreteVersion(value, 'Release index entry must contain a concrete exact version.') !== version) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index entry contains conflicting version identities.', {
          details: { version, conflicting: value },
        });
      }
    }

    if (manifest !== undefined) {
      const manifestVersion = requireKovaManifestVersion(manifest);

      if (manifestVersion !== version) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index entry conflicts with its manifest version.', {
          details: { release: version, manifest: manifestVersion },
        });
      }
    }

    channel = firstKovaProperty(entry, ['channel', 'distTag', 'dist_tag']);
    baseUrl = firstKovaProperty(entry, ['baseUrl', 'base_url', 'downloadBaseUrl', 'download_base_url']);

    for (const name of ['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt']) {
      if (Object.hasOwn(entry, name)) {
        checksums.push(entry[name]);
      }
    }
  } else if (typeof entry === 'string') {
    version = parseKovaConcreteVersion(forcedVersion ?? entry, 'Release index entry must contain a concrete exact version.');
  } else {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release index contains an invalid entry.');
  }

  const existing = records.get(version);

  if (existing === undefined) {
    records.set(version, { version, manifest, assets, checksums, channel, baseUrl });
    return;
  }

  if (manifest !== undefined && existing.manifest !== undefined && manifest !== existing.manifest) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index contains duplicate releases for one exact version.', {
      details: { version },
    });
  }

  if (manifest !== undefined) {
    existing.manifest = manifest;
  }

  for (const asset of assets) {
    if (existing.assets.some((candidate) => candidate?.target === asset?.target)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release index contains duplicate assets for one target.', {
        details: { version, target: asset?.target },
      });
    }

    existing.assets.push(asset);
  }

  existing.checksums.push(...checksums);

  if (channel !== undefined) {
    if (existing.channel !== undefined && existing.channel !== channel) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release index contains conflicting channel metadata.', {
        details: { version, channel, conflicting: existing.channel },
      });
    }

    existing.channel = channel;
  }

  if (baseUrl !== undefined) {
    if (existing.baseUrl !== undefined && existing.baseUrl !== baseUrl) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release index contains conflicting download base URLs.', {
        details: { version },
      });
    }

    existing.baseUrl = baseUrl;
  }
}

function kovaVersionMatchesSelector(version, selector) {
  if (selector.kind === 'exact') {
    return version === selector.value;
  }

  if (selector.kind === 'latest' || selector.kind === 'nightly') {
    return true;
  }

  const parts = selector.value.split('.');

  if (parts.at(-1) === 'x') {
    parts.pop();
  }

  const candidate = parseKovaSemver(version);

  return BigInt(parts[0]) === BigInt(candidate.major) &&
    BigInt(parts[1]) === BigInt(candidate.minor) &&
    (parts.length < 3 || BigInt(parts[2]) === BigInt(candidate.patch));
}

/** @param {string} version @returns {{ major: string, minor: string, patch: string, prerelease: string[] }} */
function parseKovaSemver(version) {
  const match = EXACT_SEMVER_CAPTURE.exec(version);

  if (match === null) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova release version must be exact SemVer.', {
      details: { version },
    });
  }

  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

function compareKovaVersions(left, right) {
  const a = parseKovaSemver(left);
  const b = parseKovaSemver(right);

  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) {
      return BigInt(a[key]) < BigInt(b[key]) ? -1 : 1;
    }
  }

  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }

  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];

    if (leftIdentifier === undefined || rightIdentifier === undefined) {
      return leftIdentifier === rightIdentifier ? 0 : leftIdentifier === undefined ? -1 : 1;
    }

    if (leftIdentifier === rightIdentifier) {
      continue;
    }

    const leftNumeric = /^[0-9]+$/.test(leftIdentifier);
    const rightNumeric = /^[0-9]+$/.test(rightIdentifier);

    if (leftNumeric && rightNumeric) {
      return BigInt(leftIdentifier) < BigInt(rightIdentifier) ? -1 : 1;
    }

    if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    }

    return leftIdentifier < rightIdentifier ? -1 : 1;
  }

  return 0;
}

/** @param {string} version @returns {boolean} */
function hasKovaPrerelease(version) {
  return parseKovaSemver(version).prerelease.length > 0;
}

/** @param {any} channel @returns {boolean} */
function isKovaNightlyChannel(channel) {
  return typeof channel === 'string' && ['nightly', 'preview', 'canary', 'insiders'].includes(channel.toLowerCase());
}

/** @param {any} manifest @returns {any[]} */
function readKovaManifestChecksumSources(manifest) {
  if (!isKovaObject(manifest)) {
    return [];
  }

  const sources = [];

  for (const name of ['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt']) {
    if (Object.hasOwn(manifest, name)) {
      sources.push(manifest[name]);
    }
  }

  return sources;
}

/**
 * @param {Record<string, any>} manifest Release manifest.
 * @param {string} version Exact pinned version.
 * @param {string} target Canonical target.
 * @param {import('./platform.mjs').KovaTarget} platform Target descriptor.
 * @param {string|undefined} requestBaseUrl Request-level download base.
 * @param {string|undefined} releaseBaseUrl Release-level download base.
 * @returns {{ asset: any, archive: string, schema: string }}
 */
function selectKovaReleaseAsset(manifest, version, target, platform, requestBaseUrl, releaseBaseUrl) {
  const candidates = [];

  if (Object.hasOwn(manifest, 'assets')) {
    collectKovaAssetCandidates(candidates, manifest.assets, 'assets');
  }

  if (Object.hasOwn(manifest, 'artifacts')) {
    collectKovaAssetCandidates(candidates, manifest.artifacts, 'artifacts');
  }

  if (Object.hasOwn(manifest, 'asset')) {
    collectKovaAssetCandidates(candidates, [manifest.asset], 'asset');
  }

  if (
    candidates.length === 0 &&
    !Object.hasOwn(manifest, 'assets') &&
    !Object.hasOwn(manifest, 'artifacts') &&
    !Object.hasOwn(manifest, 'asset') &&
    isKovaManifestShaped(manifest)
  ) {
    candidates.push({ asset: manifest, keyTarget: manifest.target, schema: 'release' });
  }

  if (candidates.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest must contain assets.');
  }

  const matching = [];

  for (const candidate of candidates) {
    if (
      candidate.keyTarget !== undefined &&
      candidate.asset?.target !== undefined &&
      candidate.asset.target !== candidate.keyTarget
    ) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset target conflicts with its manifest key.', {
        details: { target: candidate.keyTarget, conflicting: candidate.asset.target },
      });
    }

    const candidateTarget = candidate.keyTarget ??
      candidate.asset?.target ??
      inferKovaAssetTarget(candidate.asset, version);

    if (candidateTarget === target) {
      matching.push(candidate);
    }
  }

  if (matching.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM, `Release manifest has no asset for ${target}.`, {
      details: { target },
    });
  }

  if (matching.length > 1) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest has ambiguous assets for the requested target.', {
      details: {
        target,
        archives: matching.map((candidate) => readKovaAssetArchive(candidate.asset)),
      },
    });
  }

  const selected = matching[0];
  const archive = readKovaAssetArchive(selected.asset);
  assertKovaArchiveName(archive);

  return { ...selected, archive, requestBaseUrl, releaseBaseUrl };
}

/** @param {any[]} candidates @param {any} value @param {string} schema */
function collectKovaAssetCandidates(candidates, value, schema) {
  if (Array.isArray(value)) {
    for (const asset of value) {
      if (!isKovaObject(asset)) {
        throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest assets must be objects.');
      }

      candidates.push({ asset, keyTarget: undefined, schema });
    }

    return;
  }

  if (!isKovaObject(value)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest assets must be an object or array.');
  }

  for (const [key, asset] of Object.entries(value)) {
    if (!isKovaObject(asset)) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest asset entry must be an object.', {
        details: { target: key },
      });
    }

    candidates.push({ asset, keyTarget: key, schema });
  }
}

/** @param {any} asset @param {string} version @returns {string|undefined} */
function inferKovaAssetTarget(asset, version) {
  const archive = readKovaAssetArchive(asset);

  if (archive === undefined) {
    return undefined;
  }

  for (const [target, platform] of Object.entries(KOVA_PLATFORMS)) {
    if (archive === `${KOVA_ARCHIVE_PREFIX}${version}-${target}.${platform.archiveFormat}`) {
      return target;
    }
  }

  return undefined;
}

/** @param {any} asset @returns {string|undefined} */
function readKovaAssetArchive(asset) {
  if (!isKovaObject(asset)) {
    return undefined;
  }

  const archives = [];

  for (const name of ['archive', 'filename', 'name']) {
    if (Object.hasOwn(asset, name)) {
      archives.push(asset[name]);
    }
  }

  if (archives.length > 1 && archives.some((archive) => archive !== archives[0])) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset contains conflicting file names.', {
      details: { archives },
    });
  }

  return typeof archives[0] === 'string' ? archives[0] : undefined;
}

/** @param {any} asset @returns {string|undefined} */
function readKovaAssetDigest(asset) {
  if (!isKovaObject(asset)) {
    return undefined;
  }

  const digests = [];

  for (const name of ['sha256', 'digest', 'checksum']) {
    if (Object.hasOwn(asset, name)) {
      digests.push(normalizeKovaDigest(asset[name]));
    }
  }

  if (digests.length > 1 && digests.some((digest) => digest !== digests[0])) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Release asset contains conflicting SHA-256 digests.', {
      details: { digests },
    });
  }

  return digests[0];
}

/** @param {string} archive */
function assertKovaArchiveName(archive) {
  if (typeof archive !== 'string' || archive === '' || archive === '.' || archive === '..' || /[/\\\r\n]/.test(archive)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset archive must be a bare file name.', {
      details: { archive },
    });
  }
}

/**
 * Collect checksum entries from one or more `SHA256SUMS.txt` documents and
 * equivalent digest mappings, rejecting conflicting records for one filename.
 *
 * @param {any[]} sources Checksum sources.
 * @returns {Map<string, string>} Archive name to normalized digest.
 */
function collectKovaChecksums(sources) {
  const entries = new Map();

  for (const source of sources) {
    appendKovaChecksumEntries(entries, source);
  }

  return entries;
}

/** @param {Map<string, string>} entries @param {any} source */
function appendKovaChecksumEntries(entries, source) {
  if (source === undefined || source === null) {
    return;
  }

  if (Buffer.isBuffer(source)) {
    appendKovaChecksumText(entries, source.toString('utf8'));
    return;
  }

  if (typeof source === 'string') {
    appendKovaChecksumText(entries, source);
    return;
  }

  if (source instanceof Map) {
    for (const [archive, digest] of source) {
      addKovaChecksumEntry(entries, archive, digest);
    }

    return;
  }

  if (Array.isArray(source)) {
    for (const entry of source) {
      if (typeof entry === 'string' && !entry.includes('\n')) {
        const parsed = parseKovaChecksumLine(entry);
        addKovaChecksumEntry(entries, parsed.archive, parsed.digest);
      } else {
        appendKovaChecksumEntries(entries, entry);
      }
    }

    return;
  }

  if (!isKovaObject(source)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova checksum source must be text, a map, or an object.');
  }

  const structuredArchive = firstKovaProperty(source, ['archive', 'filename', 'name']);
  const structuredDigest = readKovaAssetDigest(source);

  if (structuredArchive !== undefined && structuredDigest !== undefined && typeof structuredArchive === 'string') {
    addKovaChecksumEntry(entries, structuredArchive, structuredDigest);
    return;
  }

  const containerNames = new Set(['checksums', 'sha256sums', 'sha256Sums', 'SHA256SUMS', 'SHA256SUMS.txt', 'text', 'content', 'lines', 'entries']);

  for (const name of containerNames) {
    if (Object.hasOwn(source, name)) {
      appendKovaChecksumEntries(entries, source[name]);
    }
  }

  for (const [key, value] of Object.entries(source)) {
    if (containerNames.has(key)) {
      continue;
    }

    if (typeof value === 'string') {
      addKovaChecksumEntry(entries, key, value);
      continue;
    }

    if (isKovaObject(value)) {
      const archive = firstKovaProperty(value, ['archive', 'filename', 'name']) ?? key;
      const digest = readKovaAssetDigest(value);

      if (digest !== undefined) {
        addKovaChecksumEntry(entries, archive, digest);
      } else {
        appendKovaChecksumEntries(entries, value);
      }
    } else if (Array.isArray(value)) {
      appendKovaChecksumEntries(entries, value);
    }
  }
}

/** @param {Map<string, string>} entries @param {string} text */
function appendKovaChecksumText(entries, text) {
  const parsed = parseKovaSha256Sums(text);

  for (const [archive, digest] of parsed) {
    addKovaChecksumEntry(entries, archive, digest);
  }
}

/** @param {Map<string, string>} entries @param {any} archive @param {any} digest */
function addKovaChecksumEntry(entries, archive, digest) {
  assertKovaArchiveName(archive);
  const normalized = normalizeKovaDigest(digest);
  const existing = entries.get(archive);

  if (existing !== undefined && existing !== normalized) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Conflicting checksum entries for one Kova release asset.', {
      details: { archive, checksum: existing, conflicting: normalized },
    });
  }

  entries.set(archive, normalized);
}

/** @param {{ asset: any, schema: string }} selected @param {any} manifest @param {{ version: string, baseUrl?: string }} release @param {any} request @param {import('./platform.mjs').KovaTarget} platform @param {string} archive @returns {string} */
function resolveKovaAssetUrl(selected, manifest, release, request, platform, archive) {
  const assetUrl = firstKovaProperty(selected.asset, ['url', 'browser_download_url', 'download_url']);

  if (assetUrl !== undefined) {
    return validateKovaHttpsUrl(assetUrl);
  }

  const baseUrl = request.baseUrl ??
    manifest.baseUrl ??
    manifest.base_url ??
    manifest.downloadBaseUrl ??
    manifest.download_base_url ??
    release.baseUrl;

  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string') {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova download base URL must be a string.', {
        details: { url: baseUrl },
      });
    }

    return validateKovaHttpsUrl(buildKovaAssetUrl(baseUrl, release.version, archive, manifest));
  }

  if (selected.schema === 'artifacts' || selected.keyTarget !== undefined) {
    const repository = typeof manifest.repository === 'string' ? manifest.repository : DEFAULT_KOVA_RELEASE_REPOSITORY;
    return validateKovaHttpsUrl(buildKovaAssetUrl(`https://github.com/${repository}`, release.version, archive, manifest));
  }

  throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must be a string.', {
    details: { archive, target: platform.id },
  });
}

/** @param {any} value @returns {string} */
function validateKovaHttpsUrl(value) {
  if (typeof value !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must be a string.', {
      details: { url: value },
    });
  }

  let url;

  try {
    url = new URL(value);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must be an absolute URL.', {
      cause: error,
      details: { url: value },
    });
  }

  if (url.protocol !== 'https:') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must use HTTPS.', {
      details: { url: value },
    });
  }

  return url.href;
}

/** @param {string} base @param {string} version @param {string} archive @param {any} manifest @returns {string} */
function buildKovaAssetUrl(base, version, archive, manifest) {
  const tag = typeof manifest.tag_name === 'string'
    ? manifest.tag_name
    : typeof manifest.tag === 'string'
      ? manifest.tag
      : `v${version}`;

  if (base.includes('{version}') || base.includes('{tag}') || base.includes('{archive}')) {
    return base
      .replaceAll('{version}', version)
      .replaceAll('{tag}', tag)
      .replaceAll('{archive}', archive);
  }

  const githubRepository = /^https:\/\/github\.com\/[^/]+\/[^/]+\/?$/.test(base);

  if (githubRepository) {
    return `${base.replace(/\/$/, '')}/releases/download/${tag}/${archive}`;
  }

  if (/\/releases\/download\/?$/.test(base)) {
    return `${base.replace(/\/$/, '')}/${tag}/${archive}`;
  }

  try {
    return new URL(archive, `${base.replace(/\/$/, '')}/`).href;
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova download base URL must be an absolute URL.', {
      cause: error,
      details: { url: base },
    });
  }
}

