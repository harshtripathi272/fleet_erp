import { columnLetter, workbook, type SheetCell, type SheetSpec, type Validation } from '../../../core/export/xlsx.js';
import type { ReadFile, SheetValue } from '../../../core/export/readWorkbook.js';
import { currencyOfFormat } from '../../../core/masters/importCells.js';
import { choiceWord, companyColumns, leftOutOfImport, type ImportColumn } from '../../../core/masters/importColumns.js';
import { RecordReader } from '../../../core/masters/importPlan.js';
import { shapeOf } from '../../../core/masters/importShape.js';
import { getMaster, getRefTarget } from '../../../core/masters/registry.js';
import type { MasterDefinition, Plain } from '../../../core/masters/types.js';
import { regional } from '../../../core/format/regional.js';
import { guideOf } from './guide.js';

/**
 * The workbook a company fills in: a first sheet that says how, then a sheet for each kind of record, in the order to
 * fill them. Each has the column names, a line on what to write, an example, and dropdowns. The first column is ours:
 * it marks the rows that are never loaded, and in a file of rows to fix it says what is wrong.
 */

export const HINT_MARK = 'What to write';
export const EXAMPLE_MARK = 'Example, not loaded';
export const NOTES_HEADER = 'Notes';
const FIX_HEADER = 'What to fix';
export const MARK_HEADERS = new Set([NOTES_HEADER.toLowerCase(), FIX_HEADER.toLowerCase()]);
const START = 'Start here';
const LISTS = 'Lists for the dropdowns';
export const SYSTEM_SHEETS = new Set([START.toLowerCase(), LISTS.toLowerCase()]);
const LAST_ROW = 5000;
const MAX_LIST = 2000;

export interface BookSheet { def: MasterDefinition; name: string; canSeeSensitive: boolean }
export interface BookOptions { company: string; baseCurrency?: string; baseCurrencyId?: string; filled: boolean }

/** A value that is one of the company's: its currency and its dialling code in the hints and examples. */
const localise = (text: string, options: BookOptions) => text.replace(/\bZMW\b/g, options.baseCurrency ?? 'ZMW').replace(/\+260\b/g, `+${String(regional().phoneCountryCode || '260').replace(/^\+/, '')}`);

const sensitiveColumn = (def: MasterDefinition, c: ImportColumn) => (def.sensitive ?? []).some((path) => path === c.path || path.startsWith(`${c.path}.`));
/** The columns to ask for, the usual ones first; those a company rarely needs only when it requires or has them. */
export async function bookColumns(sheet: BookSheet, used: (c: ImportColumn) => boolean = () => false): Promise<ImportColumn[] | null> {
  const guide = guideOf(sheet.def.key);
  const all = await companyColumns(sheet.def);
  const seen = all.filter((c) => sheet.canSeeSensitive || !sensitiveColumn(sheet.def, c));
  // A contract without its prices can't be filled in or corrected.
  if (all.some((c) => c.required && !seen.includes(c))) return null;
  const rare = new Set(guide?.rare ?? ['validFrom', 'validTo', 'branchIds', 'tags', 'status']);
  const order = new Map((guide?.first ?? []).map((p, i) => [p, i]));
  const rank = (c: ImportColumn) => order.get(c.path) ?? (c.path.startsWith('custom.') ? 500 : 1000);
  return seen.filter((c) => !rare.has(c.path) || c.required || used(c)).map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(({ c }) => c);
}

export const hintOf = (master: string, c: ImportColumn) => guideOf(master)?.hints[c.path] ?? c.hint ?? ({
  number: 'A number.', boolean: 'Yes or no.', date: 'A day, like 31/12/2026.', money: 'An amount, like 1500 or 60 USD.', phone: 'With the country code.', list: c.of === 'choice' || c.of === 'ref' ? 'Put ; between several.' : 'Put ; between several.', choice: 'Choose from the list.',
  ref: `The name or code of the ${(getRefTarget(c.target ?? '')?.label ?? 'record').toLowerCase()}.`, text: '',
} as Record<string, string>)[c.kind] ?? '';

function exampleOf(c: ImportColumn, master: string, options: BookOptions): SheetCell {
  const guide = guideOf(master);
  const given = guide?.example[c.path];
  if (given !== undefined) return typeof given === 'object' ? { v: given, s: 'exampleDate' } : { v: typeof given === 'string' ? localise(given, options) : given, s: 'example' };
  if (guide && !c.path.startsWith('custom.')) return { v: '', s: 'example' };
  if (c.kind === 'date') return { v: { date: '2026-12-31' }, s: 'exampleDate' };
  const v = c.kind === 'choice' || (c.kind === 'list' && c.choices) ? choiceWord(c, c.choices![0] ?? '') : c.kind === 'boolean' ? 'Yes' : c.kind === 'number' ? 10 : '';
  return { v, s: 'example' };
}

