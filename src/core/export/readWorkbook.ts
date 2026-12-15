import { ValidationError } from '../errors/index.js';
import { openZip, ZipError, type ZipFile } from './zip.js';
import { readTable } from './csvTable.js';

/**
 * Reads a spreadsheet a person sends (.xlsx or .csv) into plain sheets of cells, without a library. It takes files as
 * Excel, Google Sheets and LibreOffice write them: shared and inline strings, numbers, dates (by the cell's format),
 * booleans, a formula's last result, cells merged down a column. Anything else is refused in plain words that say what
 * to do. Sizes are limited, packed and unpacked (#224).
 */

export interface SheetValue {
  /** text, number, date (YYYY-MM-DD, or with THH:MM:SS), yes/no, or a formula's error (#N/A). */
  t: 's' | 'n' | 'd' | 'b' | 'e';
  v: string | number | boolean;
  /** A number's format in the file, when it has one: it can hold a currency, a percent sign or leading zeros. */
  f?: string;
}
/** `row` is the row number the person sees; empty rows are left out. */
export interface SheetRow { row: number; cells: (SheetValue | undefined)[] }
export interface ReadSheet { name: string; hidden: boolean; rows: SheetRow[] }
export interface ReadFile { kind: 'xlsx' | 'csv'; sheets: ReadSheet[]; warnings: string[]; separator?: string }

export const MAX_FILE_MB = 15;
export const MAX_SHEETS = 60;
export const MAX_FILE_ROWS = 50_000;
const MAX_COLUMNS = 300;
const LIMITS = { entries: 3_000, entryBytes: 120 * 1048576, totalBytes: 200 * 1048576 };

const refuse = (message: string) => new ValidationError(message);

/* ---------- XML, only as much of it as a workbook needs ---------- */

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s: string) => (s.includes('&') ? s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
  if (e[0] !== '#') return NAMED[e] ?? all;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}) : s);
/** Excel writes a character XML can't hold as _x000D_. */
const unescapeExcel = (s: string) => (s.includes('_x') ? s.replace(/_x([0-9A-F]{4})_/gi, (_, h: string) => { const c = String.fromCharCode(parseInt(h, 16)); return c === '\r' ? '' : c; }) : s);

type Attrs = (name: string) => string | undefined;
interface Handlers { open?: (name: string, attrs: Attrs, empty: boolean) => void; text?: (text: string) => void; close?: (name: string) => void }

