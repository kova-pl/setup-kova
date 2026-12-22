import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import {
  applyKovaActionResult,
  atomicInstallKovaToolchain,
  buildKovaCacheKey,
  KOVA_ACTION_INPUTS,
  KOVA_ACTION_OUTPUTS,
  KOVA_GITHUB_OUTPUT_ENV,
  KOVA_GITHUB_PATH_ENV,
  parseKovaActionInputs,
  resolveKovaCacheDir,
  runKovaAction,
} from '../src/index.mjs';
import { extractKovaArchive } from '../src/archive.mjs';
import { resolveTarCommand } from '../src/cache.mjs';
import { KOVA_ERROR_CODES, KovaError, resolveKovaTarget } from '../src/platform.mjs';

const execFileAsync = promisify(execFile);
const VERSION = '0.4.3';
const TARGET = resolveKovaTarget('linux', 'x64');
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

async function makeWorkspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'setup kova test-'));
  return {
    root,
    cacheDir: path.join(root, 'cache'),
    pathFile: path.join(root, 'github-path'),
    outputFile: path.join(root, 'github-output'),
  };
}

async function cleanup(root) {
  await rm(root, { recursive: true, force: true });
}

function archiveName(version = VERSION, target = TARGET) {
  return `kova-v${version}-${target.id}.${target.archiveFormat}`;
}

