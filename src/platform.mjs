/**
 * Shared contract primitives for setup-kova.
 *
 * This module is intentionally dependency-free so the Action can run on the
 * Node 24 runtime without a build step. The platform table is the single
 * source of truth for target triples, archive formats, and executable names.
 */

/** Stable error codes used by every setup-kova module. */
export const KOVA_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'KOVA_INVALID_ARGUMENT',
  INVALID_PLATFORM: 'KOVA_INVALID_PLATFORM',
  UNSUPPORTED_PLATFORM: 'KOVA_UNSUPPORTED_PLATFORM',
  INVALID_VERSION: 'KOVA_INVALID_VERSION',
  INVALID_DIGEST: 'KOVA_INVALID_DIGEST',
  INVALID_ACTION_INPUT: 'KOVA_INVALID_ACTION_INPUT',
  INVALID_CACHE_KEY: 'KOVA_INVALID_CACHE_KEY',
  NOT_IMPLEMENTED: 'KOVA_NOT_IMPLEMENTED',
});

/**
 * Error type exposed by all setup-kova entry points.
 *
 * Callers may branch on `error.code`; `error.details` contains non-sensitive
 * diagnostics that are safe to include in Action logs.
 */
export class KovaError extends Error {
  /**
   * @param {string} code One of {@link KOVA_ERROR_CODES}.
   * @param {string} message Human-readable, single-line failure summary.
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options]
   */
  constructor(code, message, { cause, details = {} } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'KovaError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * @typedef {object} KovaTarget
 * @property {string} id Canonical Kova release target identifier.
 * @property {string} nodePlatform Value reported by `process.platform`.
 * @property {string} nodeArch Value reported by `process.arch`.
 * @property {string} target Canonical Kova release target identifier.
 * @property {string} triple Target triple describing the released executable.
 * @property {string} archiveFormat Release archive format (`tar.gz` or `zip`).
 * @property {string} executable Name of the Kova executable in the archive.
 */

const target = (id, nodePlatform, nodeArch, triple, archiveFormat, executable) =>
  Object.freeze({
    id,
    nodePlatform,
    nodeArch,
    target: id,
    triple,
    archiveFormat,
    executable,
  });

/** Supported Kova release targets, keyed by canonical target identifier. */
export const KOVA_PLATFORMS = Object.freeze({
  'macos-arm64': target(
    'macos-arm64',
    'darwin',
    'arm64',
    'aarch64-apple-darwin',
    'tar.gz',
    'kova',
  ),
  'linux-x86_64': target(
    'linux-x86_64',
    'linux',
    'x64',
    'x86_64-unknown-linux-musl',
    'tar.gz',
    'kova',
  ),
  'linux-aarch64': target(
    'linux-aarch64',
    'linux',
    'arm64',
    'aarch64-unknown-linux-musl',
    'tar.gz',
    'kova',
  ),
  'windows-x86_64': target(
    'windows-x86_64',
    'win32',
    'x64',
    'x86_64-pc-windows-msvc',
    'zip',
    'kova.exe',
  ),
});

/** Stable identifiers accepted by {@link resolveKovaTarget}. */
export const KOVA_SUPPORTED_TARGETS = Object.freeze(Object.keys(KOVA_PLATFORMS));

const KOVA_TARGETS_BY_PLATFORM = Object.freeze(
  Object.fromEntries(
    Object.values(KOVA_PLATFORMS).map((entry) => [
      `${entry.nodePlatform}\0${entry.nodeArch}`,
      entry,
    ]),
  ),
);

/**
 * Resolve a Node platform/architecture pair to its Kova release target.
 *
 * @param {string} [nodePlatform] Defaults to `process.platform`.
 * @param {string} [nodeArch] Defaults to `process.arch`.
 * @returns {KovaTarget} A frozen target descriptor.
 * @throws {KovaError} `KOVA_INVALID_PLATFORM` for malformed values and
 * `KOVA_UNSUPPORTED_PLATFORM` for valid but unsupported combinations.
 */
export function resolveKovaTarget(nodePlatform, nodeArch) {
  const platform = nodePlatform === undefined ? process.platform : nodePlatform;
  const arch = nodeArch === undefined ? process.arch : nodeArch;

  if (typeof platform !== 'string' || platform.trim() === '') {
    throw new KovaError(
      KOVA_ERROR_CODES.INVALID_PLATFORM,
      'Kova platform must be a non-empty string.',
      { details: { platform } },
    );
  }

  if (typeof arch !== 'string' || arch.trim() === '') {
    throw new KovaError(
      KOVA_ERROR_CODES.INVALID_PLATFORM,
      'Kova architecture must be a non-empty string.',
      { details: { arch } },
    );
  }

  const normalizedPlatform = platform.trim();
  const normalizedArch = arch.trim();
  const key = `${normalizedPlatform}\0${normalizedArch}`;
  const resolved = Object.hasOwn(KOVA_TARGETS_BY_PLATFORM, key)
    ? KOVA_TARGETS_BY_PLATFORM[key]
    : undefined;

  if (resolved === undefined) {
    throw new KovaError(
      KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM,
      `Kova does not publish a toolchain for ${normalizedPlatform}/${normalizedArch}.`,
      {
        details: {
          platform: normalizedPlatform,
          arch: normalizedArch,
          supported: KOVA_SUPPORTED_TARGETS,
        },
      },
    );
  }

  return resolved;
}

