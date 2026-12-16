import { Types } from 'mongoose';
import { z } from 'zod';
import { columnLetter } from '../export/xlsx.js';
import type { SheetRow, SheetValue } from '../export/readWorkbook.js';
import { date as showDate } from '../format/regional.js';
import { limitOn } from '../tenancy/controls.js';
import { comparable } from './audit.js';
import { validateDynamicValues, type DynamicField } from './dynamicFields.js';
import { cellText, conventionsOf, currencyOfFormat, dateOrderOf, lostDigits, readDate, readMoney, readNumber, readPhone, readYesNo, type Conventions, type DateOrder } from './importCells.js';
import { choiceList, choiceWord, companyColumns, pickChoice, type ImportColumn } from './importColumns.js';
import { shapeOf, type CellData, type ImportShape, type RowData, type ShapeTools } from './importShape.js';
import { fullLabel } from './labels.js';
import { applyDefaults, assertCompanyRules } from './layout.js';
import { valuesAt } from './references.js';
import { getMaster, getRefTarget, refsOf } from './registry.js';
import * as MasterService from './service.js';
import type { MasterContext, MasterDefinition, Plain } from './types.js';

/**
 * Working out what a spreadsheet would do before it does it. Every row becomes a planned record: new, changing one the
 * app has (and what changes), the same as it is, or with a problem in plain words that names the cell. Rows may refer
 * to records by code or name, including ones on other sheets of the same file. Each row passes the same checks as the
 * screens (the schema, the company's rules, the master's own rules, unique values, plan limits), without saving.
 * `carryOut` then loads the plan through the ordinary create and update, parents first.
 */

export interface PlanSheet {
  sheet: string;
  master: string;
  /** Which column of the sheet fills which field. */
  columns: { index: number; path: string }[];
  /** Values that hold for every row, for a field the sheet has no column for. */
  fixed?: Record<string, string>;
  rows: SheetRow[];
}
export interface Access { create: boolean; update: boolean; sensitive: boolean }
export interface PlanOptions {
  access: (master: string) => Access;
  baseCurrencyId?: string;
  /** The company's own country, for a tax or identity number with none beside it. */
  countryId?: string;
  separator?: string;
  /** Masters whose records come later (another file): a name not found among them is not a problem. */
  waits?: Set<string>;
  /** Add the names simple lists lack (a make, a product group). Off, such a name is a problem. */
  addNames?: boolean;
  /** The workbook's sheet for a master, to say where a missing record is added. */
  sheetFor?: (master: string) => string | undefined;
}

export type RowStatus = 'new' | 'change' | 'same' | 'problem';
export interface Problem { path?: string; column: string; cell?: string; message: string }
export interface Change { column: string; from: string; to: string }
export interface PlannedRow { sheet: string; master: string; row: number; title: string; status: RowStatus; problems: Problem[]; changes: Change[]; waiting?: boolean; record: PlannedRecord }
export interface PlannedRecord {
  master: string;
  /** The record it changes, or an id that stands for it until it is saved. */
  id: string;
  existing?: Plain;
  title: string;
  code?: string;
  /** What goes to create or update, before its checks run once more. */
  input?: Plain;
  rows: PlannedRow[];
  /** The record as it would be, for the rows that refer to it. */
  candidate?: Plain;
  savedId?: string;
}
export interface Plan { rows: PlannedRow[]; records: PlannedRecord[]; names: { master: string; label: string; names: string[] }[] }

/** A cell that says so empties the field; an empty cell changes nothing. */
export const CLEAR = '(clear)';
/** Lists that take a new name from the file: nothing else needs to be known about the name. */
const ADDABLE = new Set(['vehicle-makes', 'vehicle-models', 'product-groups', 'order-sources', 'provinces']);
const EMPTY = 'Empty, but it is needed';
const isClear = (s: string) => s.trim().toLowerCase() === CLEAR;

const fold = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const lower = (s: string) => `${s.charAt(0).toLowerCase()}${s.slice(1)}`;
const idText = (v: unknown) => (v instanceof Types.ObjectId ? v.toHexString() : String(v));
const COLLATION = { locale: 'en', strength: 2 } as const;
/** Their rules write to other records (an odometer, a service), so they run only when the row is loaded. */
const RULES_WRITE = new Set(['work-orders']);
const get = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((at, k) => (at && typeof at === 'object' ? (at as Plain)[k] : undefined), o);
const setPath = (o: Plain, path: string, value: unknown) => {
  const parts = path.split('.');
  let at = o;
  for (const p of parts.slice(0, -1)) at = (at[p] && typeof at[p] === 'object' ? at[p] : (at[p] = {})) as Plain;
  at[parts.at(-1)!] = value;
};
const pause = () => new Promise((r) => { setImmediate(r); });

/* ---------- Names of records, in the app and in the file ---------- */

interface Known { id: string; title: string; code?: string; status?: string; roles?: string[]; doc?: Plain; planned?: PlannedRecord }

class Names {
  private byTarget = new Map<string, Map<string, Known[]>>();
  private asked = new Map<string, Set<string>>();
  private plannedBy = new Map<string, Map<string, PlannedRecord[]>>();
  private byId = new Map<string, Known>();
  private allNames = new Map<string, string[]>();
  /** Names the file adds to a simple list, by name: two makes can each have a model called the same. */
  added = new Map<string, Map<string, PlannedRecord[]>>();
  addedTo(target: string) { return [...(this.added.get(target)?.values() ?? [])].flat(); }

  private keysOf(target: string) { return shapeOf(target)?.keys ?? []; }

  /** Reads every record these texts could mean in one go, rather than one query a cell. */
  async learn(target: string, texts: Iterable<string>) {
    const t = getRefTarget(target);
    if (!t) return;
    const seen = this.asked.get(target) ?? this.asked.set(target, new Set()).get(target)!;
    const wanted = [...new Set([...texts].map((x) => x.trim()).filter((x) => x && !seen.has(fold(x))))];
    if (!wanted.length) return;
    for (const w of wanted) seen.add(fold(w));
    const has = (path: string) => Boolean(t.model.schema.path(path));
    const fields = [...new Set([t.titleField, 'code', 'symbol', 'iso3', 'email', 'tradingName', ...this.keysOf(target).map((k) => k.field)])].filter(has);
    for (let i = 0; i < wanted.length; i += 500) {
      const part = wanted.slice(i, i + 500);
      const or: Plain[] = fields.filter((f) => !this.keysOf(target).some((k) => k.field === f && k.key)).map((f) => ({ [f]: { $in: part } }));
      for (const k of this.keysOf(target)) if (k.key && has(k.field)) or.push({ [k.field]: { $in: part.map(k.key).filter(Boolean) } });
      const ids = part.filter((x) => /^[0-9a-f]{24}$/i.test(x));
      if (ids.length) or.push({ _id: { $in: ids } });
      // A title that is a number (an exchange rate) can't be looked up by text.
      const docs = await t.model.find({ $or: or.filter((o) => Object.keys(o).every((f) => f === '_id' || t.model.schema.path(f)?.instance === 'String')) }).collation(COLLATION).lean<Plain[]>();
      for (const d of docs) this.put(target, d, fields);
    }
  }

  private put(target: string, d: Plain, fields: string[]) {
    const t = getRefTarget(target)!;
    const id = idText(d._id);
    const known: Known = this.byId.get(`${target}:${id}`) ?? { id, title: String(d[t.titleField] ?? d.code ?? ''), code: d.code === undefined ? undefined : String(d.code), status: d.status as string | undefined, roles: d.roles as string[] | undefined, doc: d };
    this.byId.set(`${target}:${id}`, known);
    const index = this.byTarget.get(target) ?? this.byTarget.set(target, new Map()).get(target)!;
    for (const text of [id, ...fields.map((f) => get(d, f)).filter((v) => typeof v === 'string')] as string[]) {
      const at = fold(text);
      const list = index.get(at) ?? index.set(at, []).get(at)!;
      if (!list.includes(known)) list.push(known);
    }
  }

  /** The records these ids are, so a value already saved can be shown by name. */
  async learnIds(target: string, ids: Iterable<string>) {
    const t = getRefTarget(target);
    const missing = [...new Set(ids)].filter((id) => /^[0-9a-f]{24}$/i.test(id) && !this.byId.has(`${target}:${id}`));
    if (!t || !missing.length) return;
    for (let i = 0; i < missing.length; i += 1000) {
      for (const d of await t.model.find({ _id: { $in: missing.slice(i, i + 1000) } }).lean<Plain[]>()) this.put(target, d, []);
    }
  }