/** Walks the tags in order. Names come without their prefix: some programs write <x:row> for <row>. */
function walk(source: string, on: Handlers) {
  let at = 0;
  while (at < source.length) {
    const lt = source.indexOf('<', at);
    if (lt < 0) break;
    if (lt > at && on.text) on.text(decode(source.slice(at, lt)));
    if (source.startsWith('<!--', lt)) { const end = source.indexOf('-->', lt); at = end < 0 ? source.length : end + 3; continue; }
    if (source.startsWith('<![CDATA[', lt)) { const end = source.indexOf(']]>', lt); on.text?.(source.slice(lt + 9, end < 0 ? undefined : end)); at = end < 0 ? source.length : end + 3; continue; }
    // A ">" inside a quoted value doesn't end the tag.
    let end = source.indexOf('>', lt);
    while (end > 0) {
      const tag = source.slice(lt, end);
      if ((tag.split('"').length - 1) % 2 === 0) break;
      end = source.indexOf('>', end + 1);
    }
    if (end < 0) break;
    const c = source[lt + 1];
    if (c === '?' || c === '!') { at = end + 1; continue; }
    if (c === '/') on.close?.(local(source.slice(lt + 2, end).trim()));
    else {
      const empty = source[end - 1] === '/';
      const tag = source.slice(lt + 1, empty ? end - 1 : end);
      const space = tag.search(/\s/);
      const name = local(space < 0 ? tag : tag.slice(0, space));
      on.open?.(name, attrsOf(space < 0 ? '' : tag.slice(space)), empty);
      if (empty) on.close?.(name);
    }
    at = end + 1;
  }
}
const local = (name: string) => { const i = name.indexOf(':'); return i < 0 ? name : name.slice(i + 1); };
const patterns = new Map<string, RegExp>();
const attrsOf = (raw: string): Attrs => (name) => {
  if (!patterns.has(name)) patterns.set(name, new RegExp(`(?:^|\\s)(?:\\w+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  const m = patterns.get(name)!.exec(raw);
  return m ? decode(m[1] ?? m[2] ?? '') : undefined;
};

/* ---------- What kind of file it is ---------- */

const starts = (b: Buffer, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);
const SAVE_AS = 'Open it in Excel, choose File, Save as, and pick "Excel Workbook (.xlsx)".';

export function readFile(body: Buffer, name = ''): ReadFile {
  if (!body.length) throw refuse('The file is empty.');
  if (body.length > MAX_FILE_MB * 1048576) throw refuse(`The file is larger than ${MAX_FILE_MB} MB. Remove pictures and sheets that aren't needed, or send it in parts.`);
  // An OLE file: an old .xls, or an .xlsx that Excel locked with a password.
  if (starts(body, 0xd0, 0xcf, 0x11, 0xe0)) {
    if (body.includes(Buffer.from('EncryptedPackage', 'utf16le'))) throw refuse('The file has a password. Open it in Excel, choose File, Info, Protect Workbook, Encrypt with Password, clear the password, save, and upload it again.');
    throw refuse(`This is an older Excel file (.xls). ${SAVE_AS}`);
  }
  if (starts(body, 0x50, 0x4b)) return readZip(body);
  if (starts(body, 0x25, 0x50, 0x44, 0x46)) throw refuse('This is a PDF. Upload the spreadsheet it was made from, as .xlsx or .csv.');
  if (starts(body, 0xff, 0xd8, 0xff) || starts(body, 0x89, 0x50, 0x4e, 0x47) || starts(body, 0x47, 0x49, 0x46)) throw refuse('This is a picture. Upload the spreadsheet itself, as .xlsx or .csv.');
  const text = decodeText(body);
  const head = text.slice(0, 2000).trimStart().toLowerCase();
  if (head.startsWith('<?xml') || head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<table') || head.startsWith('<meta')) throw refuse(`This is a web page saved with a spreadsheet's name. ${SAVE_AS}`);
  if (head.startsWith('{\\rtf') || text.slice(0, 4000).includes('\u0000')) throw refuse('This is not a spreadsheet. Upload an Excel file (.xlsx) or a CSV file.');
  const table = readTable(text);
  if (table.rows.length > MAX_FILE_ROWS) throw refuse(`The file has more than ${MAX_FILE_ROWS.toLocaleString('en')} rows. Send it in parts.`);
  return {
    kind: 'csv', separator: table.separator, warnings: table.warnings,
    sheets: [{
      name: name.replace(/^.*[\\/]/, '').replace(/\.[^.]{1,5}$/, '').slice(0, 80) || 'Sheet1', hidden: false,
      rows: table.rows.map((r) => ({ row: r.line, cells: r.cells.slice(0, MAX_COLUMNS).map((c) => (c === '' ? undefined : { t: 's' as const, v: c })) })),
    }],
  };
}

/** A CSV's text: UTF-8, the UTF-16 Excel writes as "Unicode text", or the old Windows letters. */
export function decodeText(body: Buffer): string {
  if (starts(body, 0xff, 0xfe)) return new TextDecoder('utf-16le').decode(body);
  if (starts(body, 0xfe, 0xff)) return new TextDecoder('utf-16be').decode(body);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { return new TextDecoder('windows-1252').decode(body); }
}

function readZip(body: Buffer): ReadFile {
  try {
    const zip = openZip(body, LIMITS);
    if (zip.has('mimetype') && zip.read('mimetype').toString('latin1').includes('opendocument')) throw refuse('This is a LibreOffice or OpenOffice file (.ods). Choose File, Save as, and pick "Excel 2007-365 (.xlsx)".');
    if (zip.names.some((n) => n.endsWith('.iwa') || n.startsWith('Index/'))) throw refuse('This is a Numbers file. In Numbers, choose File, Export to, Excel, and upload that file.');
    if (zip.names.some((n) => n.startsWith('word/'))) throw refuse('This is a Word document. Upload an Excel file (.xlsx) or a CSV file.');
    if (zip.names.some((n) => n.endsWith('workbook.bin'))) throw refuse(`This is an Excel binary file (.xlsb). ${SAVE_AS}`);
    return readXlsx(zip);
  } catch (err) {
    if (err instanceof ZipError) throw refuse(err.message === 'The file has a password' ? 'The file has a password. Save a copy without one and upload that.' : err.message === 'The file is too large once unpacked' ? 'The file is too large once opened. Remove sheets and formatting that aren\'t needed, or send it in parts.' : 'The file is damaged. Open it in Excel, save it again, and upload that copy.');
    throw err;
  }
}

/* ---------- The workbook ---------- */

const REL_BASE = (target: string, from: string) => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = [...from.split('/').slice(0, -1), ...target.split('/')];
  const out: string[] = [];
  for (const p of parts) if (p === '..') out.pop(); else if (p !== '.') out.push(p);
  return out.join('/');
};

function relations(zip: ZipFile, of: string) {
  const at = of.lastIndexOf('/');
  const path = `${of.slice(0, at + 1)}_rels/${of.slice(at + 1)}.rels`;
  const out: { id: string; type: string; target: string }[] = [];
  if (zip.has(path)) walk(zip.read(path).toString('utf8'), { open: (n, a) => { if (n === 'Relationship') out.push({ id: a('Id') ?? '', type: a('Type') ?? '', target: REL_BASE(a('Target') ?? '', of) }); } });
  return out;
}

function readXlsx(zip: ZipFile): ReadFile {
  const main = relations(zip, '').find((r) => r.type.endsWith('/officeDocument'))?.target ?? 'xl/workbook.xml';
  if (!zip.has(main)) throw refuse('This is not a spreadsheet. Upload an Excel file (.xlsx) or a CSV file.');
  const rels = relations(zip, main);
  const listed: { name: string; hidden: boolean; id: string }[] = [];
  let date1904 = false;
  walk(zip.read(main).toString('utf8'), {
    open: (n, a) => {
      if (n === 'sheet') listed.push({ name: a('name') ?? `Sheet${listed.length + 1}`, hidden: Boolean(a('state') && a('state') !== 'visible'), id: a('id') ?? '' });
      if (n === 'workbookPr') date1904 = ['1', 'true'].includes(a('date1904') ?? '');
    },
  });
  if (listed.length > MAX_SHEETS) throw refuse(`The file has more than ${MAX_SHEETS} sheets. Keep the ones with your records and upload it again.`);
  const byType = (type: string) => rels.find((r) => r.type.endsWith(`/${type}`))?.target;
  const strings = sharedStrings(zip, byType('sharedStrings'));
  const formats = cellFormats(zip, byType('styles'));
  const warnings: string[] = [];
  let total = 0;
  const sheets: ReadSheet[] = [];
  for (const s of listed) {
    const rel = rels.find((r) => r.id === s.id);
    // A chart on a sheet of its own has no cells.
    if (!rel || !rel.type.endsWith('/worksheet') || !zip.has(rel.target)) continue;
    const { rows, noResults } = readSheet(zip.read(rel.target).toString('utf8'), strings, formats, date1904);
    total += rows.length;
    if (total > MAX_FILE_ROWS) throw refuse(`The file has more than ${MAX_FILE_ROWS.toLocaleString('en')} rows. Send it in parts.`);
    if (noResults) warnings.push(`${s.name} has ${noResults} ${noResults === 1 ? 'formula' : 'formulas'} with no result in the file. Open it in Excel, save it, and upload it again if they matter.`);
    sheets.push({ name: s.name.trim(), hidden: s.hidden, rows });
  }
  return { kind: 'xlsx', sheets, warnings };
}

function sharedStrings(zip: ZipFile, path: string | undefined): string[] {
  const out: string[] = [];
  if (!path || !zip.has(path)) return out;
  let current = '';
  let inText = false;
  let phonetic = false;
  walk(zip.read(path).toString('utf8'), {
    open: (n) => { if (n === 'si') current = ''; else if (n === 't') inText = !phonetic; else if (n === 'rPh') phonetic = true; },
    text: (t) => { if (inText) current += t; },
    close: (n) => { if (n === 't') inText = false; else if (n === 'rPh') phonetic = false; else if (n === 'si') out.push(unescapeExcel(current)); },
  });
  return out;
}

/** The built-in formats that matter: dates, percentages and plain numbers are told apart by their number alone. */
const BUILT_IN: Record<number, string> = { 9: '0%', 10: '0.00%', 14: 'dd/mm/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm', 19: 'h:mm:ss', 20: 'h:mm', 21: 'h:mm:ss', 22: 'd/m/yyyy h:mm', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss' };
for (const n of [27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 57, 58]) BUILT_IN[n] = 'yyyy/m/d';

function cellFormats(zip: ZipFile, path: string | undefined): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  if (!path || !zip.has(path)) return out;
  const custom = new Map<number, string>();
  let inCells = false;
  walk(zip.read(path).toString('utf8'), {
    open: (n, a) => {
      if (n === 'numFmt') custom.set(Number(a('numFmtId')), a('formatCode') ?? '');
      else if (n === 'cellXfs') inCells = true;
      else if (n === 'xf' && inCells) { const id = Number(a('numFmtId') ?? 0); out.push(custom.get(id) ?? BUILT_IN[id]); }
    },
    close: (n) => { if (n === 'cellXfs') inCells = false; },
  });
  return out;
}

/** A format that shows a day or a time: d, m, y or h outside quotes, escapes and brackets. */
export function isDateFormat(format: string | undefined) {
  if (!format) return false;
  const bare = format.split(';')[0]!.replace(/"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '');
  return /[dyh]|m/i.test(bare) && !/[#0]/.test(bare.replace(/[.,]0+/g, ''));
}

const pad = (n: number) => String(n).padStart(2, '0');
/** An Excel day number as YYYY-MM-DD, with the time when it has one. Before March 1900 Excel's count is a day out. */
export function fromExcelDay(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2_958_465) return null;
  const days = serial + (date1904 ? 1462 : 0);
  const ms = Math.round((days - 25_569 + (!date1904 && days < 60 ? 1 : 0)) * 86_400) * 1000;
  const d = new Date(ms);
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return ms % 86_400_000 === 0 ? day : `${day}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

const columnIndex = (ref: string) => { let n = 0; for (const ch of ref) { const c = ch.charCodeAt(0); if (c < 65 || c > 90) break; n = n * 26 + c - 64; } return n - 1; };

function readSheet(source: string, strings: string[], formats: (string | undefined)[], date1904: boolean) {
  const rows: SheetRow[] = [];
  const merges: string[] = [];
  let noResults = 0;
  let row: SheetRow | null = null;
  let lastRow = 0;
  let cell: { index: number; type: string; format?: string; value: string; inline: string; formula: boolean; hasValue: boolean } | null = null;
  let reading: 'v' | 't' | null = null;
  let phonetic = false;
  const finish = () => {
    const c = cell!;
    const put = (v: SheetValue | undefined) => { if (v && c.index >= 0 && c.index < MAX_COLUMNS) row!.cells[c.index] = v; };
    if (c.type === 'inlineStr') { const t = unescapeExcel(c.inline).trim(); return put(t ? { t: 's', v: t } : undefined); }
    if (!c.hasValue || c.value === '') { if (c.formula && !c.hasValue) noResults += 1; return undefined; }
    switch (c.type) {
      case 's': { const t = (strings[Number(c.value)] ?? '').trim(); return put(t ? { t: 's', v: t } : undefined); }
      case 'str': { const t = unescapeExcel(c.value).trim(); return put(t ? { t: 's', v: t } : undefined); }
      case 'b': return put({ t: 'b', v: c.value === '1' || c.value === 'true' });
      case 'e': return put({ t: 'e', v: c.value });
      case 'd': return put({ t: 'd', v: c.value.replace(/(T00:00:00)?(\.\d+)?Z?$/, '') });
      default: {
        const n = Number(c.value);
        if (!Number.isFinite(n)) return put({ t: 's', v: c.value.trim() });
        if (isDateFormat(c.format)) { const d = fromExcelDay(n, date1904); if (d) return put({ t: 'd', v: d }); }
        return put({ t: 'n', v: n, ...(c.format && c.format !== 'General' ? { f: c.format } : {}) });
      }
    }
  };
  walk(source, {
    open: (n, a) => {
      if (n === 'row') { lastRow = Number(a('r') ?? lastRow + 1); row = { row: lastRow, cells: [] }; }
      else if (n === 'c' && row) {
        const ref = a('r');
        cell = { index: ref ? columnIndex(ref) : row.cells.length, type: a('t') ?? 'n', format: formats[Number(a('s') ?? -1)], value: '', inline: '', formula: false, hasValue: false };
      } else if (n === 'v' && cell) { reading = 'v'; cell.hasValue = true; }
      else if (n === 't' && cell && !phonetic) reading = 't';
      else if (n === 'rPh') phonetic = true;
      else if (n === 'f' && cell) cell.formula = true;
      else if (n === 'mergeCell') merges.push(a('ref') ?? '');
    },
    text: (t) => { if (!cell || !reading) return; if (reading === 'v') cell.value += t; else cell.inline += t; },
    close: (n) => {
      if (n === 'v' || n === 't') reading = null;
      else if (n === 'rPh') phonetic = false;
      else if (n === 'c' && cell && row) { finish(); cell = null; }
      else if (n === 'row' && row) { rows.push(row); row = null; }
    },
  });
  fillMerged(rows, merges);
  return { rows: rows.filter((r) => r.cells.some(Boolean)), noResults };
}

/** A cell merged down several rows holds its value once; the rows under it mean the same. Across columns, only the first has it. */
function fillMerged(rows: SheetRow[], merges: string[]) {
  if (!merges.length) return;
  const byRow = new Map(rows.map((r) => [r.row, r]));
  for (const ref of merges) {
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref);
    if (!m) continue;
    const column = columnIndex(m[1]!);
    const [from, to] = [Number(m[2]), Number(m[4])];
    const value = byRow.get(from)?.cells[column];
    if (!value || to <= from || to - from > 5_000) continue;
    for (let r = from + 1; r <= to; r++) { const target = byRow.get(r); if (target && target.cells.some(Boolean)) target.cells[column] ??= value; }
  }
}