function resolvedRelease(digest = DIGEST) {
  return Object.freeze({
    version: VERSION,
    target: TARGET.id,
    digest,
    archive: archiveName(),
    url: `https://github.com/kova-pl/kova/releases/download/v${VERSION}/${archiveName()}`,
    format: TARGET.archiveFormat,
  });
}
function releaseManifest(digest = DIGEST, version = VERSION) {
  return {
    version,
    assets: {
      [TARGET.id]: {
        archive: archiveName(version),
        sha256: digest,
        url: `https://github.com/kova-pl/kova/releases/download/v${version}/${archiveName(version)}`,
      },
    },
    checksums: [`${digest}  ${archiveName(version)}`],
  };
}
function releaseFromTag(tag, digest = DIGEST) {
  const version = tag.replace(/^(?:release\/v|v)/, '');
  return {
    tag_name: tag,
    assets: [{
      name: archiveName(version),
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/kova-pl/kova/releases/download/v${version}/${archiveName(version)}`,
    }],
  };
}
function releaseTagApiUrl(tag) {
  return `https://api.github.com/repos/kova-pl/kova/releases/tags/${encodeURIComponent(tag)}`;
}
async function writeArchive(directory, version = VERSION) {
  const executable = path.join(directory, TARGET.executable);
  await writeFile(executable, '#!/bin/sh\necho kova\n', { mode: 0o755 });
  const archive = archiveName(version);
  const args = TARGET.archiveFormat === 'zip'
    ? ['-cq', archive, TARGET.executable]
    : ['-czf', archive, TARGET.executable];
  if (TARGET.archiveFormat === 'zip') {
    await execFileAsync('zip', args, { cwd: directory });
  } else {
    await execFileAsync('tar', args, { cwd: directory });
  }
  return { archive: path.join(directory, archive), digest: await sha256File(path.join(directory, archive)) };
}
async function sha256File(file) {
  const bytes = await readFile(file);
  return createHash('sha256').update(bytes).digest('hex');
}

function tarField(value, size) {
  return Buffer.from(`${value.toString(8).padStart(size - 1, '0')}\0`, 'ascii');
}

function tarHeader(name, size, type = 0, mode = 0o644) {
  const header = Buffer.alloc(512);
  Buffer.from(name).copy(header, 0, 0, 100);
  tarField(mode, 8).copy(header, 100);
  tarField(0, 8).copy(header, 108);
  tarField(0, 8).copy(header, 116);
  tarField(size, 12).copy(header, 124);
  tarField(0, 12).copy(header, 136);
  header.fill(32, 148, 156);
  header[156] = type;
  Buffer.from('ustar\0').copy(header, 257);
  Buffer.from('00').copy(header, 263);
  Buffer.from(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')} \0`, 'ascii')
    .copy(header, 148);
  return header;
}

function tarEntry(name, content, type = 0, mode = 0o644) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const padding = Buffer.alloc((512 - (bytes.length % 512)) % 512);
  return Buffer.concat([tarHeader(name, bytes.length, type, mode), bytes, padding]);
}

function paxPathRecord(name) {
  const body = `path=${name}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (String(length).length + 1 + Buffer.byteLength(body) !== length) {
    length = String(length).length + 1 + Buffer.byteLength(body);
  }
  return `${length} ${body}`;
}

function longTarEntry(name, content, kind) {
  const legacyName = Buffer.from(name).subarray(0, 100).toString();
  const extension = kind === 'gnu'
    ? tarEntry('LongLink', `${name}\0`, 76)
    : tarEntry('PaxHeaders.0/entry', paxPathRecord(name), 120);
  return Buffer.concat([extension, tarEntry(legacyName, content)]);
}

async function writeLongPathArchive(directory, unsafePath) {
  const dotPath = `${'sdk/long/'.padEnd(99, 'a')}.tail.txt`;
  const spacePath = `${'sdk/long/'.padEnd(99, 'b')} tail.txt`;
  const entries = [
    tarEntry('sdk/bin/kova', '#!/bin/sh\n', 0, 0o755),
    tarEntry('sdk/lib/libkeel_rt.a', 'runtime'),
    tarEntry('sdk/std', '', 53),
    tarEntry('sdk/include', '', 53),
    longTarEntry(dotPath, 'gnu longlink', 'gnu'),
    longTarEntry(spacePath, 'pax long path', 'pax'),
  ];
  if (unsafePath !== undefined) entries.push(longTarEntry(unsafePath, 'unsafe', 'gnu'));
  const archive = path.join(directory, 'long-path.tar.gz');
  await writeFile(archive, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  return { archive, dotPath, spacePath };
}
function baseEnv(workspace, extra = {}) {
  return {
    INPUT_CACHE: 'true',
    INPUT_VERSION: VERSION,
    KOVA_CACHE_DIR: workspace.cacheDir,
    [KOVA_GITHUB_PATH_ENV]: workspace.pathFile,
    [KOVA_GITHUB_OUTPUT_ENV]: workspace.outputFile,
    ...extra,
  };
}
function makeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes[url];
    if (route === undefined) {
      return { status: 404, headers: {}, url, body: 'not found' };
    }
    if (typeof route === 'number') {
      return { status: route, headers: {}, url, body: 'error' };
    }
    if (typeof route === 'string') {
      return { status: 200, headers: {}, url, body: route };
    }
    return { status: route.status ?? 200, headers: route.headers ?? {}, url: route.url ?? url, body: route.body };
  };
  return { fetch, calls };
}

function streamResponse(chunks, { status = 200, headers = {}, onCancel, close = true } = {}) {
  const values = Array.isArray(chunks) ? chunks : [chunks];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of values) {
        controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      }

      if (close) controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });

  return {
    status,
    headers,
    body,
    text: () => { throw new Error('response text() must not buffer streamed bytes'); },
    arrayBuffer: () => { throw new Error('response arrayBuffer() must not buffer streamed bytes'); },
  };
}

async function runWith(workspace, dependencies, extraEnv = {}) {
  const outputs = [];
  const appended = [];
  const cachedir = workspace.cacheDir;

  const report = await runKovaAction({
    env: baseEnv(workspace, extraEnv),
    dependencies: {
      resolveTarget: () => TARGET,
      resolveCacheDir: () => cachedir,
      setOutput: (name, value) => outputs.push([name, value]),
      appendFile: (file, content) => appended.push([file, content]),
      ...dependencies,
    },
  });

  return { report, outputs, appended };
}

test('action metadata declares the Node 24 entry point and exact inputs/outputs', async () => {
  const action = await readFile(new URL('../action.yml', import.meta.url), 'utf8');
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.match(action, /name: Setup Kova/);
  assert.match(action, /^  using: node24$/m);
  assert.match(action, /main: src\/index\.mjs/);
  assert.match(action, /cache-hit:/);

  for (const input of Object.values(KOVA_ACTION_INPUTS)) {
    assert.match(action, new RegExp(`${input}:\\r?\\n`, 'i'));
  }

  for (const output of Object.values(KOVA_ACTION_OUTPUTS)) {
    assert.match(action, new RegExp(`${output}:\\r?\\n`, 'i'));
  }

  assert.equal(packageJson.name, 'setup-kova');
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.main, 'src/index.mjs');
  assert.equal(packageJson.engines.node, '>=24');
});

test('parseKovaActionInputs validates selectors and applies defaults', () => {
  const workspace = path.join(tmpdir(), 'setup-kova-input-test');
  const env = baseEnv({ cacheDir: workspace });
  const defaultInputs = parseKovaActionInputs({ ...env, INPUT_VERSION: undefined });

  assert.deepEqual(defaultInputs.version, { value: 'latest', floating: true, kind: 'latest' });
  assert.equal(defaultInputs.cache, true);
  assert.equal(defaultInputs.token, undefined);

  const exact = parseKovaActionInputs({ ...env, INPUT_VERSION: '0.4.3', INPUT_CACHE: 'false', INPUT_TOKEN: ' secret ' });
  assert.deepEqual(exact.version, { value: '0.4.3', floating: false, kind: 'exact' });
  assert.equal(exact.cache, false);
  assert.equal(exact.token, 'secret');

  for (const tag of ['v0.4.3', 'release/v0.4.3']) {
    const tagged = parseKovaActionInputs({ ...env, INPUT_VERSION: tag });
    assert.deepEqual(tagged.version, { value: '0.4.3', floating: false, kind: 'exact', tag });
  }

  assert.throws(() => parseKovaActionInputs({ ...env, INPUT_CACHE: 'yes' }), (error) =>
    error instanceof KovaError && error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT);
  assert.throws(() => parseKovaActionInputs({ ...env, INPUT_VERSION: '0.4.3', INPUT_CHANNEL: 'latest' }), (error) =>
    error instanceof KovaError && error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT);
  assert.throws(() => parseKovaActionInputs({ ...env, INPUT_CHANNEL: 'canary' }), (error) =>
    error instanceof KovaError && error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT);
  assert.throws(() => parseKovaActionInputs({ ...env, INPUT_VERSION: 'v0.4.x' }), (error) =>
    error instanceof KovaError && error.code === KOVA_ERROR_CODES.INVALID_VERSION);
});

test('cache contracts bind target, exact version and digest', () => {
  const key = buildKovaCacheKey({ target: TARGET.id, version: VERSION, digest: DIGEST });
  const cacheRoot = path.join(tmpdir(), 'setup-kova-cache-contract');
  const toolCacheRoot = path.join(tmpdir(), 'setup-kova-tool-cache-contract');

  assert.match(key, /^kova-v1-/);
  assert.notEqual(key, buildKovaCacheKey({ target: 'linux-aarch64', version: VERSION, digest: DIGEST }));
  assert.notEqual(key, buildKovaCacheKey({ target: TARGET.id, version: '0.4.4', digest: DIGEST }));
  assert.notEqual(key, buildKovaCacheKey({ target: TARGET.id, version: VERSION, digest: OTHER_DIGEST }));
  assert.equal(resolveKovaCacheDir({ KOVA_CACHE_DIR: cacheRoot }), path.join(cacheRoot, '.kova-cache'));
  assert.equal(resolveKovaCacheDir({ RUNNER_TOOL_CACHE: toolCacheRoot }), path.join(toolCacheRoot, '.kova-cache'));
});

test('tar resolution prefers Windows System32 bsdtar and falls back safely', () => {
  const systemRoot = 'C:\\Program Files\\Windows';
  const systemTar = path.win32.join(systemRoot, 'System32', 'tar.exe');
  const missing = path.win32.join('D:\\Absent', 'System32', 'tar.exe');

  assert.equal(resolveTarCommand({
    platform: 'win32',
    systemRoot,
    exists: (file) => file === systemTar,
  }), systemTar);
  assert.equal(resolveTarCommand({
    platform: 'win32',
    systemRoot,
    exists: (file) => file === missing,
  }), 'tar');
  assert.equal(resolveTarCommand({
    platform: 'win32',
    systemRoot,
    exists: () => { throw new Error('probe failed'); },
  }), 'tar');
  assert.equal(resolveTarCommand({ platform: 'win32', systemRoot: '', exists: () => true }), 'tar');
  assert.equal(resolveTarCommand({ platform: 'linux', systemRoot, exists: () => true }), 'tar');
  assert.equal(resolveTarCommand({ platform: 'darwin', systemRoot, exists: () => true }), 'tar');
});

test('applyKovaActionResult writes one PATH line and exact outputs', async () => {
  const workspace = await makeWorkspace();
  const writes = [];

  try {
    const normalized = await applyKovaActionResult(
      {
        ...resolvedRelease(),
        executablePath: path.join(workspace.cacheDir, 'cached', 'kova'),
        cacheHit: true,
      },
      baseEnv(workspace),
      async (file, content) => writes.push([file, content]),
    );

    assert.deepEqual(writes, [
      [workspace.pathFile, `${path.join(workspace.cacheDir, 'cached')}\n`],
      [workspace.outputFile, `version=${VERSION}\n`],
      [workspace.outputFile, `target=${TARGET.id}\n`],
      [workspace.outputFile, `digest=${DIGEST}\n`],
      [workspace.outputFile, `kova-path=${path.join(workspace.cacheDir, 'cached', 'kova')}\n`],
      [workspace.outputFile, 'cache-hit=true\n'],
    ]);
    assert.deepEqual(normalized, {
      version: VERSION,
      target: TARGET.id,
      digest: DIGEST,
      executablePath: path.join(workspace.cacheDir, 'cached', 'kova'),
      cacheHit: true,
    });
  } finally {
    await cleanup(workspace.root);
  }
});

test('runKovaAction resolves release, writes success outputs and PATH', async () => {
  const workspace = await makeWorkspace();
  const release = resolvedRelease();
  const calls = [];

  try {
    const { report, outputs, appended } = await runWith(workspace, {
      fetchRelease: async (request) => {
        calls.push(request);
        return releaseManifest();
      },
      installRelease: async ({ release }) => ({ ...release, executablePath: path.join(workspace.cacheDir, 'x', 'kova'), cacheHit: false }),
    });

    assert.deepEqual(calls[0].inputs.version, { value: VERSION, floating: false, kind: 'exact' });
    assert.equal(report.version, VERSION);
    assert.equal(report.target, TARGET.id);
    assert.equal(report.digest, DIGEST);
    assert.equal(report.cacheHit, false);
    assert.deepEqual(outputs, [
      ['version', VERSION],
      ['target', TARGET.id],
      ['digest', DIGEST],
      ['kova-path', path.join(workspace.cacheDir, 'x', 'kova')],
      ['cache-hit', 'false'],
    ]);
    assert.deepEqual(appended.map(([file]) => file), [workspace.pathFile, workspace.outputFile, workspace.outputFile, workspace.outputFile, workspace.outputFile, workspace.outputFile]);
    assert.ok(release.archive.endsWith('tar.gz'));
  } finally {
    await cleanup(workspace.root);
  }
});

test('explicit release tags are queried once and normalize prerelease and build metadata', async () => {
  const workspace = await makeWorkspace();
  const cases = [
    ['v0.4.3', '0.4.3'],
    ['release/v0.4.3', '0.4.3'],
    ['release/v0.4.3-rc.1+build.7', '0.4.3-rc.1+build.7'],
  ];

  try {
    for (const [tag, version] of cases) {
      const calls = [];
      const { report } = await runWith(workspace, {
        fetch: async (url) => {
          calls.push(url);
          return { status: 200, headers: {}, url, body: JSON.stringify(releaseFromTag(tag)) };
        },
        installRelease: async ({ release }) => ({
          ...release,
          executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
          cacheHit: false,
        }),
      }, { INPUT_VERSION: tag });

      assert.deepEqual(calls, [releaseTagApiUrl(tag)]);
      assert.equal(report.version, version);
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('a bare version queries the v tag first and stops after a successful lookup', async () => {
  const workspace = await makeWorkspace();
  const calls = [];

  try {
    const { report } = await runWith(workspace, {
      fetch: async (url) => {
        calls.push(url);
        return { status: 200, headers: {}, url, body: JSON.stringify(releaseFromTag(`v${VERSION}`)) };
      },
      installRelease: async ({ release }) => ({
        ...release,
        executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
      }),
    }, { INPUT_VERSION: VERSION });

    assert.deepEqual(calls, [releaseTagApiUrl(`v${VERSION}`)]);
    assert.equal(report.version, VERSION);
  } finally {
    await cleanup(workspace.root);
  }
});

test('a bare version falls back to the release/v tag only after a 404', async () => {
  const workspace = await makeWorkspace();
  const calls = [];
  const vUrl = releaseTagApiUrl(`v${VERSION}`);
  const releaseUrl = releaseTagApiUrl(`release/v${VERSION}`);

  try {
    const { report } = await runWith(workspace, {
      fetch: async (url) => {
        calls.push(url);
        if (url === vUrl) return { status: 404, headers: {}, url, body: 'not found' };
        assert.equal(url, releaseUrl);
        return { status: 200, headers: {}, url, body: JSON.stringify(releaseFromTag(`release/v${VERSION}`)) };
      },
      installRelease: async ({ release }) => ({
        ...release,
        executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
      }),
    }, { INPUT_VERSION: VERSION });

    assert.deepEqual(calls, [vUrl, releaseUrl]);
    assert.equal(report.version, VERSION);
  } finally {
    await cleanup(workspace.root);
  }
});

test('release tag lookup failures do not fall back unless the first bare-version lookup is 404', async () => {
  const workspace = await makeWorkspace();
  const vUrl = releaseTagApiUrl(`v${VERSION}`);
  const releaseUrl = releaseTagApiUrl(`release/v${VERSION}`);
  const scenarios = [
    { input: `v${VERSION}`, status: 404, expected: [vUrl], code: KOVA_ERROR_CODES.INVALID_VERSION },
    { input: `release/v${VERSION}`, status: 404, expected: [releaseUrl], code: KOVA_ERROR_CODES.INVALID_VERSION },
    { input: VERSION, status: 404, expected: [vUrl, releaseUrl], code: KOVA_ERROR_CODES.INVALID_VERSION },
    { input: VERSION, status: 500, expected: [vUrl], code: KOVA_ERROR_CODES.INVALID_ACTION_INPUT },
  ];

  try {
    for (const scenario of scenarios) {
      const calls = [];
      let installed = false;

      await assert.rejects(runWith(workspace, {
        fetch: async (url) => {
          calls.push(url);
          return { status: scenario.status, headers: {}, url, body: 'error' };
        },
        installRelease: async () => {
          installed = true;
          throw new Error('unexpected installation');
        },
      }, { INPUT_VERSION: scenario.input }), (error) => error.code === scenario.code);

      assert.deepEqual(calls, scenario.expected);
      assert.equal(installed, false);
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('the returned release tag must match the exact tag queried, including after fallback', async () => {
  const workspace = await makeWorkspace();
  const vUrl = releaseTagApiUrl(`v${VERSION}`);
  const releaseUrl = releaseTagApiUrl(`release/v${VERSION}`);
  const scenarios = [
    {
      input: `v${VERSION}`,
      responses: { [vUrl]: { status: 200, tag: `release/v${VERSION}` } },
      expected: [vUrl],
    },
    {
      input: VERSION,
      responses: {
        [vUrl]: { status: 404 },
        [releaseUrl]: { status: 200, tag: `v${VERSION}` },
      },
      expected: [vUrl, releaseUrl],
    },
  ];

  try {
    for (const scenario of scenarios) {
      const calls = [];
      let installed = false;

      await assert.rejects(runWith(workspace, {
        fetch: async (url) => {
          calls.push(url);
          const response = scenario.responses[url];
          return {
            status: response.status,
            headers: {},
            url,
            body: response.tag === undefined ? 'not found' : JSON.stringify(releaseFromTag(response.tag)),
          };
        },
        installRelease: async () => {
          installed = true;
          throw new Error('unexpected installation');
        },
      }, { INPUT_VERSION: scenario.input }), (error) => error.code === KOVA_ERROR_CODES.INVALID_VERSION);

      assert.deepEqual(calls, scenario.expected);
      assert.equal(installed, false);
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('token is sent only to trusted release hosts and stripped after redirect', async () => {
  const workspace = await makeWorkspace();
  const endpoints = {
    'https://api.github.com/repos/kova-pl/kova/releases/tags/v0.4.3': {
      status: 200,
      body: JSON.stringify({
        tag_name: `v${VERSION}`,
        assets: [
          { name: 'manifest.json', browser_download_url: 'https://github.com/kova-pl/kova/releases/download/v0.4.3/manifest.json' },
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/kova-pl/kova/releases/download/v0.4.3/SHA256SUMS.txt' },
        ],
      }),
    },
    'https://github.com/kova-pl/kova/releases/download/v0.4.3/manifest.json': {
      status: 200,
      body: JSON.stringify(releaseManifest()),
    },
    'https://github.com/kova-pl/kova/releases/download/v0.4.3/SHA256SUMS.txt': {
      status: 200,
      body: `${DIGEST}  ${archiveName()}\n`,
    },
  };
  const calls = [];

  try {
    await runKovaAction({
      env: baseEnv(workspace, { INPUT_TOKEN: 'token-value', KOVA_GITHUB_API_URL: 'https://api.github.com' }),
      dependencies: {
        resolveTarget: () => TARGET,
        resolveCacheDir: () => workspace.cacheDir,
        fetch: async (url, init) => {
          calls.push({ url, init });
          const route = endpoints[url];

          if (route === undefined) {
            return { status: 404, headers: {}, url, body: 'not found' };
          }

          return { status: route.status, headers: {}, url, body: route.body };
        },
        installRelease: async ({ release }) => ({
          ...release,
          executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
          cacheHit: false,
        }),
        appendFile: async () => {},
        setOutput: async () => {},
      },
    });

    const apiCall = calls.find(({ url }) => url.includes('api.github.com'));
    const manifestCall = calls.find(({ url }) => url.endsWith('/manifest.json'));
    assert.equal(apiCall.init.headers.Authorization, 'Bearer token-value');
    assert.equal(manifestCall.init.headers.Authorization, 'Bearer token-value');
  } finally {
    await cleanup(workspace.root);
  }
});

test('authorization is removed when a trusted request redirects to another origin', async () => {
  const source = 'https://api.github.com/repos/kova-pl/kova/releases/tags/v0.4.3';
  const target = 'https://objects.example.com/release.json';
  const calls = [];

  await runKovaAction({
    env: { ...baseEnv({ cacheDir: '/tmp/ignored', pathFile: '/tmp/ignored-path', outputFile: '/tmp/ignored-output' }), INPUT_TOKEN: 'secret' },
    dependencies: {
      resolveTarget: () => TARGET,
      resolveCacheDir: () => '/tmp/ignored',
      fetch: async (url, init) => {
        calls.push({ url, init });

        if (url === source) {
          return { status: 302, headers: { location: target }, url, body: '' };
        }

        return {
          status: 200,
          headers: {},
          url,
          body: JSON.stringify({ tag_name: `v${VERSION}`, assets: [] }),
        };
      },
      installRelease: async ({ release }) => ({ ...release, executablePath: '/tmp/ignored/kova', cacheHit: false }),
      appendFile: async () => {},
      setOutput: async () => {},
    },
  }).catch(() => {
    // The stub release stops after the redirect; only credential propagation is asserted.
  });

  const redirected = calls.find(({ url }) => url === target);
  assert.ok(redirected);
  assert.equal(redirected.init.headers.Authorization, undefined);
});

test('runKovaAction rejects malformed inputs and invalid runner files without writes', async () => {
  const workspace = await makeWorkspace();
  const release = resolvedRelease();
  const writes = [];

  try {
    await assert.rejects(
      runKovaAction({
        env: { ...baseEnv(workspace), INPUT_CACHE: 'nope' },
        dependencies: { resolveTarget: () => TARGET },
      }),
      (error) => error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT,
    );

    const installation = async ({ release }) => ({
      ...release,
      executablePath: path.join(workspace.cacheDir, 'installed', 'kova'),
      cacheHit: false,
    });

    await assert.rejects(
      runKovaAction({
        env: { ...baseEnv(workspace), [KOVA_GITHUB_OUTPUT_ENV]: '' },
        dependencies: {
          resolveTarget: () => TARGET,
          fetchRelease: async () => releaseManifest(),
          installRelease: installation,
          appendFile: async (file, content) => writes.push([file, content]),
        },
      }),
      (error) => error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT,
    );

    await assert.rejects(
      runKovaAction({
        env: { ...baseEnv(workspace), [KOVA_GITHUB_PATH_ENV]: '' },
        dependencies: {
          resolveTarget: () => TARGET,
          fetchRelease: async () => releaseManifest(),
          installRelease: installation,
          appendFile: async (file, content) => writes.push([file, content]),
        },
      }),
      (error) => error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT,
    );

    await assert.rejects(
      runKovaAction({
        env: baseEnv(workspace),
        dependencies: { resolveTarget: () => TARGET, fetchRelease: async () => release, installRelease: async ({ release }) => ({ ...release, executablePath: 'relative' }) },
      }),
      (error) => error.code === KOVA_ERROR_CODES.INVALID_ARGUMENT,
    );

    assert.deepEqual(writes, []);
  } finally {
    await cleanup(workspace.root);
  }
});

test('latest and nightly select the newest matching stable or prerelease release', async () => {
  const workspace = await makeWorkspace();
  const releases = [
    {
      tag_name: 'v0.4.3',
      assets: [{
        name: archiveName('0.4.3'),
        digest: `sha256:${DIGEST}`,
        browser_download_url: `https://github.com/kova-pl/kova/releases/download/v0.4.3/${archiveName('0.4.3')}`,
      }],
    },
    {
      tag_name: 'v0.5.0-beta.1',
      assets: [{
        name: archiveName('0.5.0-beta.1'),
        digest: `sha256:${OTHER_DIGEST}`,
        browser_download_url: `https://github.com/kova-pl/kova/releases/download/v0.5.0-beta.1/${archiveName('0.5.0-beta.1')}`,
      }],
    },
    {
      tag_name: 'v0.4.4',
      assets: [{
        name: archiveName('0.4.4'),
        digest: `sha256:${DIGEST}`,
        browser_download_url: `https://github.com/kova-pl/kova/releases/download/v0.4.4/${archiveName('0.4.4')}`,
      }],
    },
  ];

  try {
    const dependencies = {
      resolveTarget: () => TARGET,
      fetch: async (url) => {
        assert.equal(url, 'https://api.github.com/repos/kova-pl/kova/releases?per_page=100');
        return { status: 200, headers: {}, body: JSON.stringify(releases) };
      },
      installRelease: async ({ release }) => ({
        ...release,
        executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
        cacheHit: false,
      }),
      appendFile: async () => {},
      setOutput: async () => {},
    };

    const latest = await runKovaAction({
      env: baseEnv(workspace, { INPUT_VERSION: 'latest' }),
      dependencies,
    });
    assert.equal(latest.version, '0.4.4');

    const nightly = await runKovaAction({
      env: baseEnv(workspace, { INPUT_VERSION: 'nightly' }),
      dependencies,
    });
    assert.equal(nightly.version, '0.5.0-beta.1');
  } finally {
    await cleanup(workspace.root);
  }
});

