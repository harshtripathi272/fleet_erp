import { columnLetter } from '../../../core/export/xlsx.js';
import type { ReadSheet, SheetRow } from '../../../core/export/readWorkbook.js';
import { cellText } from '../../../core/masters/importCells.js';
import { choiceWord, normal, type ImportColumn } from '../../../core/masters/importColumns.js';
import { distance } from '../../../core/masters/importPlan.js';
import { guideOf } from './guide.js';
import type { Header, Matching, SheetState } from './models.js';
import { EXAMPLE_MARK, HINT_MARK, MARK_HEADERS, NOTES_HEADER, SYSTEM_SHEETS } from './workbook.js';

/**
 * A sheet somebody made their own way: which kind of record it holds, which row has the column names, and which of our
 * fields each column is. What can be told is told; the person corrects the rest, and it is remembered.
 */

export interface Kind { master: string; label: string; singular: string; columns: ImportColumn[] }

/** "Reg. No. *" → "regno". */
const key = (text: string) => normal(text.replace(/\*\s*$/, ''));
const bare = (text: string) => key(text.replace(/\([^)]*\)/g, ''));
const text = (row: SheetRow, i: number) => cellText(row.cells[i]);
/** Every cell's text; an empty cell is an empty text. */
const textsOf = (row: SheetRow) => Array.from(row.cells, (c) => cellText(c));

interface Words { exact: Map<string, string>; loose: { word: string; path: string }[] }
const wordsFor = (kind: Kind): Words => {
  const exact = new Map<string, string>();
  const guide = guideOf(kind.master);
  const put = (word: string, path: string) => { const k = normal(word); if (k && !exact.has(k)) exact.set(k, path); };
  for (const c of kind.columns) put(c.label, c.path);
  for (const c of kind.columns) { for (const a of c.aliases ?? []) put(a, c.path); put(c.label.replace(/\([^)]*\)/g, ''), c.path); put(c.path, c.path); }
  for (const c of kind.columns) for (const s of guide?.synonyms[c.path] ?? []) put(s, c.path);
  return { exact, loose: [...exact].filter(([w]) => w.length >= 4).map(([word, path]) => ({ word, path })) };
};

const exactly = (words: Words, header: string) => words.exact.get(key(header)) ?? words.exact.get(bare(header));
/** A near miss ("Registraton number", "Truck registration number"), only when it points at one field. */
function nearly(words: Words, header: string): string | undefined {
  const k = bare(header);
  if (k.length < 4) return undefined;
  const room = k.length < 7 ? 1 : 2;
  const close = new Set(words.loose.filter((w) => Math.abs(w.word.length - k.length) <= room && distance(w.word, k, room) <= room).map((w) => w.path));
  if (close.size === 1) return [...close][0];
  if (close.size) return undefined;
  const inside = words.loose.filter((w) => w.word.length >= 5 && k.includes(w.word)).sort((a, b) => b.word.length - a.word.length);
  const best = inside.filter((w) => w.word.length === inside[0]?.word.length);
  return new Set(best.map((w) => w.path)).size === 1 ? best[0]!.path : undefined;
}

/** The row with the column names: the one, near the top, whose cells are most like column names. */
function headerRowOf(rows: SheetRow[], known: (text: string) => boolean): number {
  let best = { at: 0, score: -1 };
  rows.slice(0, 25).forEach((r, at) => {
    const cells = textsOf(r).filter(Boolean);
    const score = cells.filter(known).length * 10 + (cells.length > 1 ? Math.min(cells.length, 9) / 10 : 0) - at / 100;
    if (score > best.score) best = { at, score };
  });
  return best.at;
}

const called = (kind: Kind, name: string) => {
  const n = normal(name);
  const guide = guideOf(kind.master);
  return [guide?.sheet, kind.label, kind.singular, kind.master, ...(guide?.called ?? [])].some((w) => w && (normal(w) === n || normal(w) === n.replace(/\d+$/, '')));
};

