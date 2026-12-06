import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeKovaDigest, parseKovaVersion, verifyKovaDigest } from './manifest.mjs';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS, KovaError } from './platform.mjs';

const execFileAsync = promisify(execFile);
const INSTALL_RECORD = '.kova-install';
const EXECUTABLE_MODE = 0o755;

/**
 * Resolve the tar executable used to inspect and extract a Kova archive.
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

function tarInvocation(archive, destination, windows) {
  const resolvedArchive = windows ? path.resolve(archive) : archive;
  const resolvedDestination = windows ? path.resolve(destination) : destination;
  const archiveArgument = windows ? `./${path.basename(resolvedArchive)}` : resolvedArchive;

  return {
    archive: archiveArgument,
    cwd: windows ? path.dirname(resolvedArchive) : resolvedDestination,
    extraction: [
      '-xf',
      archiveArgument,
      ...windows ? ['-C', resolvedDestination] : [],
      '--no-recursion',
      '--no-same-permissions',
      '--no-same-owner',
      '--',
    ],
  };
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
 * Verify the staged archive against the expected digest before extracting its
 * executable. Compare cached executables against the staged executable before
 * reusing them. An occupied directory that fails validation is preserved if
 * it cannot be replaced atomically.
 *
 * @param {KovaAtomicInstallInput} input Installation request.
 * @returns {Promise<{ executablePath: string, installDir: string }>} Installed executable and directory.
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
  const executablePath = path.join(installDir, platform.executable);
  const result = { executablePath, installDir };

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
    const tool = platform.archiveFormat === 'zip' && process.platform !== 'win32'
      ? 'unzip'
      : resolveTarCommand();
    await extractKovaExecutable(platform, archive, candidate, tool);
    const executable = path.join(candidate, platform.executable);
    const info = await lstat(executable);

    if (!info.isFile() || info.nlink !== 1 || info.size === 0) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova archive executable must be a non-empty regular file.');
    }

    await chmod(executable, EXECUTABLE_MODE);
    const identity = JSON.stringify([platform.id, version?.value, digest]);
    const checksum = await sha256File(executable);

    // Derive the expected executable checksum from the verified archive. A
    // cache entry controls both its local record and its executable bytes.
    if (await hasVerifiedInstall(result, identity, checksum)) return result;

    await writeFile(path.join(candidate, INSTALL_RECORD), identity, { flag: 'wx' });

    try {
      // A successful rename publishes a non-empty directory. Another writer's
      // rename cannot overwrite it, including through a path alias.
      await publishInstall(candidate, installDir);
    } catch (cause) {
      if (await hasVerifiedInstall(result, identity, checksum)) return result;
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

async function hasVerifiedInstall({ installDir, executablePath }, identity, checksum) {
  const record = path.join(installDir, INSTALL_RECORD);

  try {
    if (!(await lstat(installDir)).isDirectory()) return false;
    const recordInfo = await lstat(record);
    if (!recordInfo.isFile() || recordInfo.size !== Buffer.byteLength(identity)) return false;
    if (await readFile(record, 'utf8') !== identity) return false;

    const executable = await lstat(executablePath);
    if (!executable.isFile() || executable.nlink !== 1 || executable.size === 0) return false;
    if (process.platform !== 'win32') {
      if ((executable.mode & 0o7777) !== EXECUTABLE_MODE) return false;
      await access(executablePath, constants.X_OK);
    }

    return await sha256File(executablePath) === checksum;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function extractKovaExecutable(platform, archive, destination, tool) {
  const useUnzip = platform.archiveFormat === 'zip' && process.platform !== 'win32';
  const windowsTar = !useUnzip && process.platform === 'win32';
  const invocation = tarInvocation(archive, destination, windowsTar);
  const archiveArgument = invocation.archive;
  const env = { ...process.env };
  for (const key of ['TAR_OPTIONS', 'UNZIP', 'UNZIPOPT', 'ZIPINFO', 'ZIPINFOOPT']) delete env[key];
  const options = { cwd: invocation.cwd, env, windowsHide: true };

  try {
    const { stdout } = await execFileAsync(tool, useUnzip ? ['-Z', '-1', archiveArgument] : ['-tf', archiveArgument], options);
    // Select the executable at the archive root, including tar's ./ spelling.
    // No other archive paths or link targets are used as extraction arguments.
    const entries = stdout.split(/\r?\n/).filter((entry) => entry.replace(/^(?:\.\/)+/, '') === platform.executable);
    if (entries.length !== 1) {
      throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova archive must contain exactly one executable at its root.', {
        details: { executable: platform.executable },
      });
    }

    const [entry] = entries;
    const args = useUnzip
      ? ['-oq', archiveArgument, entry]
      : [...invocation.extraction, entry];
    await execFileAsync(tool, args, options);
  } catch (cause) {
    if (cause instanceof KovaError) throw cause;
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Could not extract the Kova executable.', { cause });
  }
}
