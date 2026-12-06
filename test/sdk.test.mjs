import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { applyKovaActionResult, atomicInstallKovaToolchain, runKovaAction } from '../src/index.mjs';
import { KOVA_ERROR_CODES, KOVA_PLATFORMS } from '../src/platform.mjs';

const VERSION = '0.4.4';

function sdkEntries(target) {
  const prefix = `kova-v${VERSION}-${target.id}`;
  const suffix = path.extname(target.executable);
  const files = {
    [target.executable]: 'compiler',
    'libkeel_rt.a': 'runtime',
    [`${prefix}/bin/${target.executable}`]: 'compiler',
    [`${prefix}/bin/keelc${suffix}`]: 'compatibility compiler',
    [`${prefix}/bin/keel-obsd${suffix}`]: 'observer',
    [`${prefix}/lib/libkeel_rt.a`]: 'runtime',
    [`${prefix}/lib/libkeel_crypto_rt.a`]: 'crypto',
    [`${prefix}/std/sync/sync.keel`]: 'standard library',
    [`${prefix}/include/keel.h`]: 'header',
    [`${prefix}/LICENSE`]: 'license',
  };
  return [
    ...Object.entries(files).map(([name, content]) => ({ name, content })),
    { name: `${prefix}/std/empty/`, type: '5' },
  ];
}

function makeTar(entries) {
  const buffers = [];
  for (const { name, content = '', type = '0', link } of entries) {
    const bytes = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124);
    header.fill(32, 148, 156);
    header.write(type, 156);
    if (link !== undefined) header.write(link, 157);
    header.write('ustar\0', 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    buffers.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...buffers, Buffer.alloc(1024)]));
}

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

function makeZip(entries, { dos = false } = {}) {
  const members = [];
  const directory = [];
  let offset = 0;
  for (const { name, content = '', type = '0' } of entries) {
    const nameBytes = Buffer.from(name);
    const bytes = Buffer.from(content);
    const isDirectory = type === '5';
    const payload = isDirectory ? bytes : deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    const central = Buffer.alloc(46);
    const descriptor = isDirectory ? Buffer.alloc(0) : Buffer.alloc(16);
    const flags = isDirectory ? 0 : 8;
    const method = isDirectory ? 0 : 8;
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(nameBytes.length, 26);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(dos ? 20 : 0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(bytes), 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    const mode = { '0': 0x81a4, '2': 0xa1ff, '5': 0x41ed }[type];
    central.writeUInt16LE(isDirectory ? 0x10 : 0, 38);
    central.writeUInt16LE(dos ? 0 : mode, 40);
    central.writeUInt32LE(offset, 42);
    if (descriptor.length) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      central.copy(descriptor, 4, 16, 28);
    }
    members.push(local, nameBytes, payload, descriptor);
    directory.push(central, nameBytes);
    offset += local.length + nameBytes.length + payload.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((sum, part) => sum + part.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...members, ...directory, end]);
}