/** What the sheet's own name says about every row: a sheet called "Suppliers" holds suppliers. */
function fromName(kind: Kind, name: string): Record<string, string> {
  if (kind.master !== 'parties') return {};
  const roles = kind.columns.find((c) => c.path === 'roles');
  const n = normal(name);
  const word: [RegExp, string][] = [[/supplier|vendor|creditor/, 'supplier'], [/hired|subcontract|transporter/, 'hired_transporter'], [/agent|clearing/, 'clearing_agent'], [/consignee|receiver/, 'consignee'], [/customer|client|debtor/, 'customer']];
  const hit = word.find(([re]) => re.test(n))?.[1];
  return hit && roles?.choices?.includes(hit) ? { roles: choiceWord(roles, hit) } : {};
}

export function readSheetShape(sheet: ReadSheet, kinds: Kind[], remembered: Map<string, Matching>, given?: { master?: string; headerRow?: number; only?: string }): SheetState {
  const state: SheetState = { name: sheet.name, master: '', headerRow: sheet.rows[0]?.row ?? 1, headers: [], fixed: {}, rows: 0, ours: false, notes: [] };
  if (SYSTEM_SHEETS.has(sheet.name.toLowerCase()) && !given?.master) return { ...state, skip: 'empty', ours: true };
  if (!sheet.rows.length) return { ...state, skip: 'empty' };
  const words = new Map(kinds.map((k) => [k.master, wordsFor(k)]));
  // Which kind, from the headers and the sheet's name together.
  let chosen: { kind: Kind; at: number; score: number } | undefined;
  for (const kind of kinds) {
    const want = given?.master ?? given?.only;
    if (want && kind.master !== want) continue;
    const w = words.get(kind.master)!;
    const memory = remembered.get(kind.master);
    const known = (t: string) => Boolean(exactly(w, t) || memory?.headers[key(t)]);
    const at = given?.headerRow ? Math.max(0, sheet.rows.findIndex((r) => r.row === given.headerRow)) : headerRowOf(sheet.rows, known);
    const row = sheet.rows[at]!;
    const found = new Set(textsOf(row).filter(Boolean).map((t) => exactly(w, t) ?? memory?.headers[key(t)]).filter(Boolean));
    const needed = kind.columns.filter((c) => c.required).filter((c) => found.has(c.path)).length;
    const score = found.size + needed + (called(kind, sheet.name) ? 5 : 0) + (memory?.sheets.includes(normal(sheet.name)) ? 5 : 0);
    if (!chosen || score > chosen.score) chosen = { kind, at, score };
  }
  if (!chosen) return { ...state, skip: 'unknown' };
  const sure = Boolean(given?.master ?? given?.only) || chosen.score >= 3;
  const { kind } = chosen;
  const row = sheet.rows[chosen.at]!;
  state.headerRow = row.row;
  if (sure) state.master = kind.master; else state.skip = 'unknown';
  const w = words.get(kind.master)!;
  const memory = remembered.get(kind.master);
  const taken = new Set<string>();
  const width = Math.max(...sheet.rows.slice(0, 200).map((r) => r.cells.length));
  const below = sheet.rows.slice(chosen.at + 1);
  const headers: Header[] = [];
  for (let i = 0; i < width; i++) {
    const t = text(row, i);
    const sample = [...new Set(below.slice(0, 60).map((r) => text(r, i)).filter(Boolean))].slice(0, 3).map((s) => s.slice(0, 60));
    if (!t && !sample.length) continue;
    if (i === 0 && MARK_HEADERS.has(t.toLowerCase())) { state.ours = true; continue; }
    headers.push({ index: i, text: t.slice(0, 120) || `Column ${columnLetter(i)} (no name)`, sample, path: '', how: 'none' });
  }
  const take = (h: Header, path: string | undefined, how: Header['how']) => {
    if (h.path || h.how === 'remembered' || !path || taken.has(path) || !kind.columns.some((c) => c.path === path)) return;
    h.path = path; h.how = how; taken.add(path);
  };
  if (sure) {
    for (const h of headers) {
      const before = memory?.headers[key(h.text)];
      if (before === '') h.how = 'remembered'; else take(h, before, 'remembered');
    }
    // The label itself first, so a synonym never takes a column that another header names exactly.
    for (const h of headers) take(h, kind.columns.find((c) => key(c.label) === key(h.text))?.path, 'same');
    for (const h of headers) take(h, exactly(w, h.text), 'same');
    // In our own workbook a column with another name is somebody's addition, not a misspelling.
    if (!state.ours || text(row, 0).toLowerCase() !== NOTES_HEADER.toLowerCase()) for (const h of headers) take(h, nearly(w, h.text), 'guess');
    // A whole name beside its parts is one too many.
    if (taken.has('$fullName') && taken.has('firstName') && taken.has('lastName')) for (const h of headers) if (h.path === '$fullName') { h.path = ''; h.how = 'none'; }
    const missing = (path: string) => !taken.has(path);
    state.fixed = Object.fromEntries(Object.entries({ ...fromName(kind, sheet.name), ...(memory?.sheets.includes(normal(sheet.name)) ? memory.fixed : {}) }).filter(([p]) => missing(p)));
  }
  state.headers = headers;
  const data = rowsOf(sheet, state);
  state.rows = data.rows.length;
  state.notes = data.notes;
  if (!state.rows) state.skip = 'empty';
  return state;
}

