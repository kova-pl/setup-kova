import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflateRaw } from 'node:zlib';
import { KOVA_ERROR_CODES, KovaError } from './platform.mjs';

const TAR_BLOCK = 512;
const ZIP_END_SIZE = 22;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const SDK_DIRS = new Set(['bin', 'lib', 'std', 'include']);

function invalid(message) {
  return new KovaError(KOVA_ERROR_CODES.INVALID_ARGUMENT, `Invalid Kova archive: ${message}.`);
}

function normalizeName(name, directory, zip) {
  // Some PowerShell ZIP producers use backslashes as path separators.
  if (zip) name = name.replaceAll('\\', '/');
  if (/[\p{Cc}\\:<>"|?*]/u.test(name) || name.startsWith('/')) {
    throw invalid('unsafe entry path');
  }
  if (name === '') throw invalid('empty entry path');
  name = name.replace(/^(?:\.\/)+/, '');
  if (directory && (name === '' || name === '.')) return '';
  if (directory) name = name.replace(/\/$/, '');

  const parts = name.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || /[ .]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part) || /~[0-9]/.test(part))) {
    throw invalid('unsafe entry path');
  }
  return name;
}

// Track implicit parents as well as explicit entries so the same checks work
// for ZIPs whose directory headers are omitted or come after their children.
function indexEntries(entries) {
  const names = new Map();
  for (const entry of entries) {
    const parts = entry.name === '' ? [] : entry.name.split('/');
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const name = parts.slice(0, depth).join('/');
      const key = name.normalize('NFD').toUpperCase().normalize('NFD');
      const leaf = depth === parts.length;
      const existing = names.get(key);
      if (existing && (existing.name !== name || !existing.directory || (leaf && (!entry.directory || existing.explicit)))) {
        throw invalid('duplicate or colliding entries');
      }
      if (leaf || !existing) names.set(key, leaf ? { ...entry, explicit: true } : { name, directory: true });
    }
    if (parts.length === 0) {
      if (names.has('')) throw invalid('duplicate archive root');
      names.set('', entry);
    }
  }

  return new Map([...names.values()].map((entry) => [entry.name, entry]));
}

/**
 * Inspect the verified archive in private staging, then write only the validated
 * regular files and directories. Use the same offsets and names in both steps.
 */
export async function extractKovaArchive(platform, archive, destination) {
  const zip = platform.archiveFormat === 'zip';
  const source = zip ? archive : `${archive}.tar`;
  if (!zip) await pipeline(createReadStream(archive), createGunzip(), createWriteStream(source, { flags: 'wx' }));

  const file = await open(source, 'r');
  let entries;
  try {
    entries = await (zip ? readZipEntries(file) : readTarEntries(file));
  } finally {
    await file.close();
  }

  const archiveEntries = indexEntries(entries);
  const prefixes = new Set();
  for (const { name } of archiveEntries.values()) {
    const [prefix, dir] = name.split('/');
    if (SDK_DIRS.has(dir)) prefixes.add(prefix);
  }
  if (prefixes.size > 1) throw invalid('multiple SDK roots');

  const [prefix] = prefixes;
  const sdk = prefix !== undefined;
  const executable = sdk ? `bin/${platform.executable}` : platform.executable;
  const keelc = `bin/keelc${path.extname(platform.executable)}`;
  const installed = sdk
    ? indexEntries(entries.filter(({ name }) => name !== prefix && name !== '').map((entry) => ({
      ...entry,
      name: entry.name.startsWith(`${prefix}/`) ? entry.name.slice(prefix.length + 1) : entry.name,
    })))
    : new Map([[executable, archiveEntries.get(executable)]]);

  if (!installed.get(executable)?.size) throw invalid('missing non-empty Kova executable');
  const hasRuntimeArchive = Boolean(
    archiveEntries.get(`${prefix}/lib/libkova_rt.a`)?.size ||
    archiveEntries.get(`${prefix}/lib/libkova_rt_core.a`)?.size ||
    archiveEntries.get(`${prefix}/lib/libkeel_rt.a`)?.size
  );
  if (sdk && (!hasRuntimeArchive ||
    !archiveEntries.get(`${prefix}/std`)?.directory || !archiveEntries.get(`${prefix}/include`)?.directory)) {
    throw invalid('incomplete SDK layout');
  }
  const ext = path.extname(platform.executable);
  const kovaObsd = `bin/kova-obsd${ext}`;
  const kovaStage1 = `bin/kova-stage1${ext}`;
  const obsd = `bin/keel-obsd${ext}`;
  const keelcStage1 = `bin/keelc-stage1${ext}`;
  const executables = new Set([executable, platform.executable, kovaObsd, kovaStage1, keelc, obsd, keelcStage1]);
  for (const name of executables) {
    if (installed.has(name) && !installed.get(name)?.size) throw invalid('invalid toolchain executable');
  }

  const reserved = '.KOVA-INSTALL';
  for (const { name } of installed.values()) {
    if (name.split('/')[0].toUpperCase() === reserved) throw invalid('reserved install record path');
  }

  for (const entry of installed.values()) {
    const output = path.join(destination, entry.name);
    if (entry.directory) {
      await mkdir(output, { recursive: true });
      continue;
    }

    await mkdir(path.dirname(output), { recursive: true });
    const mode = ((entry.mode & 0o111) !== 0 || executables.has(entry.name)) ? 0o755 : 0o644;
    if (entry.compressedSize === 0) {
      await writeFile(output, '', { flag: 'wx' });
    } else {
      const payload = createReadStream(source, { start: entry.offset, end: entry.offset + entry.compressedSize - 1 });
      const outputStream = createWriteStream(output, { flags: 'wx' });
      if (entry.deflated) {
        let size = 0;
        const checkSize = new Transform({
          transform(chunk, encoding, callback) {
            size += chunk.length;
            callback(size > entry.size ? invalid('ZIP entry exceeds its declared size') : null, chunk);
          },
          flush(callback) {
            callback(size !== entry.size ? invalid('ZIP entry size mismatch') : null);
          },
        });
        await pipeline(payload, createInflateRaw(), checkSize, outputStream);
      } else {
        await pipeline(payload, outputStream);
      }
    }
    await chmod(output, mode);
  }

  return { executable, keelc: installed.has(keelc) ? keelc : undefined };
}