/** A record's value as its cell. Money in the company's own currency is a plain number, so it can be added up. */
function cellOf(c: ImportColumn, v: unknown, reader: RecordReader, nameOf: (target: string, id: string) => string, currencyId?: string): SheetCell {
  if (v === undefined || v === null || v === '') return null;
  if (c.kind === 'date') return { date: String(v) };
  if (c.kind === 'number') return Number(v);
  if (c.kind === 'money') {
    const m = v as { amountMinor: number; currencyId: string };
    const cur = reader.currency(m.currencyId);
    const amount = m.amountMinor / 10 ** (cur?.minorUnits ?? 2);
    return m.currencyId === currencyId ? amount : `${amount} ${cur?.code ?? ''}`.trim();
  }
  if (c.kind === 'ref') return nameOf(c.target!, String(v));
  if (c.kind === 'list' && c.of === 'ref') return (v as string[]).map((id) => nameOf(c.target!, id)).join('; ');
  return reader.show(c, v as never);
}

const heading = (text: string): SheetCell => ({ v: text, s: 'heading' });
const body = (text: string): SheetCell => ({ v: text, s: 'body' });

function startSheet(sheets: { name: string; about: string; records: number }[], options: BookOptions, leftOut: string[]): SheetSpec {
  const rows: SheetCell[][] = [
    [{ v: `${options.company}: company data`, s: 'title' }],
    [body(options.filled ? 'This workbook holds what is in the app today. Correct what is wrong, add what is missing, and send it back.' : 'Fill in this workbook and your company is ready to work. Nothing is saved until you have seen what it would do.')],
    [],
    [heading('How to fill it in')],
    [body('1. Work through the sheets from left to right. Later sheets use the names you wrote on earlier ones.')],
    [body('2. One row for each customer, truck, driver and so on. Start under the grey example row. The example is never loaded.')],
    [body('3. Dark green columns must be filled in. Light green ones can stay empty; you can add those details any time.')],
    [body('4. Under each column name is a line on what to write. Many cells have a list to choose from: click the cell, then the arrow.')],
    [body('5. Leave out any sheet you don\'t need. You don\'t have to finish in one go: send what you have, and the rest later.')],
    [],
    [heading('Sending it')],
    [body('Save the file, then in the app open Masters, Company data, and choose it. You will see every row: new, changed, unchanged, or with a problem and how to fix it. Then you decide whether to load it.')],
    [body('Sending the same file twice does no harm: what is already there is not added again.')],
    [],
    [heading('Good to know')],
    [body(`Dates: ${regional().dateFormat === 'MM/DD/YYYY' ? 'month/day/year' : regional().dateFormat === 'YYYY-MM-DD' ? 'year-month-day' : 'day/month/year'}, or any real Excel date.`)],
    [body(localise(`Money: just the number means ${options.baseCurrency ?? 'your own currency'}. For another currency write it too, like 60 USD.`, options))],
    [body('Several values in one cell: put ; between them.')],
    [body('To empty something that is already in the app, write (clear) in its cell. An empty cell changes nothing.')],
    ...(leftOut.length ? [[body(`Files can't go in a spreadsheet. Add these on each record afterwards: ${leftOut.join(', ')}.`)]] : []),
    [],
    [heading('The sheets'), heading('What goes on it'), heading('In the app now')],
    ...sheets.map((s): SheetCell[] => [{ v: s.name, s: 'body' }, body(s.about), { v: s.records, s: 'body' }]),
  ];
  // The long lines sit in the first column, so it is wide; the list of sheets uses the same one.
  const long = (cell?: SheetCell) => (cell && typeof cell === 'object' && 'v' in cell && typeof cell.v === 'string' ? cell.v.length : 0);
  const heights = Object.fromEntries(rows.map((r, i) => [i + 1, Math.max(Math.ceil(long(r[0]) / 88), Math.ceil(long(r[1]) / 78)) * 15 + 3]).filter(([, h]) => (h as number) > 18)) as Record<number, number>;
  return { name: START, rows, columns: [{ width: 92 }, { width: 80 }, { width: 16 }], heights };
}

