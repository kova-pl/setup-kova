import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractKovaArchive } from './archive.mjs';
import { normalizeKovaDigest, parseKovaVersion, verifyKovaDigest } from './manifest.mjs';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS, KovaError } from './platform.mjs';

const INSTALL_RECORD = '.kova-install';

/**
 * Resolve the system tar executable.
 *
 * Windows ships bsdtar in System32, while a GNU tar earlier on `PATH` can
 * reject Windows archive paths. Prefer the system bsdtar when available and
 * retain `tar` as the portable fallback on every platform.
 *
 * @param {object} [options] Resolution inputs.
 * @param {string} [options.platform] Node platform override.
 * @param {string|undefined} [options.systemRoot] Windows system root override.
 * @param {(file: string) => boolean} [options.exists] Path probe.
 * @returns {string} Tar executable name or absolute path.
 */
export function resolveTarCommand({
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  exists = existsSync,
} = {}) {
  if (typeof exists !== 'function') return 'tar';
  if (platform !== 'win32' || typeof systemRoot !== 'string' || systemRoot.trim() === '') {
    return 'tar';
  }

  const executable = path.win32.join(systemRoot, 'System32', 'tar.exe');
  try {
    return exists(executable) ? executable : 'tar';
  } catch {
    return 'tar';
  }
}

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

  // Escape uppercase letters with a character outside the SemVer alphabet.
  // The supported target prefixes are distinct and the digest has fixed width.
  const encodedVersion = version.value.replace(/[A-Z]/g, (letter) => `~${letter.toLowerCase()}`);
  return `${KOVA_CACHE_KEY_PREFIX}-${target}-${encodedVersion}-${digest}`;
}

/**
 * @typedef {object} KovaAtomicInstallInput
 * @property {string} target Canonical Kova release target.
 * @property {string} archivePath Absolute path to the release archive.
 * @property {string} installDir Absolute destination directory for the toolchain.
 * @property {string} digest Expected SHA-256 from the release contract.
 * @property {string} [version] Exact release version, when known.
 */

/**
 * Atomically install a verified Kova archive.
 *
 * Verify the staged archive before extracting it, then compare a cached
 * installation against the complete staged tree before reuse. Preserve
 * occupied directories that cannot be replaced atomically.
 *
 * @param {KovaAtomicInstallInput} input Installation request.
 * @returns {Promise<{ executablePath: string, installDir: string, keelcPath?: string }>} Installed toolchain paths.
 * @throws {KovaError} Invalid input, failed verification, or failed installation.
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

  const version = input.version === undefined ? undefined : parseKovaVersion(input.version);

  if (version !== undefined && version.kind !== 'exact') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_VERSION, 'Kova atomic install requires an exact version.');
  }

  const expectedDigest = normalizeKovaDigest(input.digest);
  const installDir = path.resolve(input.installDir);
  const parent = path.dirname(installDir);

  if (parent === installDir) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova install directory must have a parent directory.');
  }

  let staging;
  let installFailed = false;

  try {
    if (!(await stat(input.archivePath)).isFile()) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova archive must be a regular file.');
    }

    await mkdir(parent, { recursive: true });
    staging = await mkdtemp(path.join(parent, '.kova-stage-'));

    const archive = path.join(staging, `archive.${platform.archiveFormat}`);
    await copyFile(input.archivePath, archive);
    const digest = verifyKovaDigest(expectedDigest, await sha256File(archive));

    const candidate = path.join(staging, 'install');
    await mkdir(candidate);
    const { executable, keelc } = await extractKovaArchive(platform, archive, candidate);
    const result = { executablePath: path.join(installDir, executable), installDir };
    if (keelc !== undefined) result.keelcPath = path.join(installDir, keelc);

    const identity = JSON.stringify([platform.id, version?.value, digest]);
    await writeFile(path.join(candidate, INSTALL_RECORD), identity, { flag: 'wx' });
    if (await hasVerifiedInstall(installDir, candidate)) return result;

    try {
      // A successful rename publishes a non-empty directory. Another writer's
      // rename cannot overwrite it, including through a path alias.
      await publishInstall(candidate, installDir);
    } catch (cause) {
      if (await hasVerifiedInstall(installDir, candidate)) return result;
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Could not publish the verified Kova installation.', {
        cause,
        details: { installDir },
      });
    }

    return result;
  } catch (cause) {
    installFailed = true;
    if (cause instanceof KovaError) throw cause;
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Could not install the Kova toolchain.', {
      cause,
      details: { installDir },
    });
  } finally {
    if (staging !== undefined) {
      try {
        await rm(staging, { recursive: true, force: true });
      } catch (cause) {
        if (!installFailed) {
          throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Could not clean up the Kova staging directory.', {
            cause,
            details: { staging },
          });
        }
      }
    }
  }
}

async function publishInstall(candidate, installDir) {
  try {
    await rename(candidate, installDir);
  } catch (cause) {
    if (process.platform !== 'win32') throw cause;

    // Windows rename requires a vacant destination. Nonrecursive removal
    // preserves a directory populated by a concurrent installer.
    let destination;
    try {
      destination = await lstat(installDir);
      if (destination.isDirectory()) await rmdir(installDir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (destination && !destination.isDirectory()) throw cause;

    await rename(candidate, installDir);
  }
}

async function hasVerifiedInstall(installDir, candidate) {
  try {
    return await matchesStagedTree(installDir, candidate);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

async function matchesStagedTree(actual, expected) {
  const expectedInfo = await lstat(expected);
  const actualInfo = await lstat(actual);
  if (expectedInfo.isDirectory()) {
    if (!actualInfo.isDirectory()) return false;
    const expectedNames = await readdir(expected);
    const actualNames = new Set(await readdir(actual));
    if (expectedNames.length !== actualNames.size) return false;
    for (const name of expectedNames) {
      if (!actualNames.has(name) || !(await matchesStagedTree(path.join(actual, name), path.join(expected, name)))) {
        return false;
      }
    }
    return true;
  }

  if (!actualInfo.isFile() || actualInfo.nlink !== 1 || actualInfo.size !== expectedInfo.size) return false;
  if (process.platform !== 'win32') {
    if ((actualInfo.mode & 0o7777) !== (expectedInfo.mode & 0o7777)) return false;
    if (expectedInfo.mode & 0o111) await access(actual, constants.X_OK);
  }
  return await sha256File(actual) === await sha256File(expected);
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
