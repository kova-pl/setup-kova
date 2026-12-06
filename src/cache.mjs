import path from 'node:path';
import { normalizeKovaDigest, parseKovaVersion } from './manifest.mjs';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS, KovaError } from './platform.mjs';

/** Version prefix for Kova toolchain cache keys. */
export const KOVA_CACHE_KEY_PREFIX = 'kova-v1';

/** Directory name for the local Kova toolchain cache. */
export const KOVA_CACHE_DIR_NAME = '.kova-cache';

/**
 * Resolve the cache directory used by the Action.
 *
 * `KOVA_CACHE_DIR` is preferred, then the GitHub Actions tool cache, then a
 * user cache directory. Returns `undefined` when no host directory can be
 * determined.
 *
 * @param {Record<string, string|undefined>} [env] Environment mapping.
 * @param {string} [home] Home directory override for tests.
 * @returns {string|undefined} Absolute cache directory.
 */
export function resolveKovaCacheDir(env = process.env, home = env.HOME) {
  const configured = env.KOVA_CACHE_DIR;

  if (typeof configured === 'string' && path.isAbsolute(configured)) {
    return path.join(configured, KOVA_CACHE_DIR_NAME);
  }

  const runnerToolCache = env.RUNNER_TOOL_CACHE;

  if (typeof runnerToolCache === 'string' && path.isAbsolute(runnerToolCache)) {
    return path.join(runnerToolCache, KOVA_CACHE_DIR_NAME);
  }

  if (typeof home === 'string' && path.isAbsolute(home)) {
    return path.join(home, '.cache', KOVA_CACHE_DIR_NAME);
  }

  return undefined;
}

/**
 * @typedef {object} KovaCacheKeyInput
 * @property {string} target Canonical Kova release target.
 * @property {string} version Exact SemVer version of the release.
 * @property {string} digest SHA-256 digest of the release archive.
 */

/**
 * Build the exact-match cache key for one verified Kova toolchain archive.
 *
 * The key binds all three release identities together so a version or target
 * mistake cannot reuse an archive installed for another platform. The prefix
 * allows the cache-key schema to evolve without colliding with older runs.
 *
 * @param {KovaCacheKeyInput} input Release identity.
 * @returns {string} Deterministic cache key.
 * @throws {KovaError} `KOVA_INVALID_CACHE_KEY` for an unsupported target,
 * non-exact version, or malformed digest.
 */
export function buildKovaCacheKey(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_CACHE_KEY, 'Kova cache key input must be an object.');
  }

  const target = input.target;

  if (typeof target !== 'string' || !Object.hasOwn(KOVA_PLATFORMS, target)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_CACHE_KEY, 'Kova cache key requires a supported target.', {
      details: { target },
    });
  }

  let version;

  try {
    version = parseKovaVersion(input.version);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_CACHE_KEY, 'Kova cache key requires an exact version.', {
      cause: error,
      details: { version: input.version },
    });
  }

  if (version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_CACHE_KEY, 'Kova cache key requires an exact version.', {
      details: { version: input.version },
    });
  }

  let digest;

  try {
    digest = normalizeKovaDigest(input.digest);
  } catch (error) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_CACHE_KEY, 'Kova cache key requires a valid SHA-256 digest.', {
      cause: error,
      details: { digest: input.digest },
    });
  }

  return `${KOVA_CACHE_KEY_PREFIX}-${target}-${version.value}-${digest}`;
}

/**
 * @typedef {object} KovaAtomicInstallInput
 * @property {string} target Canonical Kova release target.
 * @property {string} archivePath Absolute path to the verified release archive.
 * @property {string} installDir Absolute destination directory for the toolchain.
 */

/**
 * Atomically install a verified Kova archive.
 *
 * The implementation is deferred to a later wave. Its contract is to extract
 * into a sibling staging directory, verify the expected executable, and rename
 * the staged directory into place so readers never observe a partial install.
 *
 * @param {KovaAtomicInstallInput} input Installation request.
 * @returns {Promise<{ executablePath: string, installDir: string }>} Installed executable and directory.
 * @throws {KovaError} `KOVA_INVALID_ARGUMENT`, `KOVA_UNSUPPORTED_PLATFORM`, or
 * `KOVA_NOT_IMPLEMENTED` for the current contract stub.
 */
export async function atomicInstallKovaToolchain(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova atomic install input must be an object.');
  }

  const platform = typeof input.target === 'string' && Object.hasOwn(KOVA_PLATFORMS, input.target)
    ? KOVA_PLATFORMS[input.target]
    : undefined;

  if (platform === undefined) {
    throw new KovaError(KOVA_ERROR_CODES.UNSUPPORTED_PLATFORM, 'Kova atomic install requires a supported target.', {
      details: { target: input.target, supported: Object.keys(KOVA_PLATFORMS) },
    });
  }

  if (typeof input.archivePath !== 'string' || !path.isAbsolute(input.archivePath)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova archive path must be absolute.');
  }

  if (typeof input.installDir !== 'string' || !path.isAbsolute(input.installDir)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova install directory must be absolute.');
  }

  throw new KovaError(
    KOVA_ERROR_CODES.NOT_IMPLEMENTED,
    'Atomic Kova toolchain installation is not implemented in this contract wave.',
    {
      details: {
        target: input.target,
        executable: platform.executable,
        archivePath: input.archivePath,
        installDir: input.installDir,
      },
    },
  );
}