  name(target: string, id: string) { return this.byId.get(`${target}:${id}`)?.title ?? this.plannedName(target, id) ?? 'A removed record'; }
  code(target: string, id: string) { return this.byId.get(`${target}:${id}`)?.code; }
  private plannedName(target: string, id: string) { for (const l of this.plannedBy.get(target)?.values() ?? []) for (const r of l) if (r.id === id) return r.title; return undefined; }

  plan(record: PlannedRecord, texts: (string | undefined)[]) {
    const index = this.plannedBy.get(record.master) ?? this.plannedBy.set(record.master, new Map()).get(record.master)!;
    for (const text of texts) {
      if (!text) continue;
      const list = index.get(fold(text)) ?? index.set(fold(text), []).get(fold(text))!;
      if (!list.includes(record)) list.push(record);
    }
  }

  /** Everything the text could be: this file's records first (they may change the app's), then the app's. */
  candidates(target: string, text: string): Known[] {
    const at = fold(text);
    const keys = this.keysOf(target).map((k) => (k.key ? fold(k.key(text)) : at));
    const planned = [at, ...keys].flatMap((k) => this.plannedBy.get(target)?.get(k) ?? []).concat(this.added.get(target)?.get(at) ?? []);
    const stored = [at, ...keys].flatMap((k) => this.byTarget.get(target)?.get(k) ?? []);
    const out: Known[] = [];
    for (const p of new Set(planned)) out.push({ id: p.id, title: p.title, code: p.code, status: (p.candidate?.status as string) ?? 'active', roles: p.candidate?.roles as string[] | undefined, doc: p.candidate, planned: p });
    for (const k of new Set(stored)) if (!out.some((o) => o.id === k.id)) out.push(k);
    // Its code or plate names exactly one; a name can be shared.
    const exact = out.filter((o) => o.code !== undefined && fold(o.code) === at);
    return exact.length ? exact : out;
  }

  /** The closest name there is, for "Did you mean…?". */
  async closest(target: string, text: string, starts = true): Promise<string | undefined> {
    if (!this.allNames.has(target)) {
      const t = getRefTarget(target)!;
      const rows = t.model.schema.path(t.titleField)?.instance === 'String' ? await t.model.find({ status: 'active' }).select(t.titleField).limit(3000).lean<Plain[]>() : [];
      this.allNames.set(target, rows.map((r) => String(r[t.titleField] ?? '')));
    }
    const names = [...this.allNames.get(target)!, ...[...(this.plannedBy.get(target)?.values() ?? [])].flat().map((r) => r.title)];
    const at = fold(text);
    const room = at.length < 4 ? 0 : at.length < 8 ? 1 : 2;
    // R450 and R460 are two models, not a slip of the finger.
    const digits = (s: string) => s.replace(/\D/g, '');
    let best: { name: string; d: number } | undefined;
    for (const name of names) {
      if (!name || Math.abs(name.length - at.length) > room || digits(name) !== digits(at)) continue;
      const d = distance(at, fold(name), room);
      if (d <= room && (!best || d < best.d)) best = { name, d };
    }
    if (best || !starts || at.length < 4) return best?.name;
    // "Prime mover" for "Prime mover (horse)", when only one starts so.
    const longer = [...new Set(names.filter((name) => fold(name).startsWith(at)))];
    return longer.length === 1 ? longer[0] : undefined;
  }
}

/** How many letters differ, giving up past `max`. */
export function distance(a: string, b: string, max = 3): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
    if (Math.min(...row) > max) return max + 1;
  }
  return row[b.length]!;
}

/* ---------- Values: read from a record, shown to a person, compared ---------- */

/** A record's value for a flat column, in the form cells are read into. */
export function valueIn(c: ImportColumn, record: Plain): CellData | undefined {
  const v = get(record, c.path);
  if (v === undefined || v === null || v === '') return undefined;
  if (c.kind === 'date') return (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);
  if (c.kind === 'money') { const m = v as Plain; return { amountMinor: Number(m.amountMinor), currencyId: idText(m.currencyId) }; }
  if (c.kind === 'list') return Array.isArray(v) && v.length ? v.map(idText) : undefined;
  if (c.kind === 'ref') return idText(v);
  return v as CellData;
}
const same = (a: unknown, b: unknown) => JSON.stringify(normalise(a)) === JSON.stringify(normalise(b));
const normalise = (v: unknown): unknown => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? null : Array.isArray(v) ? [...v].sort() : typeof v === 'object' ? [(v as Plain).amountMinor, (v as Plain).currencyId] : v);

/** Reads whole records back as the columns show them: for comparing, and for a workbook filled with the company's data. */
export class RecordReader {
  private currencies = new Map<string, { code: string; minorUnits: number }>();
  constructor(private names: Names = new Names()) {}

  tools(): ShapeTools {
    return {
      find: async () => null, peek: async () => null, problem: () => undefined,
      record: async (target, id) => this.names.candidates(target, id)[0]?.doc,
    };
  }

  /** Looks up every record and currency these records point at, once. */
  async prepare(def: MasterDefinition, columns: ImportColumn[], records: Plain[]) {
    const byTarget = new Map<string, Set<string>>();
    for (const ref of refsOf(def)) {
      const set = byTarget.get(ref.target) ?? byTarget.set(ref.target, new Set()).get(ref.target)!;
      for (const r of records) for (const v of valuesAt(r, ref.path)) set.add(idText(v));
    }
    for (const c of columns) if (c.target && c.path.startsWith('custom.')) for (const r of records) { const v = get(r, c.path); if (v) (byTarget.get(c.target) ?? byTarget.set(c.target, new Set()).get(c.target)!).add(idText(v)); }
    for (const [target, ids] of byTarget) await this.names.learnIds(target, ids);
    await this.learnCurrencies();
  }

  async learnCurrencies() {
    if (this.currencies.size) return;
    for (const d of await getRefTarget('currencies')?.model.find().select('code minorUnits').lean<Plain[]>() ?? []) this.currencies.set(idText(d._id), { code: String(d.code), minorUnits: Number(d.minorUnits ?? 2) });
  }

  async values(def: MasterDefinition, columns: ImportColumn[], record: Plain, line?: Plain): Promise<RowData> {
    const shape = shapeOf(def.key);
    const made = shape?.read ? await shape.read(record, this.tools()) : {};
    return Object.fromEntries(columns.map((c) => [c.path, c.path.startsWith('$') ? made[c.path] : c.line && shape?.lines ? line && valueIn({ ...c, path: c.path.slice(shape.lines.field.length + 1) }, line) : valueIn(c, record)]));
  }

  currency(id: string) { return this.currencies.get(id); }

  /** The value as a sheet or a screen shows it. */
  show(c: ImportColumn, v: CellData | null | undefined): string {
    if (v === undefined || v === null || v === '') return '';
    switch (c.kind) {
      case 'boolean': return v ? 'Yes' : 'No';
      case 'date': return showDate(`${String(v)}T12:00:00Z`);
      case 'choice': return choiceWord(c, String(v));
      case 'ref': return this.names.name(c.target!, String(v));
      case 'list': return (v as string[]).map((x) => (c.of === 'ref' ? this.names.name(c.target!, x) : c.of === 'choice' ? choiceWord(c, x) : x)).join('; ');
      case 'money': { const m = v as { amountMinor: number; currencyId: string }; const cur = this.currencies.get(m.currencyId); return `${(m.amountMinor / 10 ** (cur?.minorUnits ?? 2)).toLocaleString('en', { maximumFractionDigits: cur?.minorUnits ?? 2 })} ${cur?.code ?? ''}`.trim(); }
      case 'number': return String(v);
      default: return String(v);
    }
  }
}

/* ---------- The plan ---------- */