async function fixture(t, target, entries, options) {
  const root = await mkdtemp(path.join(tmpdir(), 'kova-sdk-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = `kova-v${VERSION}-${target.id}.${target.archiveFormat}`;
  const archivePath = path.join(root, archive);
  const bytes = target.archiveFormat === 'zip' ? makeZip(entries, options) : makeTar(entries);
  await writeFile(archivePath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  return {
    root,
    archive,
    input: { archivePath, installDir: path.join(root, 'install'), digest, target: target.id, version: VERSION },
  };
}

const linux = KOVA_PLATFORMS['linux-x86_64'];
const windows = KOVA_PLATFORMS['windows-x86_64'];

for (const target of [linux, windows]) {
  test(`installs the complete relocated ${target.archiveFormat} SDK`, async (t) => {
    const { input } = await fixture(t, target, sdkEntries(target));
    const result = await atomicInstallKovaToolchain(input);
    const suffix = path.extname(target.executable);
    assert.deepEqual(result, {
      installDir: input.installDir,
      executablePath: path.join(input.installDir, 'bin', target.executable),
      keelcPath: path.join(input.installDir, 'bin', `keelc${suffix}`),
    });
    for (const [name, content] of [
      [target.executable, 'compiler'],
      [`bin/${target.executable}`, 'compiler'],
      [`bin/keelc${suffix}`, 'compatibility compiler'],
      [`bin/keel-obsd${suffix}`, 'observer'],
      ['libkeel_rt.a', 'runtime'],
      ['lib/libkeel_rt.a', 'runtime'],
      ['lib/libkeel_crypto_rt.a', 'crypto'],
      ['std/sync/sync.keel', 'standard library'],
      ['include/keel.h', 'header'],
      ['LICENSE', 'license'],
    ]) {
      const file = path.join(input.installDir, name);
      assert.equal(await readFile(file, 'utf8'), content);
      if (process.platform !== 'win32' && (name === target.executable || name.startsWith('bin/'))) {
        assert.equal((await stat(file)).mode & 0o777, 0o755);
      }
    }
    assert.deepEqual(await readdir(path.join(input.installDir, 'std', 'empty')), []);
    assert.deepEqual(await atomicInstallKovaToolchain(input), result);
    await writeFile(path.join(input.installDir, 'lib', 'libkeel_rt.a'), 'damaged');
    await assert.rejects(atomicInstallKovaToolchain(input), /Could not publish the verified Kova installation/);
    assert.equal(await readFile(path.join(input.installDir, 'lib', 'libkeel_rt.a'), 'utf8'), 'damaged');
  });

  const prefix = `kova-v${VERSION}-${target.id}`;
  const invalidEntries = [
    ['traversal', { name: `${prefix}/std/../../../escaped`, content: 'unsafe' }],
    ['absolute path', { name: '/absolute-kova-test', content: 'unsafe' }],
    ['drive path', { name: 'C:/absolute-kova-test', content: 'unsafe' }],
    ['control byte', { name: `${prefix}/std/bad\nname`, content: 'unsafe' }],
    ['NUL byte', { name: `${prefix}/std/bad\0name`, content: 'unsafe' }],
    ['symlink', { name: `${prefix}/std/link`, type: '2', link: '../../escaped' }],
    ['duplicate', { name: `${prefix}/LICENSE`, content: 'duplicate' }],
    ['case collision', { name: `${prefix}/license`, content: 'duplicate' }],
    ['file used as a directory', { name: `${prefix}/LICENSE/bad`, content: 'collision' }],
    ['flattened collision', { name: 'LICENSE', content: 'collision' }],
    ['reserved record', { name: `${prefix}/.kova-install`, content: 'collision' }],
  ];
  if (target === linux) {
    invalidEntries.push(
      ['hardlink', { name: `${prefix}/std/linked`, type: '1', link: target.executable }],
      ['device', { name: `${prefix}/std/device`, type: '3' }],
    );
  } else {
    invalidEntries.push(['backslash traversal', { name: `${prefix}\\std\\..\\..\\escaped`, content: 'unsafe' }]);
  }
  for (const [label, entry] of invalidEntries) {
    test(`rejects ${label} in a ${target.archiveFormat} SDK`, async (t) => {
      const { archive, input, root } = await fixture(t, target, [...sdkEntries(target), entry]);
      await assert.rejects(atomicInstallKovaToolchain(input), { code: KOVA_ERROR_CODES.INVALID_ARGUMENT });
      assert.deepEqual(await readdir(root), [archive]);
    });
  }
}

test('installs a PowerShell-style SDK ZIP without explicit parent directories', async (t) => {
  const entries = sdkEntries(windows).filter(({ type }) => type !== '5')
    .map((entry) => ({ ...entry, name: entry.name.replaceAll('/', '\\') }));
  const { input } = await fixture(t, windows, entries, { dos: true });
  const result = await atomicInstallKovaToolchain(input);
  assert.equal(await readFile(result.keelcPath, 'utf8'), 'compatibility compiler');
  assert.equal(await readFile(path.join(result.installDir, 'lib', 'libkeel_rt.a'), 'utf8'), 'runtime');
});

test('keeps the legacy root path for a single-executable ZIP', async (t) => {
  const { input } = await fixture(t, windows, [{ name: windows.executable, content: 'compiler' }]);
  const result = await atomicInstallKovaToolchain(input);
  assert.deepEqual(result, { installDir: input.installDir, executablePath: path.join(input.installDir, windows.executable) });
  assert.equal(await readFile(result.executablePath, 'utf8'), 'compiler');
});

function runFixture({ input, root, archive }, target, overrides = {}) {
  return runKovaAction({
    env: {
      INPUT_VERSION: VERSION, KOVA_CACHE_DIR: root,
      GITHUB_PATH: path.join(root, 'github-path'), GITHUB_OUTPUT: path.join(root, 'github-output'),
    },
    dependencies: {
      resolveTarget: () => target,
      fetchRelease: () => ({
        version: VERSION,
        checksums: [`${input.digest}  ${archive}`],
        assets: [{ target: target.id, archive, sha256: input.digest, url: `https://example.org/${archive}` }],
      }),
      downloadArchive: () => input.archivePath,
      ...overrides,
    },
  });
}

test('the action bypasses a binary-only SDK cache entry and reuses the complete recovery', async (t) => {
  const release = await fixture(t, linux, sdkEntries(linux));
  let downloads = 0;
  const run = () => runFixture(release, linux, {
    downloadArchive: () => { downloads += 1; return release.input.archivePath; },
    appendFile: () => {},
  });

  const first = await run();
  const installDir = path.dirname(path.dirname(first.executablePath));
  assert.equal(first.cacheHit, false);
  assert.deepEqual(await run(), { ...first, cacheHit: true });
  for (const name of ['bin', 'lib', 'std', 'include', 'LICENSE', 'libkeel_rt.a']) {
    await rm(path.join(installDir, name), { recursive: true });
  }
  assert.equal(await readFile(path.join(installDir, linux.executable), 'utf8'), 'compiler');

  const recovered = await run();
  assert.equal(recovered.cacheHit, false);
  assert.notEqual(recovered.executablePath, first.executablePath);
  assert.equal(await readFile(path.join(path.dirname(recovered.executablePath), '../lib/libkeel_rt.a'), 'utf8'), 'runtime');
  assert.deepEqual(await run(), { ...recovered, cacheHit: true });
  assert.equal(downloads, 1);
});

for (const sdk of [true, false]) {
  test(`the action publishes ${sdk ? 'SDK' : 'legacy'} paths and outputs`, async (t) => {
    const target = sdk ? windows : linux;
    const entries = sdk ? sdkEntries(target) : [{ name: target.executable, content: 'compiler' }];
    const release = await fixture(t, target, entries);
    const outputs = [];
    const cache = path.join(release.root, 'cache %');
    const result = await runFixture(release, target, {
      resolveCacheDir: () => cache,
      setOutput: (name, value) => outputs.push([name, value]),
    });
    const executableDir = sdk ? path.join(result.installDir, 'bin') : result.installDir;
    const executable = path.join(executableDir, target.executable);
    const keelc = sdk ? path.join(executableDir, 'keelc.exe') : '';
    assert.equal(result.executablePath, executable);
    assert.equal(result.keelcPath, keelc || undefined);
    assert.equal(await readFile(path.join(release.root, 'github-path'), 'utf8'), `${executableDir}\n`);
    const expected = [
      ['version', VERSION],
      ['target', target.id],
      ['digest', release.input.digest],
      ['kova-path', executable],
      ['cache-hit', 'false'],
      ['keelc-path', keelc],
      ['sdk-dir', result.installDir],
    ];
    assert.deepEqual(outputs, expected);
    assert.equal(await readFile(path.join(release.root, 'github-output'), 'utf8'),
      expected.map(([name, value]) => `${name}=${value}\n`).join(''));
    if (sdk) {
      assert.equal(await readFile(keelc, 'utf8'), 'compatibility compiler');
      assert.equal(await readFile(path.join(executableDir, '../include/keel.h'), 'utf8'), 'header');
    }
  });
}

test('rejects unsafe SDK output paths before writing runner files', async () => {
  const writes = [];
  const result = {
    version: VERSION,
    target: linux.id,
    digest: 'a'.repeat(64),
    executablePath: path.join(tmpdir(), 'kova'),
  };
  const env = { GITHUB_PATH: 'github-path', GITHUB_OUTPUT: 'github-output' };
  for (const field of ['installDir', 'keelcPath']) {
    for (const value of ['relative', path.join(tmpdir(), 'invalid\npath')]) {
      await assert.rejects(applyKovaActionResult({ ...result, [field]: value }, env, (...args) => writes.push(args)),
        { code: KOVA_ERROR_CODES.INVALID_ARGUMENT });
    }
  }
  assert.deepEqual(writes, []);
});
