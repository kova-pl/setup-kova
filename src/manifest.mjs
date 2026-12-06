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
const WILDCARD_VERSION_PATTERN = new RegExp(
  `^(?:${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.x|${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.x|${SEMVER_NUMBER}\\.${SEMVER_NUMBER})$`,
);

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
 * constrained minor/patch wildcard (`0.4.x`, `0.4`, `0.4.1.x`). The return
 * value preserves whether the selector is floating; resolution to an exact
 * release happens in a later wave.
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

  const match = /^(?:sha256:)?([a-fA-F0-9]{64})$/.exec(value.trim());

  if (match === null) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Kova digest must be a SHA-256 hex digest.', {
      details: { value },
    });
  }

  return match[1].toLowerCase();
}

/**
 * Parse one `SHA256SUMS.txt` line.
 *
 * The accepted format is the standard checksum format:
 * `<64 hex characters><two spaces><file name>`. Optional `*` binary markers
 * are accepted for compatibility with common checksum tools.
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
 * Index a `SHA256SUMS.txt` document by archive name.
 *
 * Duplicate archive names, absolute paths, traversal segments, blank
 * commentary, and malformed records are rejected rather than ignored.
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
  const lines = text.split(/\r?\n/).filter((line) => line !== '');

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
 * Validate and select a release asset from a release `manifest.json`.
 *
 * The manifest contract accepted here is deliberately small:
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
 * `sha256` is cross-checked against `SHA256SUMS.txt`; a mismatch is a hard
 * failure. Unknown targets and missing requested targets are rejected.
 *
 * @param {string|object} input Parsed manifest JSON text or object.
 * @param {string} target Canonical target ID.
 * @param {Map<string, string>|object} checksums Result of
 * {@link parseKovaSha256Sums}, or an equivalent archive-to-digest mapping.
 * @returns {KovaRelease} Exact version, target, digest, archive, URL, and format.
 * @throws {KovaError} `KOVA_INVALID_VERSION`, `KOVA_INVALID_DIGEST`,
 * `KOVA_UNSUPPORTED_PLATFORM`, or `KOVA_INVALID_ARGUMENT`.
 */
export function resolveKovaReleaseManifest(input, target, checksums) {
  if (typeof target !== 'string' || target.trim() === '') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_PLATFORM, 'Kova target must be a non-empty string.');
  }

  const platform = Object.hasOwn(KOVA_PLATFORMS, target) ? KOVA_PLATFORMS[target] : undefined;

  if (platform === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM, `Kova target is not supported: ${target}.`, {
      details: { target, supported: Object.keys(KOVA_PLATFORMS) },
    });
  }

  const manifest = typeof input === 'string' ? parseKovaManifestJson(input) : input;

  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova release manifest must be an object.');
  }

  const version = parseKovaVersion(manifest.version);

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Release manifest must contain an exact version.', {
      details: { version: manifest.version },
    });
  }

  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release manifest must contain assets.');
  }

  const asset = manifest.assets.find((candidate) => candidate?.target === target);

  if (asset === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM, `Release manifest has no asset for ${target}.`, {
      details: { target },
    });
  }

  if (typeof asset.archive !== 'string' || /\//.test(asset.archive) || /\\/.test(asset.archive)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset archive must be a bare file name.');
  }

  const expectedArchive = `${KOVA_ARCHIVE_PREFIX}${version.value}-${target}.${platform.archiveFormat}`;

  if (asset.archive !== expectedArchive) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset file name does not match version and target.', {
      details: { archive: asset.archive, expected: expectedArchive },
    });
  }

  const digest = normalizeKovaDigest(asset.sha256);
  const checksumDigest = lookupChecksum(checksums, asset.archive);

  if (checksumDigest === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, `Release asset is missing from SHA256SUMS.txt: ${asset.archive}`);
  }

  if (checksumDigest !== digest) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_DIGEST, 'Release asset digest does not match SHA256SUMS.txt.', {
      details: { archive: asset.archive, manifest: digest, checksum: checksumDigest },
    });
  }

  const assetUrl = asset.url;

  if (typeof assetUrl !== 'string') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must be a string.', {
      details: { url: assetUrl },
    });
  }

  let url;

  try {
    url = new URL(assetUrl);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must be an absolute URL.', {
      cause: error,
      details: { url: assetUrl },
    });
  }

  if (url.protocol !== 'https:') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Release asset URL must use HTTPS.');
  }

  return Object.freeze({
    version: version.value,
    target,
    digest,
    archive: asset.archive,
    url: url.href,
    format: platform.archiveFormat,
  });
}

/**
 * Classify whether a declared digest matches a computed file digest.
 *
 * @param {string} expected Digest from the release contract.
 * @param {string} actual Digest computed from downloaded bytes.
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

/** @param {Map<string, string>|object} checksums @param {string} archive @returns {string|undefined} */
function lookupChecksum(checksums, archive) {
  if (checksums instanceof Map) {
    const digest = checksums.get(archive);
    return digest === undefined ? undefined : normalizeKovaDigest(digest);
  }

  if (checksums !== null && typeof checksums === 'object' && Object.hasOwn(checksums, archive)) {
    return normalizeKovaDigest(checksums[archive]);
  }

  return undefined;
}