async function readAt(file, offset, size) {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await file.read(buffer, filled, size - filled, offset + filled);
    if (bytesRead === 0) throw invalid('truncated entry');
    filled += bytesRead;
  }
  return buffer;
}

function tarString(bytes) {
  const end = bytes.indexOf(0);
  if (end === -1) return decoder.decode(bytes);
  if (bytes.subarray(end).some((byte) => byte !== 0)) throw invalid('embedded NUL in TAR field');
  return decoder.decode(bytes.subarray(0, end));
}

function tarNumber(bytes) {
  const digits = bytes.toString('latin1').replace(/^[ ]+|[ \0]+$/g, '');
  if (!/^[0-7]+$/.test(digits)) throw invalid('unsupported TAR numeric field');
  return Number.parseInt(digits, 8);
}

function paxPath(bytes) {
  let offset = 0;
  let name;
  while (offset < bytes.length) {
    const endLength = bytes.indexOf(32, offset);
    if (endLength === -1) throw invalid('malformed PAX record');
    const length = bytes.subarray(offset, endLength).toString('latin1');
    const end = offset + Number(length);
    if (!/^[1-9][0-9]*$/.test(length) || end <= endLength + 2 || end > bytes.length || bytes[end - 1] !== 10) {
      throw invalid('malformed PAX record');
    }
    const record = bytes.subarray(endLength + 1, end - 1);
    const equals = record.indexOf(61);
    const key = record.subarray(0, equals).toString('latin1');
    if (key === 'path' && name === undefined) {
      name = decoder.decode(record.subarray(equals + 1));
    } else if (equals < 1 || (!['atime', 'ctime', 'mtime', 'gid', 'uid', 'gname', 'uname', 'charset', 'hdrcharset'].includes(key) &&
      !key.startsWith('LIBARCHIVE.xattr.') && !key.startsWith('SCHILY.xattr.'))) {
      throw invalid('unsupported PAX record');
    }
    offset = end;
  }
  return name;
}

async function readTarEntries(file) {
  const { size: length } = await file.stat();
  const entries = [];
  let offset = 0;
  let extended;
  while (offset + TAR_BLOCK <= length) {
    const header = await readAt(file, offset, TAR_BLOCK);
    if (header.every((byte) => byte === 0)) {
      if (extended || length - offset < 2 * TAR_BLOCK || length % TAR_BLOCK !== 0) {
        throw invalid('incomplete TAR ending');
      }
      while (offset < length) {
        const padding = await readAt(file, offset, Math.min(64 * 1024, length - offset));
        if (padding.some((byte) => byte !== 0)) throw invalid('unexpected data after TAR entries');
        offset += padding.length;
      }
      return entries;
    }

    offset += TAR_BLOCK;
    const checksum = header.subarray(0, 148).reduce((sum, byte) => sum + byte, 8 * 32) +
      header.subarray(156).reduce((sum, byte) => sum + byte, 0);
    if (tarNumber(header.subarray(148, 156)) !== checksum) throw invalid('TAR header checksum mismatch');

    const size = tarNumber(header.subarray(124, 136));
    const next = offset + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (next > length) throw invalid('truncated TAR payload');
    const shortName = tarString(header.subarray(0, 100));
    const prefix = header.subarray(257, 263).equals(Buffer.from('ustar\0')) ? tarString(header.subarray(345, 500)) : '';
    const headerName = prefix ? `${prefix}/${shortName}` : shortName;
    const type = header[156];

    if (type === 120 || type === 76) { // Local PAX header or GNU long name
      if (extended || !size || size > 1024 * 1024) throw invalid('invalid extended TAR header');
      normalizeName(headerName, false, false);
      const bytes = await readAt(file, offset, size);
      extended = { name: type === 120 ? paxPath(bytes) : tarString(bytes) };
    } else {
      const directory = type === 53;
      if ((!directory && type !== 48 && type !== 0) || (directory && size !== 0) ||
        header.subarray(157, 257).some((byte) => byte !== 0)) {
        throw invalid('TAR entry is not a regular file or directory');
      }
      const fallback = normalizeName(headerName, directory, false);
      const name = extended?.name === undefined ? fallback : normalizeName(extended.name, directory, false);
      entries.push({ name, directory, size, compressedSize: size, offset, mode: tarNumber(header.subarray(100, 108)) });
      extended = undefined;
    }

    offset = next;
  }
  throw invalid('missing TAR ending');
}