export async function buildWorkbook(list: BookSheet[], options: BookOptions): Promise<Buffer> {
  const reader = new RecordReader();
  await reader.learnCurrencies();
  const lists: { title: string; values: string[] }[] = [];
  const listAt = (title: string, values: string[]) => {
    if (!values.length) return undefined;
    let at = lists.findIndex((l) => l.title === title);
    if (at < 0) { lists.push({ title, values: values.slice(0, MAX_LIST) }); at = lists.length - 1; }
    const letter = columnLetter(at);
    return `'${LISTS}'!$${letter}$2:$${letter}$${lists[at]!.values.length + 1}`;
  };
  // The names of every record a column can point at; one shared by two records goes by its code instead.
  const names = new Map<string, { list: string[]; byId: Map<string, string> }>();
  const namesOf = async (target: string) => {
    if (names.has(target)) return names.get(target)!;
    const t = getRefTarget(target)!;
    const docs = t.model.schema.path(t.titleField)?.instance === 'String' ? await t.model.find({ ...(t.statusField ? { status: { $ne: 'archived' } } : {}) }).select([t.titleField, 'code', 'status'].join(' ')).lean<Plain[]>() : [];
    const title = (d: Plain) => String(d[t.titleField] ?? d.code ?? '');
    const times = new Map<string, number>();
    for (const d of docs) times.set(title(d).toLowerCase(), (times.get(title(d).toLowerCase()) ?? 0) + 1);
    const shown = (d: Plain) => (times.get(title(d).toLowerCase())! > 1 && d.code ? String(d.code) : title(d));
    const found = { list: docs.filter((d) => d.status !== 'inactive').map(shown).filter(Boolean).sort((a, b) => a.localeCompare(b)), byId: new Map(docs.map((d) => [String(d._id), shown(d)])) };
    names.set(target, found);
    return found;
  };

  const sheets: SheetSpec[] = [];
  const about: { name: string; about: string; records: number }[] = [];
  const leftOut: string[] = [];
  for (const sheet of list) {
    const { def } = sheet;
    const shape = shapeOf(def.key);
    const records = options.filled ? await def.model.find({ status: { $ne: 'archived' } }).sort(def.model.schema.path('code') ? 'code' : '_id').lean<Plain[]>() : [];
    const every = await companyColumns(def);
    await reader.prepare(def, every, records);
    const rows: Record<string, unknown>[] = [];
    for (const r of records) {
      const lines = shape?.lines ? ((r[shape.lines.field] ?? []) as Plain[]) : [undefined];
      for (const l of lines.length ? lines : [undefined]) rows.push(await reader.values(def, every, r, l));
    }
    const columns = await bookColumns(sheet, (c) => !c.path.startsWith('$full') && rows.some((r) => r[c.path] !== undefined && !(c.path === 'status' && r[c.path] === 'active')));
    if (!columns) continue;
    const refs = new Map<string, Awaited<ReturnType<typeof namesOf>>>();
    for (const c of columns) if (c.target) refs.set(c.target, await namesOf(c.target));
    const nameOf = (target: string, id: string) => refs.get(target)?.byId.get(id) ?? reader.show({ path: '', label: '', kind: 'ref', required: false, target }, id);
    const validations: Validation[] = [];
    for (const [i, c] of columns.entries()) {
      let at: string | undefined;
      if (c.choices) at = listAt(`${def.key} ${c.path}`, c.choices.map((v) => choiceWord(c, v)));
      else if (c.kind === 'boolean') at = listAt('Yes or no', ['Yes', 'No']);
      else if (c.target) {
        const here = list.find((s) => s.def.key === c.target);
        const title = here && await titleColumn(here);
        const known = refs.get(c.target)!.list;
        // Names the person is about to write on another sheet, when the app has none to offer.
        at = title && (options.filled || !known.length) ? `'${here!.name}'!$${title}$4:$${title}$${LAST_ROW}` : listAt(c.target, known);
      }
      validations.push({ column: i + 1, from: 4, to: LAST_ROW, list: at, title: c.label, note: localise(hintOf(def.key, c), options) });
    }
    const cellStyle = (c: ImportColumn) => (c.kind === 'date' ? 'date' as const : c.kind === 'number' || c.kind === 'money' ? undefined : 'text' as const);
    const head: SheetCell[] = [{ v: NOTES_HEADER, s: 'header' }, ...columns.map((c): SheetCell => ({ v: `${c.label}${c.required ? ' *' : ''}`, s: c.required ? 'required' : 'header' }))];
    const hints: SheetCell[] = [{ v: HINT_MARK, s: 'hint' }, ...columns.map((c): SheetCell => ({ v: localise(hintOf(def.key, c), options), s: 'hint' }))];
    const example: SheetCell[] = [{ v: EXAMPLE_MARK, s: 'example' }, ...columns.map((c) => exampleOf(c, def.key, options))];
    const currency = (r: Record<string, unknown>) => (shape?.currencyFrom && typeof r[shape.currencyFrom] === 'string' ? r[shape.currencyFrom] as string : options.baseCurrencyId);
    const data = rows.map((r): SheetCell[] => [null, ...columns.map((c) => {
      const v = cellOf(c, r[c.path], reader, nameOf, currency(r));
      return typeof v === 'string' ? { v, s: 'text' as const } : v;
    })]);
    sheets.push({
      name: sheet.name, rows: [head, hints, example, ...data], freeze: { rows: 3, columns: 2 }, heights: { 1: 32, 2: 78, 3: 18 }, validations,
      columns: [{ width: 19 }, ...columns.map((c) => ({ width: Math.min(34, Math.max(16, c.label.length + 4, c.kind === 'ref' || c.kind === 'list' ? 24 : 0)), style: cellStyle(c) }))],
    });
    about.push({ name: sheet.name, about: guideOf(def.key)?.about ?? def.description ?? '', records: await def.model.countDocuments({ status: { $ne: 'archived' } }) });
    leftOut.push(...(await leftOutOfImport(def)).map((f) => f.label));
  }
  const longest = Math.max(0, ...lists.map((l) => l.values.length));
  const listSheet: SheetSpec = { name: LISTS, hidden: true, rows: [lists.map((l) => l.title), ...Array.from({ length: longest }, (_, i) => lists.map((l) => l.values[i] ?? null))] };
  return workbook([startSheet(about, options, [...new Set(leftOut)]), ...sheets, ...(lists.length ? [listSheet] : [])], { dateFormat: regional().dateFormat });
}