interface Draft {
  sheet: PlanSheet;
  line: number;
  /** `soft`: worked out, for a field the record has nothing in yet. */
  texts: Map<string, { text: string; cell?: SheetValue; at?: string; soft?: boolean }>;
  row: PlannedRow;
  /** For a record spread over several rows: which of its entries this row is. */
  lineAt?: number;
  /** Cells naming a record that comes in later (`waits`): not there yet, and not empty either. */
  later?: Set<string>;
}
interface SheetPlan { input: PlanSheet; def: MasterDefinition; shape?: ImportShape; columns: ImportColumn[]; byPath: Map<string, ImportColumn>; order: DateOrderBy; access: Access; drafts: Draft[]; records: PlannedRecord[]; fields: DynamicField[] }
type DateOrderBy = Map<string, DateOrder>;

/** Masters in the order they load: what a sheet's rows point at goes first. */
export function inLoadOrder(masters: string[]): string[] {
  const set = new Set(masters);
  const out: string[] = [];
  const visiting = new Set<string>();
  const visit = (m: string) => {
    if (out.includes(m) || visiting.has(m)) return;
    visiting.add(m);
    const def = getMaster(m);
    const shape = shapeOf(m);
    const fields = new Set(def ? Object.keys((def.createSchema as z.ZodObject).shape) : []);
    const targets = [...(def ? refsOf(def).filter((r) => !r.usageOnly && fields.has(r.path.split('.')[0]!)).map((r) => r.target) : []), ...(shape?.columns ?? []).flatMap((c) => (c.target ? [c.target] : []))];
    for (const t of targets) if (set.has(t) && t !== m) visit(t);
    visiting.delete(m);
    out.push(m);
  };
  for (const m of set) visit(m);
  return out;
}

/** A field problem from the schema, in plain words. */
function plainIssue(issue: z.core.$ZodIssue): string {
  const i = issue as z.core.$ZodIssue & { input?: unknown; origin?: string; maximum?: number; minimum?: number; inclusive?: boolean };
  if (i.code === 'invalid_type' && i.input === undefined) return EMPTY;
  if (i.code === 'too_big' && /^Too big/.test(i.message)) return i.origin === 'string' ? `Too long: at most ${i.maximum} characters` : i.origin === 'array' ? `At most ${i.maximum} values` : `Too large: the most is ${Number(i.maximum).toLocaleString('en')}`;
  if (i.code === 'too_small' && /^Too small/.test(i.message)) return i.origin === 'string' ? (Number(i.minimum) <= 1 ? EMPTY : `Too short: at least ${i.minimum} characters`) : i.origin === 'array' ? EMPTY : i.inclusive === false ? `Must be more than ${i.minimum}` : `Too small: the least is ${Number(i.minimum).toLocaleString('en')}`;
  if (i.code === 'invalid_type') return i.expected === 'int' ? 'Write a whole number' : i.message;
  return i.message;
}

export async function planImport(sheets: PlanSheet[], options: PlanOptions): Promise<Plan> {
  return new Planner(sheets, options).run();
}

class Planner {
  private names = new Names();
  private reader = new RecordReader(this.names);
  private conventions: Conventions = {};
  private plans: SheetPlan[] = [];

  constructor(private sheets: PlanSheet[], private options: PlanOptions) {}

  async run(): Promise<Plan> {
    await this.reader.learnCurrencies();
    const order = inLoadOrder(this.sheets.map((s) => s.master));
    for (const input of [...this.sheets].sort((a, b) => order.indexOf(a.master) - order.indexOf(b.master))) {
      const def = getMaster(input.master)!;
      const columns = await companyColumns(def);
      this.plans.push({ input, def, shape: shapeOf(def.key), columns, byPath: new Map(columns.map((c) => [c.path, c])), order: new Map(), access: this.options.access(def.key), drafts: [], records: [], fields: def.customFields === false ? [] : await MasterService.companyFieldsOf(def.key) });
    }
    const written: string[] = [];
    for (const p of this.plans) this.draft(p, written);
    this.conventions = conventionsOf(written, this.options.separator);
    for (const p of this.plans) await this.match(p);
    for (const p of this.plans) await this.lookUp(p);
    for (const p of this.plans) { await this.work(p); await this.unique(p); await this.limit(p); }
    return {
      rows: this.plans.flatMap((p) => p.drafts.map((d) => d.row)),
      // A make before its models, whichever a row named first.
      records: [...inLoadOrder([...this.names.added.keys()]).flatMap((m) => [...this.names.addedTo(m)]), ...this.plans.flatMap((p) => p.records)],
      names: [...this.names.added.keys()].map((master) => ({ master, label: getMaster(master)!.label, names: this.names.addedTo(master).map((r) => r.title) })),
    };
  }

  /** Each sheet row as texts by field. */
  private draft(p: SheetPlan, written: string[]) {
    const { input } = p;
    const dates = new Map<string, string[]>();
    let above: Draft | undefined;
    for (const r of input.rows) {
      const texts: Draft['texts'] = new Map();
      for (const { index, path } of input.columns) {
        const cell = r.cells[index];
        const text = cellText(cell);
        if (!text || texts.has(path)) continue;
        texts.set(path, { text, cell, at: `${columnLetter(index)}${r.row}` });
        const kind = p.byPath.get(path)?.kind;
        if (cell?.t === 's' && (kind === 'number' || kind === 'money')) written.push(text);
        if (cell?.t === 's' && kind === 'date') (dates.get(path) ?? dates.set(path, []).get(path)!).push(text);
      }
      for (const [path, text] of Object.entries(input.fixed ?? {})) if (text.trim() && !texts.has(path)) texts.set(path, { text: text.trim() });
      const more = p.shape?.complete?.((path) => texts.get(path)?.text, this.options);
      for (const [path, text] of Object.entries(more?.hard ?? {})) if (text && !texts.has(path)) texts.set(path, { text });
      for (const [path, text] of Object.entries(more?.soft ?? {})) if (text && !texts.has(path)) texts.set(path, { text, soft: true });
      const row: PlannedRow = { sheet: input.sheet, master: input.master, row: r.row, title: '', status: 'new', problems: [], changes: [], record: undefined as unknown as PlannedRecord };
      const draft: Draft = { sheet: input, line: r.row, texts, row };
      // A contract written once and left empty (or merged) on the rows under it: those rows are the same contract's.
      if (p.shape?.lines && above && !texts.get('code')) {
        const header = [...texts].some(([k, v]) => !v.soft && !p.byPath.get(k)?.line && !(k in (input.fixed ?? {})));
        if (!header) { const code = above.texts.get('code'); if (code) texts.set('code', code); else row.record = above.row.record; }
      }
      p.drafts.push(draft);
      above = draft;
    }
    for (const [path, texts] of dates) p.order.set(path, dateOrderOf(texts));
  }

  private problem(p: SheetPlan, d: Draft, path: string | undefined, message: string) {
    const c = path ? p.byPath.get(path) : undefined;
    const column = c?.label ?? (path ? fullLabel(path) : '');
    if (d.row.problems.some((x) => x.path === path && x.message === message)) return;
    const index = p.input.columns.find((x) => x.path === path)?.index;
    d.row.problems.push({ ...(path ? { path } : {}), column, ...(d.texts.get(path ?? '')?.at ? { cell: d.texts.get(path!)!.at } : index !== undefined ? { cell: `${columnLetter(index)}${d.line}` } : {}), message });
  }