test('v and release/v aliases for one version are deduplicated with v precedence', async () => {
  const workspace = await makeWorkspace();
  const newer = '0.4.4';
  const duplicate = '0.4.3';

  const record = (tag, digest = DIGEST) => {
    const version = tag.startsWith('v') ? tag.slice(1) : tag.replace(/^release\/v/, '');
    return {
      tag_name: tag,
      assets: [{
        name: archiveName(version),
        digest: `sha256:${digest}`,
        browser_download_url: `https://github.com/kova-pl/kova/releases/download/${tag}/${archiveName(version)}`,
      }],
    };
  };
  const installRelease = async ({ release }) => ({
    ...release,
    executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
  });

  try {
    const latest = await runWith(workspace, {
      fetch: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify([
          record(`release/v${duplicate}`),
          record(`v${duplicate}`),
          record(`v${newer}`),
        ]),
      }),
      installRelease,
    }, { INPUT_VERSION: 'latest' });
    let selected;
    const wildcard = await runWith(workspace, {
      fetch: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify([
          record(`release/v${duplicate}`, OTHER_DIGEST),
          record(`v${duplicate}`, DIGEST),
        ]),
      }),
      installRelease: async ({ release }) => {
        selected = release;
        return installRelease({ release });
      },
    }, { INPUT_VERSION: '0.4.x' });

    assert.equal(latest.report.version, newer);
    assert.equal(wildcard.report.version, duplicate);
    assert.match(selected.url, /releases\/download\/v0\.4\.3\//);
  } finally {
    await cleanup(workspace.root);
  }
});