/** The letter of the column another sheet's records are known by, when people write it themselves. */
async function titleColumn(sheet: BookSheet): Promise<string | undefined> {
  const columns = await bookColumns(sheet);
  const at = columns?.findIndex((c) => c.path === (sheet.def.titleField ?? 'name') && !c.made) ?? -1;
  return at < 0 ? undefined : columnLetter(at + 1);
}

/** One value of somebody's file, written back as it was. */
function again(v: SheetValue | undefined): SheetCell {
  if (!v) return null;
  if (v.t === 'd') return { date: String(v.v).slice(0, 10) };
  if (v.t === 'n') {
    const currency = currencyOfFormat(v.f);
    if (currency) return `${v.v} ${currency}`;
    if (v.f?.includes('%')) return `${Math.round(Number(v.v) * 1e8) / 1e6}%`;
    return Number(v.v);
  }
  return v.t === 'b' ? (v.v ? 'Yes' : 'No') : { v: String(v.v), s: 'text' };
}

export interface RowToFix { row: number; reasons: string[]; columns: number[] }
/** The rows with problems as a workbook of their own: their own columns, and beside each row what to fix. */
export function problemsWorkbook(file: ReadFile, sheets: { name: string; headerRow: number; ours: boolean; rows: RowToFix[] }[]): Buffer {
  const out: SheetSpec[] = [];
  for (const s of sheets) {
    const read = file.sheets.find((x) => x.name === s.name);
    const header = read?.rows.find((r) => r.row === s.headerRow);
    if (!read || !header || !s.rows.length) continue;
    const from = s.ours ? 1 : 0;
    const width = Math.max(...read.rows.map((r) => r.cells.length));
    const columns = Array.from({ length: width - from }, (_, i) => i + from);
    const rows: SheetCell[][] = [[{ v: FIX_HEADER, s: 'required' }, ...columns.map((i): SheetCell => ({ v: header.cells[i] ? String(header.cells[i]!.v) : '', s: 'header' }))]];
    for (const r of s.rows) {
      const source = read.rows.find((x) => x.row === r.row);
      if (!source) continue;
      rows.push([{ v: r.reasons.join('\n'), s: 'problem' }, ...columns.map((i): SheetCell => {
        const cell = again(source.cells[i]);
        if (!r.columns.includes(i)) return cell;
        return cell && typeof cell === 'object' && 'date' in cell ? cell : { v: cell && typeof cell === 'object' && 'v' in cell ? cell.v as string : cell as string, s: 'problem' };
      })]);
    }
    out.push({ name: s.name, rows, freeze: { rows: 1, columns: 1 }, columns: [{ width: 60 }, ...columns.map(() => ({ width: 20 }))], heights: { 1: 32 } });
  }
  return workbook(out, { dateFormat: regional().dateFormat });
}