  /** Which record each row is: one the app has, found by its code, plate, phone or name, or a new one. */
  private async match(p: SheetPlan) {
    const { def } = p;
    const keys = p.shape?.keys ?? [];
    const titlePath = def.titleField ?? 'name';
    const hasCode = Boolean(def.model.schema.path('code'));
    const textOf = (d: Draft, path: string) => d.texts.get(path)?.text ?? '';
    const look: Plain[] = [];
    const wantIn = (field: string, list: string[]) => { const v = [...new Set(list.filter(Boolean))]; for (let i = 0; i < v.length; i += 1000) look.push({ [field]: { $in: v.slice(i, i + 1000) } }); };
    if (hasCode) wantIn('code', p.drafts.map((d) => textOf(d, 'code')));
    const keyText = (d: Draft, k: (typeof keys)[number]) => {
      const raw = textOf(d, k.path);
      if (!raw) return '';
      if (p.byPath.get(k.path)?.kind === 'phone') { const r = readPhone(raw); return r.ok ? r.value : ''; }
      return k.key ? k.key(raw) : raw;
    };
    for (const k of keys) wantIn(k.field, p.drafts.map((d) => keyText(d, k)));
    const byTitle = p.byPath.get(titlePath)?.kind === 'text' && !keys.some((k) => k.path === titlePath);
    if (byTitle) wantIn(titlePath, p.drafts.map((d) => textOf(d, titlePath)));
    const found = new Map<string, Plain[]>();
    const index = (field: string, value: unknown, doc: Plain) => { if (typeof value !== 'string' || !value) return; const at = `${field}:${fold(value)}`; const l = found.get(at) ?? found.set(at, []).get(at)!; if (!l.some((x) => idText(x._id) === idText(doc._id))) l.push(doc); };
    for (const filter of look) {
      for (const doc of await def.model.find(filter).collation(COLLATION).lean<Plain[]>()) {
        index('code', doc.code, doc);
        for (const k of keys) index(k.field, get(doc, k.field), doc);
        if (byTitle) index(titlePath, doc[titlePath], doc);
      }
    }
    const taken = new Map<string, Draft>();
    const titles = new Map<string, Draft>();
    for (const d of p.drafts) {
      const code = textOf(d, 'code');
      const title = this.titleText(p, d);
      d.row.title = title || code;
      if (d.row.record) { d.row.record.rows.push(d.row); continue; }
      let existing: Plain | undefined;
      if (code && hasCode) existing = found.get(`code:${fold(code)}`)?.[0];
      for (const k of keys) {
        const v = keyText(d, k);
        const hit = v ? found.get(`${k.field}:${fold(v)}`)?.[0] : undefined;
        if (!hit) continue;
        if (existing && idText(existing._id) !== idText(hit._id)) this.problem(p, d, k.path, `${p.byPath.get(k.path)!.label} ${textOf(d, k.path)} already belongs to ${String(hit[titlePath] ?? hit.code)}${hit.code ? ` (${String(hit.code)})` : ''}`);
        existing ??= hit;
      }
      if (!existing && !code && byTitle && title) {
        const hits = found.get(`${titlePath}:${fold(textOf(d, titlePath))}`) ?? [];
        if (hits.length > 1) this.problem(p, d, titlePath, `${hits.length} ${lower(def.label)} are called "${textOf(d, titlePath)}". Write the code of the one you mean: ${hits.map((h) => h.code).filter(Boolean).join(', ')}`);
        else existing = hits[0];
      }
      // Twice in the file: by code, plate or phone, or by a name with no code to tell the two apart.
      const marks = [code && hasCode ? `code:${fold(code)}` : '', ...keys.map((k) => { const v = keyText(d, k); return v ? `${k.field}:${fold(v)}` : ''; }), existing ? `id:${idText(existing._id)}` : ''].filter(Boolean);
      const twin = marks.map((m) => taken.get(m)).find(Boolean);
      const nameTwin = !twin && !code && byTitle && title ? titles.get(fold(title)) : undefined;
      const group = p.shape?.lines ? twin ?? nameTwin : undefined;
      if (group) { d.row.record = group.row.record; group.row.record.rows.push(d.row); continue; }
      if (twin || nameTwin) {
        const first = (twin ?? nameTwin)!;
        const by = code && first.texts.get('code') && fold(first.texts.get('code')!.text) === fold(code) ? ['code', `Code ${code}`] : keys.map((k) => (keyText(d, k) && fold(keyText(d, k)) === fold(keyText(first, k)) ? [k.path, `${p.byPath.get(k.path)!.label} ${textOf(d, k.path)}`] : null)).find(Boolean) ?? [titlePath, `"${title}"`];
        const alike = [...d.texts].every(([k, v]) => first.texts.get(k)?.text === v.text) && d.texts.size === first.texts.size;
        this.problem(p, d, by[0], `${by[1]} appears twice in the file: row ${first.line} has it too${alike ? ', exactly the same. Delete one of the two rows' : nameTwin ? '. If they are two different ones, give each its own code' : ''}`);
      }
      for (const m of marks) if (!taken.has(m)) taken.set(m, d);
      if (title && !titles.has(fold(title))) titles.set(fold(title), d);
      const record: PlannedRecord = { master: def.key, id: existing ? idText(existing._id) : new Types.ObjectId().toHexString(), existing, title: d.row.title, code: code || undefined, rows: [d.row] };
      d.row.record = record;
      p.records.push(record);
      if (!(twin || nameTwin)) this.names.plan(record, [code, title, d.texts.get('tradingName')?.text, ...keys.map((k) => keyText(d, k)), ...keys.map((k) => textOf(d, k.path)), ...(existing ? [String(existing.code ?? ''), String(existing[titlePath] ?? '')] : [])]);
    }
  }

  /** What to call the row: its name, made from its parts when the sheet has those (first and last name). */
  private titleText(p: SheetPlan, d: Draft) {
    const path = p.def.titleField ?? 'name';
    const own = d.texts.get(path)?.text;
    if (own) return own;
    const parts = ['firstName', 'lastName'].map((k) => d.texts.get(k)?.text).filter(Boolean);
    return parts.join(' ');
  }

  /** Every name the sheet's references use, read in a few queries. */
  private async lookUp(p: SheetPlan) {
    const texts = new Map<string, Set<string>>();
    const add = (target: string, text: string) => (texts.get(target) ?? texts.set(target, new Set()).get(target)!).add(text);
    for (const d of p.drafts) {
      for (const [path, { text }] of d.texts) {
        const c = p.byPath.get(path);
        if (c?.kind === 'ref') add(c.target!, text);
        else if (c?.kind === 'list' && c.of === 'ref') for (const part of splitList(text)) add(c.target!, part);
      }
    }
    for (const [target, set] of texts) await this.names.learn(target, set);
    const existing = p.records.flatMap((r) => (r.existing ? [r.existing] : []));
    if (existing.length) await this.reader.prepare(p.def, p.columns, existing);
  }

  private tools(p: SheetPlan, d: Draft): ShapeTools {
    return {
      find: async (target, text, column) => { await this.names.learn(target, [text]); return this.find(p, d, { path: column, label: p.byPath.get(column)?.label ?? '', kind: 'ref', required: false, target }, text, {}); },
      peek: async (target, text) => { await this.names.learn(target, [text]); const hits = this.names.candidates(target, text).filter((k) => k.status !== 'inactive' && k.status !== 'archived'); return hits.length === 1 ? hits[0]!.id : null; },
      record: async (target, id) => { const hit = this.names.candidates(target, id)[0]; if (hit?.doc) return hit.doc; await this.names.learnIds(target, [id]); return this.names.candidates(target, id)[0]?.doc ?? this.plans.flatMap((x) => x.records).find((r) => r.id === id)?.candidate; },
      problem: (column, message) => this.problem(p, d, column, message),
    };
  }

  /** The record a name or code means, or a plain sentence saying why it can't be told. */
  private async find(p: SheetPlan, d: Draft, c: ImportColumn, text: string, row: RowData): Promise<string | null> {
    const t = getRefTarget(c.target!);
    if (!t) return null;
    const what = lower(t.label);
    let hits = this.names.candidates(c.target!, text);
    // "R460" of this truck's make, when two makes have one.
    if (row.makeId && c.target === 'vehicle-models') hits = hits.filter((h) => !h.doc?.makeId || idText(h.doc.makeId) === row.makeId);
    // "Central" of the country written beside it.
    if (row.$country && c.target === 'provinces') hits = hits.filter((h) => !h.doc?.countryId || idText(h.doc.countryId) === row.$country);
    const live = hits.filter((h) => h.status !== 'archived' && h.status !== 'inactive');
    if (live.length > 1) {
      const codes = live.map((h) => h.code).filter(Boolean);
      this.problem(p, d, c.path, `${live.length} ${lower(getMaster(c.target!)?.label ?? what)} are called "${text}".${codes.length ? ` Write the code of the one you mean: ${codes.join(', ')}` : ''}`);
      return null;
    }
    const hit = live[0];
    if (hit) {
      const broken = hit.planned?.rows.find((r) => r.problems.length);
      if (broken) { this.problem(p, d, c.path, `${hit.title} is on row ${broken.row} of ${broken.sheet}, which has a problem. Fix that row first`); return null; }
      if (c.partyRoles?.length && hit.roles && !hit.roles.some((r) => c.partyRoles!.includes(r))) {
        this.problem(p, d, c.path, `${hit.title} isn't marked as ${c.partyRoles.map((r) => choiceWord({}, r).toLowerCase()).join(' or ')}. Add that to its roles first`);
        return null;
      }
      return hit.id;
    }
    if (hits.length) { this.problem(p, d, c.path, `${hits[0]!.title} is ${hits[0]!.status === 'archived' ? 'archived' : 'switched off'}. Bring it back first, or choose another`); return null; }
    // A new name is fine in these lists, and "R460" beside "R450" or "G460" is one: only words are taken for a slip.
    const takes = Boolean(this.options.addNames) && ADDABLE.has(c.target!);
    const close = takes && /\d/.test(text) ? undefined : await this.names.closest(c.target!, text, !takes);
    if (close) { this.problem(p, d, c.path, `No ${what} called "${text}". Did you mean ${close}?${takes ? ` If it is a different one, add it under ${getMaster(c.target!)?.label ?? t.label} first` : ''}`); return null; }
    const made = this.addName(c.target!, text, row);
    if (made) return made;
    if (this.options.waits?.has(c.target!)) { d.row.waiting = true; (d.later ??= new Set()).add(c.path); return null; }
    const sheet = this.plans.find((x) => x.def.key === c.target)?.input.sheet;
    const usual = sheet ?? this.options.sheetFor?.(c.target!);
    this.problem(p, d, c.path, `No ${what} called "${text}"${sheet ? ` in the app or on the ${sheet} sheet` : ''}. Write its code or its exact name, or add it ${sheet ? 'there' : usual ? `on the ${usual} sheet of the workbook` : `under ${getMaster(c.target!)?.label ?? t.label} first`}`);
    return null;
  }