test('nightly metadata classifies exact tags without a prerelease suffix', async () => {
  const workspace = await makeWorkspace();
  const nightlyVersion = '0.5.0';
  const installRelease = async ({ release }) => ({
    executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
  });

  try {
    for (const metadata of [{ prerelease: true }, { channel: 'canary' }]) {
      const releases = [VERSION, nightlyVersion].map((version) => ({
        ...(version === nightlyVersion ? metadata : {}),
        tag_name: `v${version}`,
        assets: [{
          name: archiveName(version),
          digest: `sha256:${DIGEST}`,
          browser_download_url: releaseManifest(DIGEST, version).assets[TARGET.id].url,
        }],
      }));
      const dependencies = {
        fetch: async () => ({ status: 200, body: JSON.stringify(releases) }),
        installRelease,
      };

      const latest = await runWith(workspace, dependencies, { INPUT_VERSION: 'latest' });
      const nightly = await runWith(workspace, dependencies, { INPUT_VERSION: 'nightly' });
      const { archive, url } = releaseManifest(DIGEST, nightlyVersion).assets[TARGET.id];
      const injected = await runWith(workspace, {
        fetchRelease: async () => ({
          ...metadata, version: nightlyVersion, target: TARGET.id, archive, url, digest: DIGEST,
        }),
        installRelease,
      }, { INPUT_VERSION: 'nightly' });

      assert.equal(latest.report.version, VERSION);
      assert.equal(nightly.report.version, nightlyVersion);
      assert.deepEqual(injected.report, nightly.report);
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('release and token request failures propagate before success outputs', async () => {
  const workspace = await makeWorkspace();
  const writes = [];
  const transportFailure = new Error('network unavailable');

  try {
    await assert.rejects(runKovaAction({
      env: baseEnv(workspace),
      dependencies: {
        resolveTarget: () => TARGET,
        fetchRelease: async () => releaseManifest(DIGEST, '0.4.2'),
        appendFile: async (file, content) => writes.push([file, content]),
      },
    }), (error) => error.code === KOVA_ERROR_CODES.INVALID_VERSION);

    await assert.rejects(runKovaAction({
      env: baseEnv(workspace, { INPUT_TOKEN: 'secret-token' }),
      dependencies: {
        resolveTarget: () => TARGET,
        fetch: async () => { throw transportFailure; },
        appendFile: async (file, content) => writes.push([file, content]),
      },
    }), (error) => error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT &&
      error.cause === transportFailure &&
      !error.message.includes('secret-token'));

    assert.deepEqual(writes, []);
  } finally {
    await cleanup(workspace.root);
  }
});

test('downloads are content-addressed, verified, and reusable on a cache hit', async () => {
  const workspace = await makeWorkspace();
  let releasedArchive;

  try {
    releasedArchive = await writeArchive(workspace.root);
    const archiveBytes = await readFile(releasedArchive.archive);

    const { fetch } = makeFetch({
      [resolvedRelease(releasedArchive.digest).url]: { status: 200, body: archiveBytes },
    });

    const first = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(releasedArchive.digest),
      fetch,
      downloadArchive: async ({ archivePath }) => {
        await writeFile(archivePath, archiveBytes);
        return archivePath;
      },
    });

    assert.equal(first.report.cacheHit, false);
    const executable = path.join(workspace.cacheDir, 'installs', buildKovaCacheKey({ target: TARGET.id, version: VERSION, digest: releasedArchive.digest }), 'kova');
    assert.equal(first.report.executablePath, executable);
    assert.equal(first.outputs.find(([name]) => name === 'cache-hit')[1], 'false');
    assert.ok(await stat(executable).then((info) => info.isFile()));

    const second = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(releasedArchive.digest),
      fetch: async () => { throw new Error('network should not be used for a cache hit'); },
    });

    assert.equal(second.report.cacheHit, true);
    assert.equal(second.report.executablePath, executable);
  } finally {
    await cleanup(workspace.root);
  }
});

