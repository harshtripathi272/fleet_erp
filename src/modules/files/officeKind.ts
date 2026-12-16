import { openZip } from '../../core/export/zip.js';

/**
 * Whether a file really is a Word or Excel document (#351): its own table of contents says so, not a piece of text
 * somewhere in its bytes. A renamed .zip, .jar or .apk with a folder called "keyword/" is none of them.
 */

/** A .docx or .xlsx is a zip with a list of content types and its main part. Nothing in it is unpacked. */
const MAIN = { word: /^word\/document\d*\.xml$/i, excel: /^xl\/workbook\d*\.xml$/i };
export function isOfficeZip(b: Buffer, kind: keyof typeof MAIN): boolean {
  if (!b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return false;
  try {
    const { names } = openZip(b);
    return names.includes('[Content_Types].xml') && names.some((n) => MAIN[kind].test(n));
  } catch { return false; }
}

const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const LAST = 0xfffffffa;
/** An old .doc or .xls is a small file system of its own. These are the names at its top level: a workbook placed inside a letter isn't one of them. */
export function oleNames(b: Buffer): string[] {
  if (b.length < 512 || !b.subarray(0, 8).equals(OLE)) return [];
  try {
    const size = 1 << b.readUInt16LE(30);
    if (size !== 512 && size !== 4096) return [];
    const sector = (n: number) => b.subarray((n + 1) * size, (n + 2) * size);
    const most = Math.ceil(b.length / size);
    // Where the allocation table is: 109 places in the header, the rest in a chain of their own.
    const table: number[] = [];
    for (let i = 0; i < 109; i++) table.push(b.readUInt32LE(76 + i * 4));
    for (let at = b.readUInt32LE(68), steps = 0; at < LAST && steps < most; steps++) {
      const s = sector(at);
      for (let i = 0; i < size / 4 - 1; i++) table.push(s.readUInt32LE(i * 4));
      at = s.readUInt32LE(size - 4);
    }
    const next = (n: number) => { const s = table[Math.floor(n / (size / 4))]; return s === undefined || s >= LAST ? LAST : sector(s).readUInt32LE((n % (size / 4)) * 4); };
    const parts: Buffer[] = [];
    for (let at = b.readUInt32LE(48), steps = 0; at < LAST && steps < most; steps++) { parts.push(sector(at)); at = next(at); }
    const directory = Buffer.concat(parts);
    const entry = (i: number) => directory.subarray(i * 128, (i + 1) * 128);
    const names: string[] = [];
    const seen = new Set<number>();
    const waiting = [entry(0).readUInt32LE(76)];
    while (waiting.length) {
      const i = waiting.pop()!;
      if (seen.has(i) || (i + 1) * 128 > directory.length) continue;
      seen.add(i);
      const e = entry(i);
      if (e[66] === 2) names.push(e.subarray(0, Math.max(0, Math.min(64, e.readUInt16LE(64)) - 2)).toString('utf16le'));
      waiting.push(e.readUInt32LE(68), e.readUInt32LE(72));
    }
    return names;
  } catch { return []; }
}
