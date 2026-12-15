import type { SheetValue } from '../export/readWorkbook.js';
import { regional } from '../format/regional.js';

/**
 * What a cell means. A spreadsheet holds the same thing many ways (a phone number as a number, a price with a decimal
 * comma, a date as text), so each kind of column reads every way that has one meaning, and refuses, in plain words,
 * one that could mean two (#239).
 */

export type ColumnKind = 'text' | 'number' | 'boolean' | 'date' | 'choice' | 'ref' | 'money' | 'list' | 'phone';

/** How this file writes numbers and dates, worked out from all of it before any one cell is read. */
export interface Conventions {
  /** The decimal mark seen in the file; nothing when no number in it settles it. */
  decimal?: '.' | ',';
  /** Both marks are used as a decimal somewhere, or the file's separator hints at commas: "1,234" then can't be read. */
  unsure?: boolean;
}

const tidy = (s: string) => s.replace(/[   \s']/g, '');
const COMMA_DECIMAL = /^-?(\d{1,3}(\.\d{3})+,\d+|\d+,\d{1,2}|\d+,\d{4,}|0,\d+)$/;
const DOT_DECIMAL = /^-?(\d{1,3}(,\d{3})+\.\d+|\d+\.\d{1,2}|\d+\.\d{4,}|0\.\d+)$/;

/** Reads every number written as text in the file once, to see which mark it uses for decimals. */
export function conventionsOf(texts: Iterable<string>, separator?: string): Conventions {
  let comma = false;
  let dot = false;
  for (const raw of texts) {
    const t = tidy(raw).replace(/^[A-Za-z$€£]{0,3}|[A-Za-z$€£%]{0,3}$/g, '');
    if (!/^-?[\d.,]+$/.test(t)) continue;
    if (COMMA_DECIMAL.test(t)) comma = true;
    else if (DOT_DECIMAL.test(t)) dot = true;
    if (comma && dot) break;
  }
  if (comma && dot) return { unsure: true };
  if (comma) return { decimal: ',' };
  if (dot) return { decimal: '.' };
  // A semicolon between cells is how Excel writes a CSV where the comma is the decimal mark.
  return separator === ';' ? { unsure: true } : {};
}

export type Read<T> = { ok: true; value: T } | { ok: false; message: string };
const ok = <T>(value: T): Read<T> => ({ ok: true, value });
const bad = (message: string): Read<never> => ({ ok: false, message });

/** "1,234.5", "1.234,5", "1 234", "12,5": the number, or why it can't be told. */
export function readNumber(text: string, c: Conventions = {}): Read<number> {
  const t = tidy(text).replace(/^\+/, '').replace(/^\((.+)\)$/, '-$1').replace(/^(-?[\d.,]+)-$/, '-$1');
  const not = () => bad(`"${text.trim()}" is not a number`);
  if (/^-?\d+$/.test(t)) return ok(Number(t));
  if (/^-?\d+(\.\d+)?e[+-]?\d+$/i.test(t)) return ok(Number(t));
  if (!/^-?[\d.,]*\d[\d.,]*$/.test(t)) return not();
  const grouped = (mark: '.' | ',') => new RegExp(`^-?\\d{1,3}(\\${mark}\\d{2,3})*\\${mark}\\d{3}$`);
  const commas = t.split(',').length - 1;
  const dots = t.split('.').length - 1;
  if (commas && dots) {
    const decimal = t.lastIndexOf(',') > t.lastIndexOf('.') ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    const [whole, part, more] = t.split(decimal);
    if (more !== undefined || !grouped(thousands).test(whole!) || !/^\d+$/.test(part!)) return not();
    return ok(Number(`${whole!.split(thousands).join('')}.${part}`));
  }
  const mark = commas ? ',' : '.';
  if (commas + dots > 1) return grouped(mark).test(t) ? ok(Number(t.split(mark).join(''))) : not();
  // One mark. Followed by three digits it could be a thousand or a decimal: "1,234".
  if (grouped(mark).test(t) && !/^-?0/.test(t)) {
    const thousands = () => ok(Number(t.replace(mark, '')));
    const decimal = () => ok(Number(t.replace(mark, '.')));
    if (c.unsure) return bad(`"${text.trim()}" could be ${Number(t.replace(mark, '')).toLocaleString('en')} or ${Number(t.replace(mark, '.'))}. Write it without the ${mark === ',' ? 'comma' : 'full stop'}, or with two decimals`);
    if (c.decimal) return c.decimal === mark ? decimal() : thousands();
    return mark === ',' ? thousands() : decimal();
  }
  return ok(Number(t.replace(mark, '.')));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');
/** A real calendar day, or nothing: 2026-13-45 and 31/02/2026 are refused rather than stored (#238). */
function day(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d && y >= 1900 && y <= 2200 ? `${y}-${pad(m)}-${pad(d)}` : null;
}
const fullYear = (y: string) => (y.length === 4 ? Number(y) : Number(y) + (Number(y) < 70 ? 2000 : 1900));

export type DateOrder = 'dmy' | 'mdy';
/** Whether a column's dates are written day first. One date that can only be read one way settles the rest; else the company's setting. */
export function dateOrderOf(texts: Iterable<string>): DateOrder {
  let dayFirst = 0;
  let monthFirst = 0;
  for (const t of texts) {
    const m = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/.exec(t);
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst += 1;
    else if (Number(m[2]) > 12) monthFirst += 1;
  }
  if (dayFirst !== monthFirst) return dayFirst > monthFirst ? 'dmy' : 'mdy';
  return regional().dateFormat === 'MM/DD/YYYY' ? 'mdy' : 'dmy';
}

/** "2026-11-04", "04/11/2026", "4 Nov 26", "Nov 4, 2026" → YYYY-MM-DD. */
export function readDate(text: string, order: DateOrder = 'dmy'): Read<string> {
  const t = text.trim().replace(/(\d)(st|nd|rd|th)\b/gi, '$1');
  const no = () => bad(`"${text.trim()}" is not a date. Write the day, month and year, like ${regional().dateFormat === 'YYYY-MM-DD' ? '2026-12-31' : order === 'mdy' ? '12/31/2026' : '31/12/2026'}`);
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(t);
  if (iso) { const d = day(Number(iso[1]), Number(iso[2]), Number(iso[3])); return d ? ok(d) : no(); }
  const n = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:[ T]\d{1,2}:.*)?$/.exec(t);
  if (n) {
    const [a, b, y] = [Number(n[1]), Number(n[2]), fullYear(n[3]!)];
    // Read the column's way first; a date that only works the other way round is read so.
    const d = order === 'mdy' ? day(y, a, b) ?? day(y, b, a) : day(y, b, a) ?? day(y, a, b);
    return d ? ok(d) : no();
  }
  const words = /^(?:[a-z]{3,9},?\s+)?(?:(\d{1,2})[\s.-]*([a-z]{3,9})|([a-z]{3,9})[\s.-]*(\d{1,2}))[\s,.-]+(\d{4}|\d{2})$/i.exec(t);
  if (words) {
    const month = MONTHS.indexOf((words[2] ?? words[3])!.slice(0, 3).toLowerCase()) + 1;
    const d = month ? day(fullYear(words[5]!), month, Number(words[1] ?? words[4])) : null;
    return d ? ok(d) : no();
  }
  return no();
}

/** A phone number however it was typed: 0977 123 456, 260977123456 or a number Excel took the first 0 from. */
export function readPhone(text: string): Read<string> {
  const raw = text.trim();
  if (/^\d(\.\d+)?e\+?\d+$/i.test(raw)) return bad(`"${raw}" is how Excel shortens a long number, so digits are lost. Format the column as Text and type the number again`);
  const t = raw.replace(/[\s().\- /]/g, '').replace(/^\+?00/, '+');
  const help = () => bad(`"${raw}" is not a phone number. Write it with the country code, like ${regional().phoneCountryCode || '+260'}977123456`);
  if (/^\+[1-9]\d{6,14}$/.test(t)) return ok(t);
  if (!/^\d{6,15}$/.test(t)) return help();
  const code = regional().phoneCountryCode.replace(/\D/g, '');
  if (code && t.startsWith(code) && t.length >= code.length + 7) return ok(`+${t}`);
  if (t.startsWith('0')) return code ? ok(`+${code}${t.slice(1)}`) : help();
  // Ten or more digits that don't start with this country's code: another country's number without its plus.
  if (t.length >= 11) return ok(`+${t}`);
  return code ? ok(`+${code}${t}`) : help();
}

export function readYesNo(text: string): Read<boolean> {
  const v = text.trim().toLowerCase();
  if (['yes', 'y', 'true', '1', 'x', 'oui', 'sim', 'ndio', '✓', '✔'].includes(v)) return ok(true);
  if (['no', 'n', 'false', '0', 'non', 'não', 'hapana', '✗'].includes(v)) return ok(false);
  return bad(`"${text.trim()}" should be Yes or No`);
}

/** "250", "250 ZMW", "USD 60", "K 1,250.50": the amount and the currency written beside it, if any. */
export function readMoney(text: string, c: Conventions = {}): Read<{ amount: number; currency?: string }> {
  const m = /^\s*([^\d\s.,()-]{1,5})?\s*([-(]?[\d\s.,  ']*\d[\d.,)]*)\s*([^\d\s.,()-]{1,5})?\s*(?:\/-|\/=)?\s*$/.exec(text);
  if (!m || (m[1] && m[3])) return bad(`"${text.trim()}" is not an amount`);
  const n = readNumber(m[2]!, c);
  if (!n.ok) return bad(n.message.replace('is not a number', 'is not an amount'));
  if (n.value < 0) return bad(`"${text.trim()}" is below zero`);
  const currency = m[1] ?? m[3];
  return ok({ amount: n.value, ...(currency ? { currency } : {}) });
}

/** The currency a number's format shows: [$ZMW] #,##0.00 or "USD" 0.00 or [$€-407]. */
export function currencyOfFormat(format: string | undefined): string | undefined {
  if (!format) return undefined;
  const m = /\[\$([^\]-]+)(?:-[^\]]*)?\]|"\s*([A-Z]{3}|[$€£¥₹])\s*"|\\?([$€£¥₹])/.exec(format);
  return (m?.[1] ?? m?.[2] ?? m?.[3])?.trim() || undefined;
}

/** A cell as text, the way the sheet shows it: leading zeros its format adds, no decimals a whole number doesn't have. */
export function cellText(cell: SheetValue | undefined): string {
  if (!cell) return '';
  if (cell.t === 'n') {
    const n = cell.v as number;
    const zeros = cell.f && /^0{2,}$/.exec(cell.f);
    if (zeros && Number.isInteger(n)) return String(n).padStart(zeros[0].length, '0');
    return Number.isInteger(n) ? n.toFixed(0) : String(n);
  }
  if (cell.t === 'b') return cell.v ? 'Yes' : 'No';
  // A CSV we wrote puts ' in front of + - = @, so Excel doesn't take it for a formula.
  return String(cell.v).trim().replace(/^'(?=[=+\-@])/, '');
}

/** Digits Excel has already thrown away: it keeps fifteen. */
export const lostDigits = (cell: SheetValue) => cell.t === 'n' && Number.isInteger(cell.v as number) && Math.abs(cell.v as number) >= 1e15;