test('accepts long GNU LongLink and PAX paths with truncated unsafe-looking headers', async () => {
  const workspace = await makeWorkspace();
  const destination = path.join(workspace.root, 'install');
  const unsafePath = `${'safe/'.padEnd(100, 's')}../escape`;

  try {
    const archive = await writeLongPathArchive(workspace.root);
    await extractKovaArchive(TARGET, archive.archive, destination);

    const dotPath = archive.dotPath.slice('sdk/'.length);
    const spacePath = archive.spacePath.slice('sdk/'.length);
    assert.deepEqual(await readdir(path.join(destination, 'long')), [
      path.basename(dotPath),
      path.basename(spacePath),
    ]);
    assert.equal(await readFile(path.join(destination, dotPath), 'utf8'), 'gnu longlink');
    assert.equal(await readFile(path.join(destination, spacePath), 'utf8'), 'pax long path');

    for (const [name, unsafePathValue] of [['dot-dot', `sdk/${unsafePath}`], ['absolute', '/absolute/escape']]) {
      const unsafeDirectory = path.join(workspace.root, `unsafe-${name}`);
      await mkdir(unsafeDirectory);
      const unsafeArchive = await writeLongPathArchive(unsafeDirectory, unsafePathValue);
      await assert.rejects(
        extractKovaArchive(TARGET, unsafeArchive.archive, path.join(workspace.root, `unsafe-install-${name}`)),
        (error) => error instanceof KovaError && error.message === 'Invalid Kova archive: unsafe entry path.',
      );
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('a digest mismatch fails without publishing and leaves a later install possible', async () => {
  const workspace = await makeWorkspace();
  let archivePath;

  try {
    const archive = await writeArchive(workspace.root);
    await assert.rejects(runKovaAction({
      env: baseEnv(workspace),
      dependencies: {
        resolveTarget: () => TARGET,
        resolveCacheDir: () => workspace.cacheDir,
        fetchRelease: async () => releaseManifest(OTHER_DIGEST),
        downloadArchive: async ({ archivePath: destination }) => {
          archivePath = destination;
          await writeFile(destination, await readFile(archive.archive));
          return destination;
        },
      },
    }), (error) => error.code === KOVA_ERROR_CODES.INVALID_DIGEST);

    assert.ok(!(await stat(path.join(workspace.cacheDir, 'installs')).catch(() => undefined)));
    assert.ok(!(await stat(archivePath).catch(() => undefined)));

    const retry = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
      downloadArchive: async ({ archivePath: destination }) => {
        await writeFile(destination, await readFile(archive.archive));
        return destination;
      },
    });

    assert.equal(retry.report.cacheHit, false);
    assert.ok(await stat(retry.report.executablePath).then((info) => info.isFile()));
  } finally {
    await cleanup(workspace.root);
  }
});

test('an interrupted install cleans staging and a retry succeeds', async () => {
  const workspace = await makeWorkspace();
  let calls = 0;

  try {
    const archive = await writeArchive(workspace.root);
    await assert.rejects(runKovaAction({
      env: baseEnv(workspace),
      dependencies: {
        resolveTarget: () => TARGET,
        resolveCacheDir: () => workspace.cacheDir,
        fetchRelease: async () => releaseManifest(archive.digest),
        downloadArchive: async ({ archivePath: destination }) => {
          await writeFile(destination, await readFile(archive.archive));
          return destination;
        },
        atomicInstall: async (input) => {
          calls += 1;
          await atomicInstallKovaToolchain(input);
          throw new KovaError(KOVA_ERROR_CODES.INVALID_ACTION_INPUT, 'interrupted install');
        },
      },
    }), (error) => error.message === 'interrupted install');

    const retry = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
      downloadArchive: async ({ archivePath: destination }) => {
        await writeFile(destination, await readFile(archive.archive));
        return destination;
      },
    });

    assert.equal(calls, 1);
    assert.equal(retry.report.cacheHit, true);
    assert.ok(await stat(retry.report.executablePath).then((info) => info.isFile()));
    const installEntries = await readdir(path.join(workspace.cacheDir, 'installs'));
    assert.ok(!installEntries.some((entry) => entry.startsWith('.kova-stage-')));
  } finally {
    await cleanup(workspace.root);
  }
});