  /** A list that needs only a name (makes, product groups) takes a new one from the file. */
  private addName(target: string, text: string, row: RowData): string | null {
    const def = getMaster(target);
    if (!def || !this.options.addNames || def.managed?.create || !this.options.access(target).create || text.length < 2) return null;
    const needs = requiredOf(def).filter((k) => k !== 'code' && k !== 'name');
    // A province is in the country its row names, or the company's own.
    const given = Object.fromEntries(needs.map((k) => [k, row[k] ?? (target === 'provinces' && k === 'countryId' ? row.$country ?? this.options.countryId : undefined)]));
    if (!(def.createSchema as z.ZodObject).shape.name || needs.some((k) => !given[k])) return null;
    if (!ADDABLE.has(target)) return null;
    const map = this.names.added.get(target) ?? this.names.added.set(target, new Map()).get(target)!;
    const record: PlannedRecord = { master: target, id: new Types.ObjectId().toHexString(), title: text.trim(), input: { name: text.trim(), ...given }, rows: [], candidate: { name: text.trim(), status: 'active', ...given } };
    const list = map.get(fold(text)) ?? map.set(fold(text), []).get(fold(text))!;
    list.push(record);
    return record.id;
  }

  /** One cell as its column's kind of value. */
  private async value(p: SheetPlan, d: Draft, c: ImportColumn, row: RowData): Promise<CellData | null | undefined> {
    const given = d.texts.get(c.path);
    if (!given) return undefined;
    const { text, cell } = given;
    if (isClear(text)) return null;
    const bad = (m: string) => { this.problem(p, d, c.path, m); return undefined; };
    if (cell?.t === 'e') return bad(`The cell shows an error (${text}). Put the value in, or clear the cell`);
    const take = <T>(r: { ok: true; value: T } | { ok: false; message: string }) => (r.ok ? r.value : bad(r.message));
    switch (c.kind) {
      case 'number': {
        if (cell?.t === 'd') return bad('This is a date, not a number. The cell\'s format may be wrong');
        if (cell?.t === 'n') return c.percent && cell.f?.includes('%') ? Math.round((cell.v as number) * 1e8) / 1e6 : (cell.v as number);
        return take(readNumber(c.percent ? text.replace(/\s*%$/, '') : stripUnit(text, c.label), this.conventions)) as number | undefined;
      }
      case 'boolean': return cell?.t === 'b' ? (cell.v as boolean) : take(readYesNo(text));
      case 'date': {
        if (cell?.t === 'd') return String(cell.v).slice(0, 10);
        if (cell?.t === 'n') {
          const n = cell.v as number;
          // A date whose cell lost its format shows as a number like 46003.
          if (n >= 10_000 && n <= 80_000) return new Date(Math.round((Math.floor(n) - 25_569) * 86_400_000)).toISOString().slice(0, 10);
          return bad(`"${text}" is not a date. Write the day, month and year`);
        }
        return take(readDate(text, p.order.get(c.path)));
      }
      case 'choice': return pickChoice(c, text) ?? bad(`"${text}" isn't one of: ${choiceList(c)}`);
      case 'phone': return take(readPhone(text));
      case 'ref': return (await this.find(p, d, c, text, row)) ?? undefined;
      case 'list': {
        const out: string[] = [];
        for (const part of splitList(text, c)) {
          const v = c.of === 'ref' ? await this.find(p, d, c, part, row) : c.of === 'choice' ? pickChoice(c, part) ?? (bad(`"${part}" isn't one of: ${choiceList(c)}. Put ; between several`) ?? null) : part;
          if (v && !out.includes(v)) out.push(v);
        }
        return out.length ? out : undefined;
      }
      case 'money': {
        const read = cell?.t === 'n' ? { ok: true as const, value: { amount: cell.v as number, currency: currencyOfFormat(cell.f) } } : readMoney(text, this.conventions);
        if (!read.ok) return bad(read.message);
        if (read.value.amount < 0) return bad(`"${text}" is below zero`);
        const currency = await this.currency(read.value.currency, (p.shape?.currencyFrom && typeof row[p.shape.currencyFrom] === 'string' ? (row[p.shape.currencyFrom] as string) : undefined) ?? this.options.baseCurrencyId);
        if (!currency) return bad(read.value.currency ? `Unknown currency in "${text}"` : 'Write the currency too, like 250 USD');
        return { amountMinor: Math.round(read.value.amount * 10 ** currency.minorUnits), currencyId: currency.id };
      }
      default:
        if (cell && lostDigits(cell)) return bad('Excel keeps only 15 digits of a number, so the last ones are lost. Format the column as Text and type it again');
        // A code or a number kept as text that Excel took for a day.
        if (cell?.t === 'd') return bad(`The sheet holds a date here (${text}). Format the column as Text and type it again`);
        return text;
    }
  }

  private currencies = new Map<string, { id: string; minorUnits: number } | null>();
  private async currency(given: string | undefined, fallback: string | undefined) {
    const key = given ? given.toUpperCase() : `id:${fallback}`;
    if (!this.currencies.has(key)) {
      const model = getRefTarget('currencies')?.model;
      let doc: Plain | null = null;
      if (given) {
        const docs = await model?.find({ $or: [{ code: key }, { symbol: given }], status: 'active' }).select('_id code minorUnits').lean<Plain[]>() ?? [];
        // "$" or "K" can be several currencies: the company's own when it is one of them.
        doc = docs.find((x) => x.code === key) ?? docs.find((x) => idText(x._id) === this.options.baseCurrencyId) ?? (docs.length === 1 ? docs[0]! : null);
      } else if (fallback) doc = await model?.findById(fallback).select('_id minorUnits').lean<Plain>() ?? null;
      this.currencies.set(key, doc ? { id: idText(doc._id), minorUnits: Number(doc.minorUnits ?? 2) } : null);
    }
    return this.currencies.get(key);
  }

  /** Reads every row's values, checks the records as the app would, and works out what each would change. */
  private async work(p: SheetPlan) {
    // The country before the province that is looked for in it.
    const turn = (c: ImportColumn) => (c.path === '$country' ? 0 : c.kind === 'ref' ? 1 : 2);
    const refsFirst = [...p.columns].sort((a, b) => turn(a) - turn(b));
    const drafts = new Map(p.drafts.map((d) => [d.row, d]));
    let n = 0;
    for (const record of p.records) {
      n += 1;
      if (n % 200 === 0) await pause();
      const own = record.rows.map((r) => drafts.get(r)!);
      const values: RowData[] = [];
      for (const d of own) {
        const row: RowData = {};
        for (const [path, t] of d.texts) if (t.soft && get(record.existing, path) !== undefined) d.texts.delete(path);
        for (const c of refsFirst) { const v = await this.value(p, d, c, row); if (v !== undefined) row[c.path] = v; }
        values.push(row);
      }
      if (own.length > 1) this.agree(p, own, values);
      await this.check(p, record, own, values);
      for (const d of own) {
        const broken = own.filter((x) => x.row.problems.length);
        if (d.row.problems.length) d.row.status = 'problem';
        else if (broken.length) {
          d.row.status = 'problem';
          d.row.problems.push({ column: '', message: `Row ${broken[0]!.line} of the same ${lower(p.def.singular)} has a problem. They load together, so fix that one` });
        }
      }
    }
  }

