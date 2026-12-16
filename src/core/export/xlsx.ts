import { zip } from './zip.js';

/**
 * Excel workbooks (.xlsx), written without a library: an .xlsx file is a zip of a few XML files. Text goes in as
 * inline strings, so nothing typed by a person is ever read as a formula; numbers and dates go in as numbers, so
 * Excel can sum and sort them. `xlsx` is one plain sheet for a report; `workbook` is several, with the few styles,
 * dropdowns and notes a sheet that people fill in needs.
 */

export type Cell = string | number | null | undefined;
/** A day, YYYY-MM-DD, written as a real Excel date. */
export interface DateCell { date: string }
export const STYLES = ['plain', 'text', 'date', 'header', 'required', 'hint', 'example', 'exampleDate', 'title', 'heading', 'body', 'problem'] as const;
export type Style = (typeof STYLES)[number];
export type SheetCell = Cell | DateCell | { v: Cell | DateCell; s: Style };

export interface Validation {
  /** The column, from 0, and the rows (from 1) it covers. */
  column: number;
  from: number;
  to: number;
  /** Where the dropdown's choices are: "'Lists'!$A$2:$A$9". Without it, only the note shows. */
  list?: string;
  /** The note shown beside a selected cell. */
  title?: string;
  note?: string;
}
export interface SheetSpec {
  name: string;
  rows: SheetCell[][];
  /** Width in characters and the style of cells nobody has filled yet (a phone column stays text). */
  columns?: { width?: number; style?: Style }[];
  heights?: Record<number, number>;
  freeze?: { rows?: number; columns?: number };
  hidden?: boolean;
  validations?: Validation[];
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
  // Characters XML 1.0 can't hold are dropped.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** 0 → A, 26 → AA. */
export const columnLetter = (i: number) => { let n = i + 1, s = ''; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

/** A day as Excel counts them: 1 is 1 January 1900, with its extra 29 February 1900. */
export function excelDay(date: string) {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000) + 25_569;
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const isDate = (v: unknown): v is DateCell => Boolean(v) && typeof v === 'object' && 'date' in (v as object);

function cellXml(ref: string, cell: SheetCell) {
  const styled = cell && typeof cell === 'object' && 's' in cell ? cell : undefined;
  const v = styled ? styled.v : (cell as Cell | DateCell);
  const style = STYLES.indexOf(styled?.s ?? (isDate(v) ? 'date' : 'plain'));
  const s = style ? ` s="${style}"` : '';
  if (v === null || v === undefined || v === '') return style ? `<c r="${ref}"${s}/>` : '';
  if (isDate(v)) return `<c r="${ref}"${s}><v>${excelDay(v.date)}</v></c>`;
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${v}</v></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(String(v))}</t></is></c>`;
}

function sheetXml(sheet: SheetSpec, first: boolean) {
  const body = sheet.rows.map((row, r) => {
    const height = sheet.heights?.[r + 1];
    return `<row r="${r + 1}"${height ? ` ht="${height}" customHeight="1"` : ''}>${row.map((v, c) => cellXml(`${columnLetter(c)}${r + 1}`, v)).join('')}</row>`;
  }).join('');
  const frozen = sheet.freeze && (sheet.freeze.rows || sheet.freeze.columns);
  const x = sheet.freeze?.columns ?? 0;
  const y = sheet.freeze?.rows ?? 0;
  const pane = frozen ? `<pane${x ? ` xSplit="${x}"` : ''}${y ? ` ySplit="${y}"` : ''} topLeftCell="${columnLetter(x)}${y + 1}" activePane="${x && y ? 'bottomRight' : y ? 'bottomLeft' : 'topRight'}" state="frozen"/>` : '';
  const view = pane || first ? `<sheetViews><sheetView${first ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews>` : '';
  const cols = sheet.columns?.length
    ? `<cols>${sheet.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width ?? 14}" customWidth="1"${c.style ? ` style="${STYLES.indexOf(c.style)}"` : ''}/>`).join('')}</cols>` : '';
  const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  const rules = (sheet.validations ?? []).map((v) => {
    const at = `${columnLetter(v.column)}${v.from}:${columnLetter(v.column)}${v.to}`;
    const note = v.note ? ` showInputMessage="1"${v.title ? ` promptTitle="${xml(cut(v.title, 32))}"` : ''} prompt="${xml(cut(v.note, 250))}"` : '';
    // The list helps but never blocks: several choices can share a cell, and a new name is allowed.
    return v.list ? `<dataValidation type="list" allowBlank="1" showErrorMessage="0"${note} sqref="${at}"><formula1>${xml(v.list)}</formula1></dataValidation>`
      : note ? `<dataValidation allowBlank="1"${note} sqref="${at}"/>` : '';
  }).filter(Boolean);
  const validations = rules.length ? `<dataValidations count="${rules.length}">${rules.join('')}</dataValidations>` : '';
  return `${HEAD}<worksheet xmlns="${MAIN}">${view}<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${body}</sheetData>${validations}</worksheet>`;
}

/** The styles, in the order of STYLES. `dateFormat` is the company's: dd/mm/yyyy, mm/dd/yyyy or yyyy-mm-dd. */
function stylesXml(dateFormat: string) {
  const fonts = [
    '<font><sz val="11"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FF141B19"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>',
    '<font><i/><sz val="9"/><color rgb="FF626F6A"/><name val="Calibri"/></font>',
    '<font><i/><sz val="11"/><color rgb="FF626F6A"/><name val="Calibri"/></font>',
    '<font><b/><sz val="16"/><color rgb="FF1D4D3F"/><name val="Calibri"/></font>',
    '<font><b/><sz val="12"/><color rgb="FF1D4D3F"/><name val="Calibri"/></font>',
  ];
  const solid = (rgb: string) => `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor indexed="64"/></patternFill></fill>`;
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>', solid('FFDEEDE5'), solid('FF1D4D3F'), solid('FFF3F2EC'), solid('FFFBE9E5')];
  const xf = (numFmt: number, font: number, fill: number, align = '') => `<xf numFmtId="${numFmt}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"${align ? ` applyAlignment="1"><alignment ${align}/></xf>` : '/>'}`;
  const wrap = 'vertical="top" wrapText="1"';
  const cells: Record<Style, string> = {
    plain: xf(0, 0, 0), text: xf(49, 0, 0), date: xf(164, 0, 0),
    header: xf(49, 1, 2, 'vertical="center" wrapText="1"'), required: xf(49, 2, 3, 'vertical="center" wrapText="1"'),
    hint: xf(49, 3, 4, wrap), example: xf(49, 4, 4), exampleDate: xf(164, 4, 4, 'horizontal="left"'),
    title: xf(0, 5, 0), heading: xf(0, 6, 0), body: xf(0, 0, 0, wrap), problem: xf(49, 0, 5, wrap),
  };
  return `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="${dateFormat.toLowerCase()}"/></numFmts><fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${STYLES.length}">${STYLES.map((s) => cells[s]).join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

/** A sheet's name as Excel allows it: at most 31 characters, none of []:*?/\ . */
export const sheetName = (name: string) => name.replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet1';

export function workbook(sheets: SheetSpec[], options: { dateFormat?: string } = {}): Buffer {
  const used = new Set<string>();
  const named = sheets.map((s) => {
    const base = sheetName(s.name);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 28)} ${n}`;
    used.add(name.toLowerCase());
    return { ...s, name };
  });
  const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const part = (name: string, type: string) => `<Override PartName="${name}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`;
  return zip([
    { path: '[Content_Types].xml', data: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${part('/xl/workbook.xml', 'sheet.main')}${part('/xl/styles.xml', 'styles')}${named.map((_, i) => part(`/xl/worksheets/sheet${i + 1}.xml`, 'worksheet')).join('')}</Types>` },
    { path: '_rels/.rels', data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel('rId1', 'officeDocument', 'xl/workbook.xml')}</Relationships>` },
    { path: 'xl/workbook.xml', data: `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${named.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { path: 'xl/_rels/workbook.xml.rels', data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${named.map((_, i) => rel(`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`)).join('')}${rel(`rId${named.length + 1}`, 'styles', 'styles.xml')}</Relationships>` },
    { path: 'xl/styles.xml', data: stylesXml(options.dateFormat ?? 'dd/mm/yyyy') },
    ...named.map((s, i) => ({ path: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s, i === 0) })),
  ]);
}

/** One plain sheet: the first row is the header. */
export const xlsx = (name: string, rows: Cell[][]): Buffer => workbook([{ name, rows }]);

/** The same rows as CSV, with a byte-order mark so Excel reads accents and symbols, and every cell quoted safely. */
export function csv(rows: Cell[][]): Buffer {
  const cell = (v: Cell) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    // A leading = + - @ would be read as a formula by a spreadsheet: quote it with a leading apostrophe.
    const safe = typeof v === 'string' && /^[=+\-@]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return Buffer.from(`﻿${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`, 'utf8');
}