test('cache false keeps a successful temporary install and removes a failed one', async () => {
  const workspace = await makeWorkspace();
  const retained = path.join(workspace.root, 'temporary-success');
  const failed = path.join(workspace.root, 'temporary-failure');
  const removals = [];
  let archive;

  try {
    archive = await writeArchive(workspace.root);
    const cleanup = async (directory) => {
      removals.push(directory);
      await rm(directory, { recursive: true, force: true });
    };
    const successful = await runWith(workspace, {
      createTemporaryDirectory: async () => retained,
      removeDirectory: cleanup,
      fetchRelease: async () => releaseManifest(archive.digest),
      downloadArchive: async ({ archivePath }) => {
        await writeFile(archivePath, await readFile(archive.archive));
        return archivePath;
      },
    }, { INPUT_CACHE: 'false' });

    assert.equal(successful.report.cacheHit, false);
    assert.equal(successful.report.executablePath, path.join(retained, 'installs', buildKovaCacheKey({
      target: TARGET.id,
      version: VERSION,
      digest: archive.digest,
    }), 'kova'));
    assert.ok(await stat(successful.report.executablePath).then((info) => info.isFile()));
    assert.deepEqual(removals, []);

    await assert.rejects(runWith(workspace, {
      createTemporaryDirectory: async () => failed,
      removeDirectory: cleanup,
      fetchRelease: async () => releaseManifest(archive.digest),
      downloadArchive: async () => {
        throw new Error('download interrupted');
      },
    }, { INPUT_CACHE: 'false' }), (error) => error.message === 'download interrupted');

    assert.deepEqual(removals, [failed]);
    assert.ok(!(await stat(failed).catch(() => undefined)));
  } finally {
    await cleanup(workspace.root);
  }
});