  /** Rows of one contract that say different things about it. */
  private agree(p: SheetPlan, own: Draft[], values: RowData[]) {
    for (const c of p.columns) {
      if (c.line) continue;
      const first = values.findIndex((v) => v[c.path] !== undefined);
      values.forEach((v, i) => { if (i > first && v[c.path] !== undefined && !same(v[c.path], values[first]![c.path])) this.problem(p, own[i]!, c.path, `Row ${own[first]!.line} gives another ${lower(c.label)} for the same ${lower(p.def.singular)}`); });
    }
  }

  private async check(p: SheetPlan, record: PlannedRecord, own: Draft[], values: RowData[]) {
    const { def, shape } = p;
    const first = own[0]!;
    const existing = record.existing;
    const row: RowData = Object.assign({}, ...[...values].reverse());
    const input: Plain = {};
    // "baa-1002" found the truck BAA 1002: writing its plate another way isn't a change to it.
    const found = (path: string, v: CellData | null) => {
      const was = existing && get(existing, path);
      if (typeof was !== 'string' || typeof v !== 'string') return false;
      const key = shape?.keys?.find((k) => k.path === path)?.key;
      if (key) return key(was) === key(v);
      return (path === 'code' || (path === def.titleField && !row.code)) && fold(was) === fold(v);
    };
    for (const c of p.columns) {
      if (c.path.startsWith('$') || c.line) continue;
      const v = row[c.path];
      if (v === undefined || (v === null && !existing) || found(c.path, v)) continue;
      const parts = c.path.split('.');
      // A part of a detail (the licence's expiry) keeps the record's other parts.
      if (parts.length > 1 && parts[0] !== 'custom' && !(parts[0]! in input) && existing?.[parts[0]!]) input[parts[0]!] = comparable(existing[parts[0]!]);
      if (v === null && parts.length > 1 && parts[0] !== 'custom') { const at = input[parts[0]!] as Plain | undefined; if (at) delete at[parts.slice(1).join('.')]; } else setPath(input, c.path, v);
    }
    if (shape?.build && p.columns.some((c) => c.path.startsWith('$') && row[c.path] !== undefined)) {
      const before = existing ? await shape.read!(existing, this.tools(p, first)) : {};
      const given = Object.fromEntries(p.columns.filter((c) => c.path.startsWith('$')).map((c) => [c.path, row[c.path] === undefined ? before[c.path] : row[c.path]]));
      Object.assign(input, await shape.build({ ...row, ...given }, existing, this.tools(p, first)));
    }
    if (shape?.lines) {
      const at = shape.lines.field;
      const lines = values.map((v) => Object.fromEntries(p.columns.filter((c) => c.line && v[c.path] !== undefined && v[c.path] !== null).map((c) => [c.path.slice(at.length + 1), v[c.path]])));
      const merged = ((existing ? comparable(existing[at]) : undefined) ?? []) as Plain[];
      const had = merged.length;
      const from = new Map<string, Draft>();
      // The same route and product changes the entry the record has, another is added, those the file leaves out stay.
      lines.forEach((line, i) => {
        const key = shape.lines!.key(line);
        const twin = from.get(key);
        if (twin && !own[i]!.row.problems.length) this.problem(p, own[i]!, p.columns.find((c) => c.line)?.path, `Row ${twin.line} is for the same ones. Keep one of the two rows`);
        from.set(key, own[i]!);
        const found = merged.slice(0, had).findIndex((l) => shape.lines!.key(l) === key);
        if (found >= 0) merged[found] = { ...merged[found], ...line }; else merged.push(line);
        own[i]!.lineAt = found >= 0 ? found : merged.length - 1;
      });
      input[at] = merged;
    }
    if (own.some((d) => d.row.problems.length)) { this.missing(p, own, values, existing); return; }

    const code = existing ? undefined : await this.codeFor(p, record, input);
    if (code) input.code = code;
    const parsed = existing ? def.updateSchema.safeParse({ ...input, version: existing.version ?? 0 }) : def.createSchema.safeParse(input);
    if (!parsed.success) {
      const only = Object.keys(input).length === 0;
      if (existing && only) { for (const d of own) d.row.status = 'same'; record.candidate = existing; return; }
      for (const issue of parsed.error.issues) if (!this.comesLater(own, issue.path.map(String))) this.refused(p, own, issue.path.map(String), plainIssue(issue));
      this.missing(p, own, values, existing);
      return;
    }
    const data = parsed.data as Plain;
    delete data.version;
    let changed: Set<string> | undefined;
    if (existing) {
      const after: Plain = { ...existing };
      for (const [k, v] of Object.entries(data)) { if (k === 'custom') after.custom = withoutNulls({ ...(existing.custom as Plain ?? {}), ...(v as Plain) }); else if (v === null) delete after[k]; else after[k] = v; }
      changed = await this.compare(p, own, existing, after);
      record.candidate = after;
      if (!changed.size) { for (const d of own) d.row.status = 'same'; return; }
      for (const d of own) d.row.status = own.length === 1 || d.row.changes.length ? 'change' : 'same';
    }
    const allowed = existing ? p.access.update : p.access.create;
    if (!allowed) { for (const d of own) this.problem(p, d, undefined, existing ? `Your role can't change ${lower(def.label)}` : `Your role can't add ${lower(def.label)}`); return; }
    const touched = existing ? Object.fromEntries([...changed!].map((k) => [k, data[k] === undefined && k in input ? input[k] : data[k]])) : data;
    try {
      record.candidate = await this.rehearse(p, record, touched);
    } catch (err) {
      for (const { path, message } of problemsOf(err)) if (!this.comesLater(own, path)) this.refused(p, own, path, message);
      return;
    }
    record.input = existing ? pickKeys(input, changed!) : input;
    record.title = String(record.candidate?.[def.titleField ?? 'name'] ?? record.title);
    if (record.candidate?.code) record.code = String(record.candidate.code);
    for (const d of own) d.row.title = record.title || d.row.title;
  }

  /** The required cells a row leaves empty, all of them at once, so they can be filled in one go. */
  private missing(p: SheetPlan, own: Draft[], values: RowData[], existing: Plain | undefined) {
    if (existing) return;
    own.forEach((d, i) => {
      for (const c of p.columns) {
        if (!c.required || c.made || values[i]![c.path] !== undefined || (c.line ? d.later?.has(c.path) : own.some((x) => x.later?.has(c.path))) || d.row.problems.some((x) => x.path === c.path)) continue;
        if (c.line ? true : i === 0 && !values.some((v) => v[c.path] !== undefined)) this.problem(p, d, c.path, p.input.columns.some((x) => x.path === c.path) ? EMPTY : 'The sheet has no column for this, and it is needed');
      }
    });
  }

  /** Whether a refusal is only that a name which comes in later isn't there yet. */
  private comesLater(own: Draft[], path: string[]) {
    const line = path.findIndex((x) => /^\d+$/.test(x));
    const at = path.filter((_, i) => i !== line).join('.');
    return Boolean(at) && own.some((d) => (line < 0 || d.lineAt === undefined || d.lineAt === Number(path[line])) && d.later?.has(at));
  }

  /** Names the cell a refusal is about, from the field the app names. */
  private refused(p: SheetPlan, own: Draft[], path: string[], message: string) {
    const at = path.join('.');
    const lines = p.shape?.lines;
    const bare = message.replace(/\b[0-9a-f]{24}\b/g, '').trim();
    if (lines && path[0] === lines.field && /^\d+$/.test(path[1] ?? '')) {
      const d = own.find((x) => x.lineAt === Number(path[1])) ?? own[0]!;
      const rest = path.slice(2).filter((x) => x !== 'amountMinor' && x !== 'currencyId').join('.');
      this.problem(p, d, `${lines.field}.${rest}`, bare);
      return;
    }
    const exact = p.columns.find((c) => c.path === at) ?? p.columns.find((c) => at.startsWith(`${c.path}.`));
    const blamed = p.shape?.blame?.[at] ?? p.shape?.blame?.[path[0] ?? ''];
    const under = p.columns.find((c) => c.path.startsWith(`${at}.`) && own[0]!.texts.has(c.path));
    this.problem(p, own[0]!, exact?.path ?? blamed ?? under?.path ?? (at || undefined), bare);
  }

