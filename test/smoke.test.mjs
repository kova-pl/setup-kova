import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveKovaTarget } from '../src/platform.mjs';
import { isKovaReleaseArchive, parseKovaSha256Sums, parseKovaVersion, verifyKovaDigest } from '../src/manifest.mjs';
import { buildKovaCacheKey, resolveKovaCacheDir } from '../src/cache.mjs';

test('runner platforms select published archive names and executable formats', () => {
  for (const [platform, arch, target, triple, format, executable] of [
    ['linux', 'x64', 'linux-x86_64', 'x86_64-unknown-linux-musl', 'tar.gz', 'kova'],
    ['linux', 'arm64', 'linux-aarch64', 'aarch64-unknown-linux-musl', 'tar.gz', 'kova'],
    ['darwin', 'arm64', 'macos-arm64', 'aarch64-apple-darwin', 'tar.gz', 'kova'],
    ['win32', 'x64', 'windows-x86_64', 'x86_64-pc-windows-msvc', 'zip', 'kova.exe'],
  ]) {
    const resolved = resolveKovaTarget(platform, arch);
    assert.deepEqual([resolved.id, resolved.triple, resolved.archiveFormat, resolved.executable],
      [target, triple, format, executable]);
    assert.equal(isKovaReleaseArchive(`kova-v0.4.5-${target}.${format}`, '0.4.5', target), true);
    assert.equal(isKovaReleaseArchive(`kova-v0.4.5-${target}-debug.${format}`, '0.4.5', target), false);
  }
  assert.throws(() => resolveKovaTarget('darwin', 'x64'), { code: 'KOVA_UNSUPPORTED_PLATFORM' });
  assert.throws(() => resolveKovaTarget('linux', ''), { code: 'KOVA_INVALID_PLATFORM' });
});

test('version selectors and checksums bind the exact downloaded release', () => {
  assert.equal(parseKovaVersion('0.4.5').kind, 'exact');
  assert.equal(parseKovaVersion('0.4.x').kind, 'wildcard');
  assert.equal(parseKovaVersion('latest').kind, 'latest');
  assert.throws(() => parseKovaVersion('0.04.5'), { code: 'KOVA_INVALID_VERSION' });
  const archive = 'kova-v0.4.5-linux-x86_64.tar.gz';
  const digest = 'ab'.repeat(32);
  const checksums = parseKovaSha256Sums(`${digest.toUpperCase()}  ${archive}\n`);
  assert.equal(verifyKovaDigest(checksums.get(archive), `sha256:${digest}`), digest);
  assert.throws(() => verifyKovaDigest(digest, 'cd'.repeat(32)), { code: 'KOVA_INVALID_DIGEST' });
  assert.throws(() => parseKovaSha256Sums(`${digest}  ${archive}\n${digest}  ${archive}\n`),
    { code: 'KOVA_INVALID_DIGEST' });
  assert.notEqual(buildKovaCacheKey({ target: 'linux-x86_64', version: '0.4.5', digest }),
    buildKovaCacheKey({ target: 'linux-aarch64', version: '0.4.5', digest }));
});

test('cache paths prefer configured absolute paths and reject relative paths', () => {
  const configured = path.resolve('configured');
  const runner = path.resolve('runner');
  const home = path.resolve('home');
  assert.equal(resolveKovaCacheDir({ KOVA_CACHE_DIR: configured, RUNNER_TOOL_CACHE: runner }, home),
    path.join(configured, '.kova-cache'));
  assert.equal(resolveKovaCacheDir({ KOVA_CACHE_DIR: 'relative', RUNNER_TOOL_CACHE: runner }, home),
    path.join(runner, '.kova-cache'));
  assert.equal(resolveKovaCacheDir({}, home), path.join(home, '.cache', '.kova-cache'));
  assert.equal(resolveKovaCacheDir({}, 'relative'), undefined);
});