test('default transport resolves metadata and archives through the global fetch', async () => {
  const workspace = await makeWorkspace();
  const suppliedFetch = globalThis.fetch;
  const archive = await writeArchive(workspace.root);
  const release = resolvedRelease(archive.digest);
  const apiEndpoint = `https://api.github.com/repos/kova-pl/kova/releases/tags/v${VERSION}`;
  const manifestUrl = `https://github.com/kova-pl/kova/releases/download/v${VERSION}/manifest.json`;
  const sumsUrl = `https://github.com/kova-pl/kova/releases/download/v${VERSION}/SHA256SUMS.txt`;
  const calls = [];
  const routes = new Map([
    [apiEndpoint, streamResponse([JSON.stringify({
      tag_name: `v${VERSION}`,
      assets: [
        { name: 'manifest.json', browser_download_url: manifestUrl },
        { name: 'SHA256SUMS.txt', browser_download_url: sumsUrl },
      ],
    })])],
    [manifestUrl, streamResponse([JSON.stringify(releaseManifest(archive.digest))])],
    [sumsUrl, streamResponse([`${archive.digest}  ${archiveName()}\n`])],
    [release.url, streamResponse([await readFile(archive.archive)])],
  ]);

  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return routes.get(url) ?? streamResponse(['not found'], { status: 404 });
    };

    const { report } = await runWith(workspace, {});

    assert.equal(report.version, VERSION);
    assert.ok(await stat(report.executablePath).then((info) => info.isFile()));
    assert.deepEqual(calls.map(({ url }) => url), [apiEndpoint, manifestUrl, sumsUrl, release.url]);
  } finally {
    globalThis.fetch = suppliedFetch;
    await cleanup(workspace.root);
  }
});

test('a wildcard falls back to a prerelease when no stable release matches', async () => {
  const workspace = await makeWorkspace();
  const version = '0.4.0-beta.1';
  const url = `https://github.com/kova-pl/kova/releases/download/v${version}/${archiveName(version)}`;
  const calls = [];

  try {
    const installRelease = async ({ release }) => ({
      executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
    });
    const env = { INPUT_VERSION: '0.4.x' };
    const { report } = await runWith(workspace, {
      fetch: async (requestUrl) => {
        calls.push(requestUrl);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify([{
            tag_name: `v${version}`,
            assets: [{ name: archiveName(version), digest: `sha256:${DIGEST}`, browser_download_url: url }],
          }]),
        };
      },
      installRelease,
    }, env);
    const injected = await runWith(workspace, {
      fetchRelease: async () => [releaseManifest(DIGEST, version)],
      installRelease,
    }, env);

    assert.equal(report.version, version);
    assert.deepEqual(injected.report, report);
    assert.deepEqual(calls, ['https://api.github.com/repos/kova-pl/kova/releases?per_page=100']);
  } finally {
    await cleanup(workspace.root);
  }
});

test('a manifest version must match the selected GitHub release tag', async () => {
  const workspace = await makeWorkspace();
  const selected = '0.4.3';
  const mismatch = '0.4.4';
  const manifestUrl = `https://github.com/kova-pl/kova/releases/download/v${selected}/manifest.json`;
  let installed = false;

  try {
    await assert.rejects(runWith(workspace, {
      fetch: async (url) => {
        if (url.includes('/releases?per_page=100')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([{
              tag_name: `v${selected}`,
              assets: [{ name: 'manifest.json', browser_download_url: manifestUrl }],
            }]),
          };
        }

        assert.equal(url, manifestUrl);
        return { status: 200, headers: {}, body: JSON.stringify(releaseManifest(DIGEST, mismatch)) };
      },
      installRelease: async ({ release }) => {
        installed = true;
        return { ...release, executablePath: path.join(workspace.cacheDir, 'unexpected', 'kova') };
      },
    }, { INPUT_VERSION: 'latest' }), (error) => error.code === KOVA_ERROR_CODES.INVALID_VERSION);

    assert.equal(installed, false);
  } finally {
    await cleanup(workspace.root);
  }
});

test('manifest release/v identities resolve after direct, first-tag and fallback lookups', async () => {
  const workspace = await makeWorkspace();
  const identities = ['version', 'tag_name', 'tag'];
  const lookups = [
    { input: VERSION, selected: `v${VERSION}`, expected: [`v${VERSION}`] },
    { input: VERSION, selected: `release/v${VERSION}`, expected: [`v${VERSION}`, `release/v${VERSION}`] },
    { input: `release/v${VERSION}`, selected: `release/v${VERSION}`, expected: [`release/v${VERSION}`] },
  ];

  try {
    for (const identity of identities) {
      for (const lookup of lookups) {
        const calls = [];
        const selectedUrl = releaseTagApiUrl(lookup.selected);
        const firstUrl = releaseTagApiUrl(`v${VERSION}`);
        const manifestUrl = `https://github.com/kova-pl/kova/releases/download/${lookup.selected}/manifest.json`;
        const manifest = { ...releaseManifest() };

        for (const name of identities) delete manifest[name];
        manifest[identity] = lookup.selected;

        const { report } = await runWith(workspace, {
          fetch: async (url) => {
            calls.push(url);

            if (url === selectedUrl) {
              return {
                status: 200,
                headers: {},
                body: JSON.stringify({
                  tag_name: lookup.selected,
                  assets: [{ name: 'manifest.json', browser_download_url: manifestUrl }],
                }),
              };
            }

            if (url === firstUrl && lookup.expected.length > 1) {
              return { status: 404, headers: {}, url, body: 'not found' };
            }

            assert.equal(url, manifestUrl);
            return { status: 200, headers: {}, body: JSON.stringify(manifest) };
          },
          installRelease: async ({ release }) => ({
            ...release,
            executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
          }),
        }, { INPUT_VERSION: lookup.input });

        assert.deepEqual(calls, [
          ...lookup.expected.map(releaseTagApiUrl),
          manifestUrl,
        ]);
        assert.equal(report.version, VERSION);
      }
    }
  } finally {
    await cleanup(workspace.root);
  }
});

test('a damaged cached executable is bypassed and a recovery install is reusable', async () => {
  const workspace = await makeWorkspace();
  const archive = await writeArchive(workspace.root);
  const archiveBytes = await readFile(archive.archive);

  try {
    const first = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
      downloadArchive: async ({ archivePath }) => {
        await writeFile(archivePath, archiveBytes);
        return archivePath;
      },
    });
    const primaryDir = path.dirname(first.report.executablePath);
    const original = await readFile(first.report.executablePath, 'utf8');
    const damaged = original.replace('kova', 'evil');

    assert.equal(Buffer.byteLength(damaged), Buffer.byteLength(original));
    await writeFile(first.report.executablePath, damaged);

    const recovered = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
    });
    const recoveryDir = path.dirname(recovered.report.executablePath);
    const cacheKey = buildKovaCacheKey({ target: TARGET.id, version: VERSION, digest: archive.digest });

    assert.equal(recovered.report.cacheHit, false);
    assert.notEqual(recoveryDir, primaryDir);
    assert.ok(path.basename(recoveryDir).startsWith(`${cacheKey}.recovery-`));
    assert.ok(await stat(recoveryDir).then((info) => info.isDirectory()));
    assert.equal(await readFile(first.report.executablePath, 'utf8'), damaged);
    assert.equal(await readFile(recovered.report.executablePath, 'utf8'), original);

    const reused = await runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
    });

    assert.equal(reused.report.cacheHit, true);
    assert.equal(reused.report.executablePath, recovered.report.executablePath);
    assert.ok(await stat(reused.report.executablePath).then((info) => info.isFile()));
  } finally {
    await cleanup(workspace.root);
  }
});