  private series = new Map<string, boolean>();
  /** Whether a numbering series gives this master its codes. */
  private async numbered(master: string) {
    if (!this.series.has(master)) this.series.set(master, Boolean(await getMaster('numbering-series')?.model.exists({ entity: master, status: 'active' })));
    return this.series.get(master)!;
  }

  private taken = new Map<string, Set<string>>();
  /** An empty code: the numbering series gives one when there is a series; else it is made from the name. */
  private async codeFor(p: SheetPlan, record: PlannedRecord, input: Plain): Promise<string | undefined> {
    const column = p.byPath.get('code');
    if (input.code) return undefined;
    if (!column?.made && !p.def.autoCode) return undefined;
    if (p.def.autoCode && await this.numbered(p.def.key)) return undefined;
    return this.makeCode(p.def, record.title || String(input[p.def.titleField ?? 'name'] ?? p.def.singular), p.drafts.map((d) => d.texts.get('code')?.text));
  }

  async makeCode(def: MasterDefinition, from: string, inFile: (string | undefined)[] = []): Promise<string> {
    if (!this.taken.has(def.key)) this.taken.set(def.key, new Set([...(await def.model.find().select('code').lean<Plain[]>()).map((x) => String(x.code ?? '').toUpperCase()), ...inFile.map((x) => (x ?? '').toUpperCase())]));
    return freeCode(from, def, this.taken.get(def.key)!);
  }

  /** The provided columns that differ, and the top-level fields they belong to. */
  private async compare(p: SheetPlan, own: Draft[], before: Plain, after: Plain): Promise<Set<string>> {
    const { def, shape } = p;
    const changed = new Set<string>();
    await this.reader.prepare(def, p.columns, [after]);
    const [was, now] = [await this.reader.values(def, p.columns, before), await this.reader.values(def, p.columns, after)];
    const provided = new Set(own.flatMap((d) => [...d.texts.keys()]));
    for (const c of p.columns) {
      if (c.line || !provided.has(c.path) || same(was[c.path], now[c.path])) continue;
      own[0]!.row.changes.push({ column: c.label, from: this.reader.show(c, was[c.path]), to: this.reader.show(c, now[c.path]) });
      changed.add(c.path.startsWith('$') ? shape?.makes?.[c.path] ?? c.path : c.path.split('.')[0]!);
    }
    if (shape?.lines) {
      const old = (comparable(before[shape.lines.field]) ?? []) as Plain[];
      const next = (comparable(after[shape.lines.field]) ?? []) as Plain[];
      const columns = p.columns.filter((c) => c.line);
      for (const d of own) {
        const mine = next[d.lineAt ?? 0]!;
        const had = old.find((l) => shape.lines!.key(l) === shape.lines!.key(mine));
        const [a, b] = [had ? await this.reader.values(def, columns, before, had) : {}, await this.reader.values(def, columns, after, mine)];
        for (const c of columns) if (!same(a[c.path], b[c.path])) { d.row.changes.push({ column: c.label, from: this.reader.show(c, a[c.path]), to: this.reader.show(c, b[c.path]) }); changed.add(shape.lines.field); }
      }
    }
    return changed;
  }

  /** Everything `create` and `update` check, without saving. Names from the same file are known to be there already. */
  private async rehearse(p: SheetPlan, record: PlannedRecord, input: Plain): Promise<Plain> {
    const { def } = p;
    const existing = record.existing;
    if (existing?.status === 'archived') throw new ProblemList([{ path: [], message: `This ${lower(def.singular)} is archived. Restore it first` }]);
    if (!p.access.sensitive && def.sensitive?.length) {
      const hidden = def.sensitive.filter((path) => path.split('.')[0]! in input && valuesAt(input, path).length);
      if (hidden.length) throw new ProblemList(hidden.map((path) => ({ path: path.split('.'), message: 'Your role can\'t set this' })));
    }
    if (existing) for (const key of def.immutable ?? []) if (key in input) throw new ProblemList([{ path: [key], message: 'This can\'t be changed once it is saved' }]);
    const data: Plain = existing ? { ...existing } : { ...input };
    if (existing) for (const [k, v] of Object.entries(input)) { if (k === 'custom') continue; if (v === null) delete data[k]; else data[k] = v; }
    if (data.validFrom && data.validTo && new Date(data.validTo as string) < new Date(data.validFrom as string)) throw new ProblemList([{ path: ['validTo'], message: 'Ends before it starts' }]);
    if (def.customFields !== false && (!existing || input.custom)) {
      const given = { ...(input.custom as Plain ?? {}) };
      // A company field may point at a record that is in this file and not saved yet.
      const pending: Plain = {};
      for (const f of p.fields) if (f.type === 'reference' && typeof given[f.key] === 'string' && this.isPlanned(String(given[f.key]))) { pending[f.key] = given[f.key]; delete given[f.key]; }
      data.custom = { ...(await validateDynamicValues(p.fields.map((f) => (f.key in pending ? { ...f, required: false } : f)), given, (existing?.custom ?? {}) as Plain)), ...pending };
    }
    if (!existing) await applyDefaults(def, data);
    await assertCompanyRules(def, data, existing);
    if (RULES_WRITE.has(def.key)) return data;
    const context: MasterContext = { mode: existing ? 'update' : 'create', ...(existing ? { id: record.id, existing } : {}) };
    try {
      return (await def.prepare?.(data, context)) ?? data;
    } catch (err) {
      // A rule that looked for a record this file adds: it will be there by the time this one loads.
      const real = problemsOf(err).filter((x) => !(/not found/i.test(x.message) && valuesAt(data, x.path.join('.')).some((v) => this.isPlanned(idText(v)))));
      if (real.length) throw err;
      return data;
    }
  }

  private isPlanned(id: string) { return this.plans.some((x) => x.records.some((r) => r.id === id && !r.existing)) || [...this.names.added.keys()].some((m) => this.names.addedTo(m).some((r) => r.id === id)); }

  /** Values only one record may have (a chassis number, a licence, a tax number), against the app and the rest of the file. */
  private async unique(p: SheetPlan) {
    const { def } = p;
    const drafts = new Map(p.drafts.map((d) => [d.row, d]));
    for (const [fields, options] of def.model.schema.indexes() as [Record<string, unknown>, { unique?: boolean; partialFilterExpression?: Plain }][]) {
      if (!options.unique) continue;
      const paths = Object.keys(fields).filter((f) => f !== 'tenantId');
      const applies = (r: Plain) => Object.entries(options.partialFilterExpression ?? {}).every(([k, v]) => (v !== null && typeof v === 'object' ? get(r, k) !== undefined && get(r, k) !== null : (get(r, k) ?? (k === 'status' ? 'active' : undefined)) === v));
      const keyOf = (r: Plain) => paths.map((f) => { const v = get(r, f); return v === undefined || v === null ? '' : v instanceof Date ? v.toISOString() : fold(idText(v)); }).join('|');
      const seen = new Map<string, PlannedRecord>();
      const check: PlannedRecord[] = [];
      for (const r of p.records) {
        if (!r.candidate || r.rows.some((x) => x.problems.length) || !applies(r.candidate) || paths.every((f) => get(r.candidate, f) === undefined)) continue;
        const key = keyOf(r.candidate);
        const other = seen.get(key);
        if (other && other !== r) this.clash(p, drafts.get(r.rows[0]!)!, paths, `row ${other.rows[0]!.row} has it too`);
        else { seen.set(key, r); check.push(r); }
      }
      for (let i = 0; i < check.length; i += 300) {
        const part = check.slice(i, i + 300);
        const found = await def.model.find({ $or: part.map((r) => Object.fromEntries(paths.map((f) => [f, get(r.candidate, f) ?? null]))) }).collation(COLLATION).lean<Plain[]>();
        for (const doc of found) {
          if (!applies(doc)) continue;
          const r = seen.get(keyOf(doc));
          if (!r || r.id === idText(doc._id) || r.rows.some((x) => x.problems.length)) continue;
          // Records with no code to find them by (an exchange rate for a day): the one with the same values is this one.
          if (!def.model.schema.path('code') && !r.existing) { r.existing = doc; r.id = idText(doc._id); for (const x of r.rows) x.status = 'same'; r.input = undefined; continue; }
          this.clash(p, drafts.get(r.rows[0]!)!, paths, `${String(doc[def.titleField ?? 'name'] ?? '')}${doc.code ? ` (${String(doc.code)})` : ''} has it already${doc.status === 'archived' ? ', archived' : ''}`);
        }
      }
    }
  }
  private clash(p: SheetPlan, d: Draft, paths: string[], who: string) {
    const path = [...paths].reverse().map((f) => p.columns.find((c) => c.path === f)?.path ?? p.shape?.keys?.find((k) => k.field === f)?.path).find((x) => x && d.texts.has(x));
    const c = path ? p.byPath.get(path) : undefined;
    this.problem(p, d, path, `${c ? `${c.label} ${d.texts.get(path!)!.text}` : 'This record'} must be unique: ${who}`);
    d.row.status = 'problem';
  }

