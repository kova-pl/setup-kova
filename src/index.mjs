import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeKovaDigest, parseKovaVersion } from './manifest.mjs';
import { KOVA_ERROR_CODES, KovaError, resolveKovaTarget } from './platform.mjs';

export {
  atomicInstallKovaToolchain,
  buildKovaCacheKey,
  KOVA_CACHE_DIR_NAME,
  KOVA_CACHE_KEY_PREFIX,
  resolveKovaCacheDir,
} from './cache.mjs';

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

/**
 * @typedef {object} KovaActionInputs
 * @property {ReturnType<typeof parseKovaVersion>} version Parsed version or channel selector.
 * @property {boolean} cache Whether cache restore/save is enabled.
 * @property {string|undefined} token Optional GitHub token for release API requests.
 */

/**
 * @typedef {object} KovaActionResult
 * @property {string} version Exact resolved Kova version.
 * @property {string} target Canonical Kova release target.
 * @property {string} digest Lowercase SHA-256 digest of the installed archive.
 * @property {string} executablePath Absolute path to the installed Kova executable.
 * @property {boolean} cacheHit Whether the toolchain came from cache.
 */

/**
 * @typedef {object} KovaActionDependencies
 * @property {() => import('./platform.mjs').KovaTarget} [resolveTarget] Host target resolver.
 * @property {(request: {
 *   inputs: KovaActionInputs,
 *   target: import('./platform.mjs').KovaTarget,
 *   env: Record<string, string|undefined>,
 * }) => Promise<KovaActionResult>|KovaActionResult} [installToolchain] Installer supplied by a later wave.
 * @property {(name: string, value: string) => void|Promise<void>} [setOutput] Action output writer.
 * @property {(file: string, content: string) => void|Promise<void>} [appendFile] Appends content to a runner file.
 */

/**
 * Apply a completed installation to the runner.
 *
 * `GITHUB_PATH` receives the directory containing the installed executable and
 * `GITHUB_OUTPUT` receives the declared Action outputs. The caller supplies
 * `appendFile` so this step remains testable without touching the runner.
 *
 * @param {KovaActionResult & { target: import('./platform.mjs').KovaTarget }} result Installation result.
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

  if (!path.isAbsolute(result.executablePath)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova executable path must be absolute.');
  }

  if (typeof appendFile !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action appendFile dependency must be a function.');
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
 * The default dependencies deliberately stop at `KOVA_NOT_IMPLEMENTED`; a
 * later wave supplies the resolve, download, verify, install, and cache steps
 * through `dependencies.installToolchain`. This keeps the Action entry
 * importable and testable without network or filesystem access.
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   dependencies?: KovaActionDependencies,
 * }} [options]
 * @returns {Promise<Readonly<KovaActionResult>>} Installed toolchain result.
 * @throws {KovaError} Input validation errors or `KOVA_NOT_IMPLEMENTED`.
 */
export async function runKovaAction({ env = process.env, dependencies = {} } = {}) {
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action dependencies must be an object.');
  }

  const inputs = parseKovaActionInputs(env);
  const resolveTarget = dependencies.resolveTarget ?? resolveKovaTarget;

  if (typeof resolveTarget !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action resolveTarget dependency must be a function.');
  }

  const setOutput = dependencies.setOutput;

  if (setOutput !== undefined && typeof setOutput !== 'function') {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action setOutput dependency must be a function.');
  }

  const target = await resolveTarget();

  if (typeof dependencies.installToolchain !== 'function') {
    throw new KovaError(
      KOVA_ERROR_CODES.NOT_IMPLEMENTED,
      'Kova toolchain resolution, download, and installation are not implemented in this contract wave.',
      { details: { version: inputs.version.value, target: target.id } },
    );
  }

  const result = await dependencies.installToolchain({ inputs, target, env });

  if (result?.target !== target.id) {
    throw new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'Kova Action result target does not match the resolved target.', {
      details: { expected: target.id, actual: result?.target },
    });
  }

  const normalized = await applyKovaActionResult(result, env, dependencies.appendFile ?? appendGitHubFile);

  if (setOutput !== undefined) {
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.VERSION, normalized.version);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.TARGET, normalized.target);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.DIGEST, normalized.digest);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.KOVA_PATH, normalized.executablePath);
    await setOutput.call(dependencies, KOVA_ACTION_OUTPUTS.CACHE_HIT, String(normalized.cacheHit));
  }

  return normalized;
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
  return `${name}=${value.replaceAll('\n', '%0A').replaceAll('\r', '%0D')}`;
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
    const message = error instanceof KovaError ? `${error.code}: ${error.message}` : String(error);
    console.error(`setup-kova: ${message}`);
    process.exitCode = 1;
  });
}