/** The rows to load: under the header, without the hint and example rows, a repeated header, and a total at the foot. */
export function rowsOf(sheet: ReadSheet, state: Pick<SheetState, 'headerRow' | 'master' | 'ours' | 'headers'>): { rows: SheetRow[]; notes: string[] } {
  const header = sheet.rows.find((r) => r.row === state.headerRow);
  const names = header ? textsOf(header).map(key) : [];
  const guide = guideOf(state.master);
  const example = new Set(Object.values(guide?.example ?? {}).map((v) => normal(typeof v === 'object' ? v.date : String(v))));
  const notes: string[] = [];
  let totals = 0;
  const rows = sheet.rows.filter((r) => {
    if (r.row <= state.headerRow) return false;
    const cells = textsOf(r);
    const mark = state.ours ? cells[0]!.toLowerCase() : '';
    const filled = cells.map((c, i) => ({ c, i })).filter(({ c, i }) => c && !(state.ours && i === 0));
    if (!filled.length) return false;
    if (mark === HINT_MARK.toLowerCase()) return false;
    // The example, unless somebody wrote their own record over it.
    const alike = filled.filter(({ c }) => example.has(normal(c))).length;
    if (mark === EXAMPLE_MARK.toLowerCase() && (!example.size || alike * 2 >= filled.length)) return false;
    if (mark === EXAMPLE_MARK.toLowerCase()) notes.push(`Row ${r.row} is marked as the example but holds something else, so it is read like the others.`);
    if (!mark && state.ours && alike >= 3 && alike === filled.length) return false;
    if (filled.length > 1 && filled.every(({ c, i }) => key(c) === names[i])) return false;
    if (/^(grand |sub ?)?totals?:?$/i.test(filled[0]!.c)) { totals += 1; return false; }
    return true;
  });
  if (totals) notes.push(totals === 1 ? 'A row with a total is left out.' : `${totals} rows with totals are left out.`);
  return { rows, notes };
}

/** What to remember from a matching the person has seen: each named column, and the ones left out. */
export const toRemember = (state: SheetState, before?: Matching): Matching => ({
  master: state.master,
  headers: { ...(before?.headers ?? {}), ...Object.fromEntries(state.headers.filter((h) => key(h.text) && !/\(no name\)$/.test(h.text)).map((h) => [key(h.text), h.path])) },
  fixed: state.fixed,
  sheets: [...new Set([...(before?.sheets ?? []), normal(state.name)])].slice(-20),
});