  /** The company's plan may allow only so many trucks: the rows past it are named now, not when the load stops. */
  private async limit(p: SheetPlan) {
    const limit = await limitOn(p.def.key, p.def.model);
    if (!limit) return;
    const drafts = new Map(p.drafts.map((d) => [d.row, d]));
    let left = Math.max(0, limit.max - limit.used);
    for (const r of p.records) {
      if (r.existing || r.rows.some((x) => x.problems.length)) continue;
      if (left > 0) { left -= 1; continue; }
      for (const x of r.rows) { this.problem(p, drafts.get(x)!, undefined, `The company's plan allows ${limit.max} ${limit.words} and it has ${limit.used}, so this one doesn't fit. Archive one, or ask the platform to raise the limit`); x.status = 'problem'; }
    }
  }
}

/* ---------- Small helpers ---------- */

const requiredOf = (def: MasterDefinition) => (z.toJSONSchema(def.createSchema, { io: 'input', unrepresentable: 'any' }) as { required?: string[] }).required ?? [];
const withoutNulls = (o: Plain) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
const pickKeys = (o: Plain, keys: Set<string>) => Object.fromEntries(Object.entries(o).filter(([k]) => keys.has(k)));
/** "Diesel; Petrol", or one a line. A comma only splits a list of fixed choices, where no name holds one. */
export const splitList = (text: string, c?: ImportColumn) => {
  const parts = text.split(/[;|\n]/);
  const whole = c?.of === 'choice' && parts.length === 1 && !pickChoice(c, text) ? text.split(',') : parts;
  return whole.map((p) => p.trim()).filter(Boolean);
};
/** "32,000 kg" under "Capacity (kg)" is 32,000. */
const stripUnit = (text: string, label: string) => { const unit = /\(([^)]+)\)$/.exec(label)?.[1]; return unit && text.toLowerCase().endsWith(unit.toLowerCase()) ? text.slice(0, -unit.length) : text.replace(/\s*(km|kg|l|litres|liters|tonnes|days)$/i, ''); };

/** A code from a name: "Lusaka fuel depot" → LUSAKA-FUEL-DEPOT, with a number when it is taken. */
export function freeCode(from: string, def: MasterDefinition, taken: Set<string>): string {
  const base = from.normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || def.key.toUpperCase().slice(0, 12);
  let code = base;
  for (let n = 2; taken.has(code); n++) code = `${base}-${n}`;
  taken.add(code);
  return code;
}

class ProblemList extends Error { constructor(readonly list: { path: string[]; message: string }[]) { super(list[0]?.message); } }

/** A refusal from the app as the fields it names and why. */
export function problemsOf(err: unknown): { path: string[]; message: string }[] {
  if (err instanceof ProblemList) return err.list;
  if (err instanceof z.ZodError) return err.issues.map((i) => ({ path: i.path.map(String), message: plainIssue(i) }));
  const e = err as { message?: string; details?: unknown; isOperational?: boolean };
  const out: { path: string[]; message: string }[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (typeof node === 'string') out.push({ path, message: node });
    else if (Array.isArray(node)) for (const x of node) walk(x, path);
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, k === 'references' ? path : [...path, ...k.split('.')]);
  };
  if (e.details && typeof e.details === 'object' && !('fields' in e.details) && !('usage' in e.details) && !('currentVersion' in e.details)) walk(e.details, []);
  return out.length ? out : [{ path: [], message: e.isOperational ? e.message ?? 'It was refused' : 'Something went wrong with this row. Try it again' }];
}

/* ---------- Loading ---------- */

export interface Outcome { record: PlannedRecord; done: 'added' | 'changed' | 'left' | 'failed'; message?: string }

/**
 * Saves the plan's good records, parents first, through the ordinary create and update (numbering, rules, audit). Each
 * record is saved on its own: one that is refused is reported and the rest go on (#240). Records already in the app
 * change only when `update` is set.
 */
export async function carryOut(plan: Plan, options: { update: boolean; ctx: (master: string) => MasterService.ServiceContext; onDone?: (o: Outcome) => Promise<void> | void }): Promise<Outcome[]> {
  const ids = new Map<string, string>();
  const failed = new Map<string, string>();
  const out: Outcome[] = [];
  // The codes in use, read once: kept as the promise, since a few records are saved at the same time.
  const codes = new Map<string, Promise<Set<string>>>();
  const swap = (v: unknown): unknown => (typeof v === 'string' ? ids.get(v) ?? v : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v);
  const needs = (v: unknown): string | undefined => { if (typeof v === 'string') return failed.get(v); if (v && typeof v === 'object') for (const x of Object.values(v)) { const f = needs(x); if (f) return f; } return undefined; };
  const save = async (record: PlannedRecord) => {
    const def = getMaster(record.master)!;
    const finish = async (o: Outcome) => { out.push(o); await options.onDone?.(o); };
    if (record.existing && !options.update) return finish({ record, done: 'left' });
    const parent = needs(record.input);
    const fail = (message: string) => { failed.set(record.id, record.rows.length ? `${record.title}, which this row needs, couldn't be added. See row ${record.rows[0]!.row} of ${record.rows[0]!.sheet}` : `${record.title}, which this row needs, couldn't be added: ${message}`); return finish({ record, done: 'failed', message }); };
    if (parent) return fail(parent);
    try {
      const input = swap(record.input) as Plain;
      if (record.existing) {
        await MasterService.update(def, record.id, def.updateSchema.parse({ ...input, version: record.existing.version ?? 0 }) as Plain, options.ctx(def.key));
        return await finish({ record, done: 'changed' });
      }
      if (!input.code && !record.rows.length) {
        if (!codes.has(def.key)) codes.set(def.key, def.model.find().select('code').lean<Plain[]>().then((all) => new Set(all.map((x) => String(x.code ?? '').toUpperCase()))));
        input.code = freeCode(String(input.name), def, await codes.get(def.key)!);
      }
      const made = await MasterService.create(def, def.createSchema.parse(input) as Plain, options.ctx(def.key));
      record.savedId = String(made.id);
      ids.set(record.id, record.savedId);
      return await finish({ record, done: 'added' });
    } catch (err) {
      const columns = await companyColumns(def);
      const list = problemsOf(err).map((x) => { const at = x.path.join('.'); const c = columns.find((y) => y.path === at) ?? columns.find((y) => at.startsWith(`${y.path}.`)); return `${c ? `${c.label}: ` : ''}${x.message.replace(/:?\s*\b[0-9a-f]{24}\b/g, '')}`; });
      return fail(list.join('. '));
    }
  };
  const ready = plan.records.filter((r) => r.input && !r.rows.some((x) => x.problems.length) && (!r.rows.length || r.rows.some((x) => x.status === 'new' || x.status === 'change')));
  for (let i = 0; i < ready.length;) {
    // A few at a time, but never two masters together: the next one may need these.
    const part = [ready[i]!];
    while (part.length < 5 && ready[i + part.length]?.master === part[0]!.master) part.push(ready[i + part.length]!);
    await Promise.all(part.map(save));
    i += part.length;
  }
  return out;
}