test('an unrelated installer failure preserves the cached executable and propagates', async () => {
  const workspace = await makeWorkspace();
  const archive = await writeArchive(workspace.root);
  const fetchRelease = async () => releaseManifest(archive.digest);
  const failure = new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, 'installation staging is unavailable');
  const attempted = [];
  const writes = [];

  try {
    const { report } = await runWith(workspace, {
      fetchRelease,
      downloadArchive: async () => archive.archive,
    });
    const original = await readFile(report.executablePath);
    const installDir = path.dirname(report.executablePath);

    await assert.rejects(runWith(workspace, {
      fetchRelease,
      atomicInstall: async (input) => {
        attempted.push(input.installDir);
        throw failure;
      },
      appendFile: (...args) => writes.push(args),
      setOutput: (...args) => writes.push(args),
    }), (error) => error === failure);

    assert.deepEqual(attempted, [installDir]);
    assert.deepEqual(writes, []);
    assert.deepEqual(await readFile(report.executablePath), original);
    assert.deepEqual(await readdir(path.dirname(installDir)), [path.basename(installDir)]);

    const retry = await runWith(workspace, { fetchRelease });
    assert.deepEqual(retry.report, { ...report, cacheHit: true });
  } finally {
    await cleanup(workspace.root);
  }
});

test('concurrent publishers share a verified archive without unlinking it', async () => {
  const workspace = await makeWorkspace();
  const archive = await writeArchive(workspace.root);
  const archiveBytes = await readFile(archive.archive);
  let downloads = 0;
  let releaseDownloads;
  const downloadsReady = new Promise((resolve) => { releaseDownloads = resolve; });
  const downloadArchive = async ({ archivePath }) => {
    await writeFile(archivePath, archiveBytes);
    downloads += 1;
    if (downloads === 2) releaseDownloads();
    await downloadsReady;
    return archivePath;
  };

  try {
    const [left, right] = await Promise.all([
      runWith(workspace, { fetchRelease: async () => releaseManifest(archive.digest), downloadArchive }),
      runWith(workspace, { fetchRelease: async () => releaseManifest(archive.digest), downloadArchive }),
    ]);
    const archiveDirectory = path.join(workspace.cacheDir, 'archives');
    const entries = await readdir(archiveDirectory);
    const published = entries.find((entry) => !entry.endsWith('.download'));

    assert.equal(left.report.executablePath, right.report.executablePath);
    assert.ok(published);
    assert.equal(await sha256File(path.join(archiveDirectory, published)), archive.digest);
    assert.ok(!entries.some((entry) => entry.endsWith('.download')));
  } finally {
    await cleanup(workspace.root);
  }
});

test('floating selectors follow pagination and choose the highest matching release', async () => {
  const workspace = await makeWorkspace();
  const firstUrl = 'https://api.github.com/repos/kova-pl/kova/releases?per_page=100';
  const secondUrl = 'https://api.github.com/repositories/101/releases?per_page=100&page=2';
  const calls = [];
  const releaseRecord = (version) => ({
    tag_name: `v${version}`,
    assets: [{
      name: archiveName(version),
      digest: `sha256:${DIGEST}`,
      browser_download_url: `https://github.com/kova-pl/kova/releases/download/v${version}/${archiveName(version)}`,
    }],
  });

  try {
    const { report } = await runWith(workspace, {
      fetch: async (url) => {
        calls.push(url);

        if (url === firstUrl) {
          return {
            status: 200,
            headers: { link: `<${secondUrl}>; rel="next"` },
            body: JSON.stringify([releaseRecord('0.4.4')]),
          };
        }

        assert.equal(url, secondUrl);
        return { status: 200, headers: {}, body: JSON.stringify([releaseRecord('0.4.5')]) };
      },
      installRelease: async ({ release }) => ({
        ...release,
        executablePath: path.join(workspace.cacheDir, release.version, 'kova'),
      }),
    }, { INPUT_VERSION: '0.4.x' });

    assert.equal(report.version, '0.4.5');
    assert.deepEqual(calls, [firstUrl, secondUrl]);
  } finally {
    await cleanup(workspace.root);
  }
});

test('oversized streamed metadata is cancelled as soon as the byte cap is crossed', async () => {
  const workspace = await makeWorkspace();
  let cancelled = false;
  const response = streamResponse([
    Buffer.alloc(700_000, 0x61),
    Buffer.alloc(700_000, 0x61),
  ], { onCancel: () => { cancelled = true; }, close: false });

  try {
    await assert.rejects(runWith(workspace, {
      fetch: async () => response,
    }), (error) => error.code === KOVA_ERROR_CODES.INVALID_ACTION_INPUT);

    assert.equal(cancelled, true);
  } finally {
    await cleanup(workspace.root);
  }
});

test('an interrupted streamed archive removes staging bytes and leaves no published archive', async () => {
  const workspace = await makeWorkspace();
  const archive = await writeArchive(workspace.root);
  const partial = (await readFile(archive.archive)).subarray(0, 32);
  const response = {
    status: 200,
    headers: {},
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(partial);
        controller.error(new Error('archive stream interrupted'));
      },
    }),
  };

  try {
    await assert.rejects(runWith(workspace, {
      fetchRelease: async () => releaseManifest(archive.digest),
      fetch: async () => response,
    }), /archive stream interrupted/);

    const archiveDirectory = path.join(workspace.cacheDir, 'archives');
    const entries = await readdir(archiveDirectory);
    assert.deepEqual(entries, []);
  } finally {
    await cleanup(workspace.root);
  }
});

test('legacy action naming is absent from the owned implementation', async () => {
  const legacyPattern = new RegExp(`${'ko'}${'var'}`);

  for (const file of ['action.yml', 'package.json', 'src/index.mjs', 'test/setup-kova.test.mjs']) {
    const content = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.ok(!legacyPattern.test(content), `${file} contains legacy naming`);
  }
});