function checkZipExtras(extras) {
  for (let offset = 0; offset < extras.length;) {
    if (offset + 4 > extras.length) throw invalid('truncated ZIP extra field');
    const type = extras.readUInt16LE(offset);
    offset += 4 + extras.readUInt16LE(offset + 2);
    if (offset > extras.length || [0x0001, 0x000d, 0x756e, 0x7075].includes(type)) {
      throw invalid('unsupported ZIP extra field');
    }
  }
}

async function readZipEntries(file) {
  const { size: length } = await file.stat();
  const tailSize = Math.min(length, ZIP_END_SIZE + 0xffff);
  const tail = await readAt(file, length - tailSize, tailSize);
  let end = tail.length - ZIP_END_SIZE;
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + ZIP_END_SIZE + tail.readUInt16LE(end + 20) !== tail.length)) end -= 1;
  if (end < 0) throw invalid('missing ZIP central directory');
  const count = tail.readUInt16LE(end + 10);
  const central = tail.readUInt32LE(end + 16);
  const centralEnd = length - tailSize + end;
  if (tail.readUInt32LE(end + 4) !== 0 || tail.readUInt16LE(end + 8) !== count ||
    central + tail.readUInt32LE(end + 12) !== centralEnd) {
    throw invalid('unsupported ZIP central directory');
  }

  const entries = [];
  let cursor = central;
  for (let index = 0; index < count; index += 1) {
    const header = await readAt(file, cursor, 46);
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    if (header.readUInt32LE(0) !== 0x02014b50 || header.readUInt16LE(34) !== 0 ||
      (flags & ~0x080e) !== 0 || (method !== 0 && method !== 8)) {
      throw invalid('unsupported ZIP entry');
    }
    const size = header.readUInt32LE(24);
    const compressedSize = header.readUInt32LE(20);
    const nameLength = header.readUInt16LE(28);
    const extraLength = header.readUInt16LE(30);
    const bytes = await readAt(file, cursor + 46, nameLength + extraLength);
    cursor += 46 + bytes.length + header.readUInt16LE(32);
    if (cursor > centralEnd) throw invalid('truncated ZIP central entry');
    checkZipExtras(bytes.subarray(nameLength));

    const rawName = bytes.subarray(0, nameLength);
    const filename = decoder.decode(rawName);
    const mode = header.readUInt16LE(40);
    const type = mode & 0xf000;
    const attributes = header.readUInt16LE(38);
    const directory = type === 0x4000 || (attributes & 0x10) !== 0 || /[/\\]$/.test(filename);
    if ((type !== 0 && type !== (directory ? 0x4000 : 0x8000)) || (attributes & 0x408) !== 0 ||
      (!method && size !== compressedSize) || (directory && size !== 0) || (method && !compressedSize)) {
      throw invalid('ZIP entry is not a regular file or directory');
    }

    const name = normalizeName(filename, directory, true);
    const start = header.readUInt32LE(42);
    const local = await readAt(file, start, 30);
    const crcAndSizes = header.subarray(16, 28);
    if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags ||
      local.readUInt16LE(8) !== method || local.readUInt16LE(26) !== nameLength ||
      (!(flags & 8) && !local.subarray(14, 26).equals(crcAndSizes))) {
      throw invalid('ZIP local entry does not match its central entry');
    }
    const localFields = await readAt(file, start + 30, nameLength + local.readUInt16LE(28));
    if (!localFields.subarray(0, nameLength).equals(rawName)) throw invalid('ZIP entry name mismatch');
    checkZipExtras(localFields.subarray(nameLength));
    const offset = start + 30 + localFields.length;
    let finish = offset + compressedSize;
    if (flags & 8) {
      const descriptor = await readAt(file, finish, 12);
      const signed = !descriptor.equals(crcAndSizes) && descriptor.readUInt32LE(0) === 0x08074b50;
      if (signed) finish += 4;
      if (!(signed ? await readAt(file, finish, 12) : descriptor).equals(crcAndSizes)) {
        throw invalid('ZIP entry data descriptor mismatch');
      }
      finish += 12;
    }
    entries.push({ name, directory, size, compressedSize, mode, deflated: method === 8, offset, start, finish });
  }
  if (cursor !== centralEnd) throw invalid('ZIP central directory size mismatch');

  // Make sure every local header belongs to an inspected entry.
  let next = 0;
  for (const entry of entries.sort((left, right) => left.start - right.start)) {
    if (entry.start !== next) throw invalid('overlapping or unindexed ZIP entries');
    next = entry.finish;
  }
  if (next !== central) throw invalid('unindexed ZIP payload');
  return entries;
}
