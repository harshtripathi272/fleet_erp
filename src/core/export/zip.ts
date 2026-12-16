import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * A .zip of a few files, written and read with node:zlib (no library): the set-up's package, Excel workbooks.
 * Written: each file deflated, with the central directory at the end. Not for files over 4 GB.
 */
export interface ZipEntry { path: string; data: Buffer | string; executable?: boolean }

export function zip(entries: ZipEntry[], at = new Date()): Buffer {
  // DOS time and date, as zip stores them.
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  const date = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path.replace(/\\/g, '/'), 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const packed = deflateRawSync(raw, { level: 9 });
    const stored = packed.length >= raw.length;
    const body = stored ? raw : packed;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made on Unix, so the file mode below is read
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** How much a zip may hold. A few kilobytes can unpack to gigabytes, so a file someone sends is read within limits (#224). */
export interface ZipLimits { entries?: number; entryBytes?: number; totalBytes?: number }
const LIMITS = { entries: 5_000, entryBytes: 512 * 1048576, totalBytes: 1024 * 1048576 };

export class ZipError extends Error {}

/** The names in a zip, and a way to read each one: nothing is unpacked until it is asked for. */
export interface ZipFile { names: string[]; has(name: string): boolean; read(name: string): Buffer }

export function openZip(archive: Buffer, limits: ZipLimits = {}): ZipFile {
  const max = { ...LIMITS, ...limits };
  const damaged = () => new ZipError('The file is damaged');
  // The directory's end is in the last 64 KB (a zip may carry a comment after it).
  const endAt = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0 || endAt + 22 > archive.length) throw new ZipError('Not a zip file');
  const count = archive.readUInt16LE(endAt + 10);
  if (count > max.entries) throw new ZipError('The file holds too many parts');
  const entries = new Map<string, { method: number; size: number; full: number; local: number; encrypted: boolean }>();
  let at = archive.readUInt32LE(endAt + 16);
  for (let i = 0; i < count; i++) {
    if (at + 46 > archive.length || archive.readUInt32LE(at) !== 0x02014b50) throw damaged();
    const nameLength = archive.readUInt16LE(at + 28);
    entries.set(archive.subarray(at + 46, at + 46 + nameLength).toString('utf8'), {
      encrypted: (archive.readUInt16LE(at + 8) & 1) === 1, method: archive.readUInt16LE(at + 10),
      size: archive.readUInt32LE(at + 20), full: archive.readUInt32LE(at + 24), local: archive.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  let total = 0;
  const tooBig = () => new ZipError('The file is too large once unpacked');
  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    read(name) {
      const e = entries.get(name);
      if (!e) throw new ZipError(`No ${name} in the zip`);
      if (e.encrypted) throw new ZipError('The file has a password');
      // What the directory says is checked first; what comes out is held to the same limit, whatever it said.
      const room = Math.min(max.entryBytes, max.totalBytes - total);
      if (e.full > room) throw tooBig();
      if (e.local + 30 > archive.length) throw damaged();
      const start = e.local + 30 + archive.readUInt16LE(e.local + 26) + archive.readUInt16LE(e.local + 28);
      const body = archive.subarray(start, start + e.size);
      if (e.method !== 0 && e.method !== 8) throw damaged();
      let out: Buffer;
      try {
        out = e.method === 8 ? inflateRawSync(body, { maxOutputLength: Math.max(1, room) }) : Buffer.from(body);
      } catch (err) {
        throw (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? tooBig() : damaged();
      }
      total += out.length;
      if (total > max.totalBytes) throw tooBig();
      return out;
    },
  };
}

/** Everything in a zip: path → contents. For one of ours (a kit); a file someone sends is opened with `openZip`. */
export function unzip(archive: Buffer, limits: ZipLimits = {}): Map<string, Buffer> {
  const file = openZip(archive, limits);
  return new Map(file.names.map((name) => [name, file.read(name)]));
}
