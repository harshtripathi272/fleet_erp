import { z } from 'zod';
import { ConflictError, NotFoundError } from '../errors/index.js';
import { fieldLabel, fullLabel } from './labels.js';
import { getLayout, systemRequired } from './layout.js';
import { getMaster, refsOf } from './registry.js';
import { companyFieldsOf } from './service.js';
import { isFileType } from './fileFields.js';
import type { ColumnKind } from './importCells.js';
import { shapeOf } from './importShape.js';
import type { DynamicField } from './dynamicFields.js';
import type { MasterDefinition } from './types.js';

/**
 * The columns a master's records have in a spreadsheet (issue #41). They come from the master's create schema, so a
 * master added later can be imported with no change here; a master whose records don't fit one flat row adds its own
 * (see ./importShape.ts).
 */

export interface ImportColumn {
  path: string;
  label: string;
  kind: ColumnKind;
  required: boolean;
  choices?: string[];
  /** How each choice is named on screen; a cell may give the name or the stored value. */
  choiceNames?: Record<string, string>;
  /** The master a reference column points at; the cell holds its code or name. */
  target?: string;
  /** What a list holds: references, choices or plain text, separated by ";" in the cell. */
  of?: 'ref' | 'choice' | 'text';
  /** A party a reference points at must hold one of these roles. */
  partyRoles?: string[];
  /** A percentage: 25% in the sheet is 25, not 0.25. */
  percent?: boolean;
  /** One line under the name saying what to write. */
  hint?: string;
  /** For a record spread over several rows (a contract's routes): this column is each row's own. */
  line?: boolean;
  /** The system can fill it in: an empty code is made from the name. */
  made?: boolean;
  /** Other names the column has had; a sheet that uses one still loads. */
  aliases?: string[];
}

/** Fields a spreadsheet can't sensibly hold, or that the system fills in. */
const SKIP = new Set(['externalRefs', 'attachments', 'custom', 'version']);
const OBJECT_ID = '^[0-9a-fA-F]{24}$';

type Json = Record<string, any>;
const unwrap = (s: Json): Json => {
  const options = (s.anyOf ?? s.oneOf) as Json[] | undefined;
  if (options) return unwrap(options.find((o) => o.type !== 'null') ?? options[0]!);
  return s;
};
/** A name with only its letters and digits, so "Reg. No" and "reg no" are one. Letters of any script count. */
export const normal = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** A choice as the sheet and the screens show it: the company's or the master's name for it, or the value in words. */
export const choiceWord = (c: Pick<ImportColumn, 'choiceNames'>, value: string) => c.choiceNames?.[value] ?? (/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(value) ? fieldLabel(value, false) : value);
/** A cell's choice by its stored value or by the name the screens show. */
export const pickChoice = (c: ImportColumn, text: string) => c.choices!.find((o) => normal(o) === normal(text) || normal(choiceWord(c, o)) === normal(text));
export const choiceList = (c: ImportColumn) => c.choices!.map((o) => choiceWord(c, o)).join(', ');

function columnFor(def: MasterDefinition, path: string, raw: Json, required: boolean): ImportColumn | undefined {
  const s = unwrap(raw);
  const ref = refsOf(def).find((r) => r.path === path && !r.usageOnly);
  const target = ref?.target;
  const base = { path, label: def.labels?.[path] ?? fullLabel(path, Boolean(target)), required, ...(def.hints?.[path] ? { hint: def.hints[path] } : {}), ...(ref?.partyRoles ? { partyRoles: ref.partyRoles } : {}) };
  if (s.type === 'object' && s.properties?.amountMinor && s.properties?.currencyId) return { ...base, kind: 'money' };
  if (s.type === 'array') {
    const item = unwrap(s.items ?? {});
    if (item.type === 'object') return undefined;
    if (target || item.pattern === OBJECT_ID) return target ? { ...base, kind: 'list', of: 'ref', target } : undefined;
    if (item.enum) return { ...base, kind: 'list', of: 'choice', choices: item.enum as string[], choiceNames: def.choiceLabels?.[path] };
    return { ...base, kind: 'list', of: 'text' };
  }
  if (target || s.pattern === OBJECT_ID) return target ? { ...base, kind: 'ref', target } : undefined;
  if (s.enum) return { ...base, kind: 'choice', choices: s.enum as string[], choiceNames: def.choiceLabels?.[path] };
  if (s.type === 'boolean') return { ...base, kind: 'boolean' };
  if (s.type === 'number' || s.type === 'integer') return { ...base, kind: 'number', ...(/percent|pct/i.test(path) ? { percent: true } : {}) };
  if (s.format === 'date' || s.format === 'date-time' || (raw.anyOf ?? []).some((o: Json) => o.format === 'date')) return { ...base, kind: 'date' };
  if (s.type === 'string') return { ...base, kind: /(phone|whatsapp)$/i.test(path) ? 'phone' : 'text' };
  return undefined;
}

/** The columns a master can be imported with, in the schema's order; one level of nested fields becomes "parent.child". */
export function importColumns(def: MasterDefinition): ImportColumn[] {
  const schema = z.toJSONSchema(def.createSchema, { io: 'input', unrepresentable: 'any' }) as Json;
  const required = new Set<string>(schema.required ?? []);
  const out: ImportColumn[] = [];
  for (const [key, raw] of Object.entries((schema.properties ?? {}) as Record<string, Json>)) {
    if (SKIP.has(key)) continue;
    const s = unwrap(raw);
    if (s.type === 'object' && !(s.properties?.amountMinor && s.properties?.currencyId)) {
      const inner = new Set<string>(s.required ?? []);
      for (const [child, childRaw] of Object.entries((s.properties ?? {}) as Record<string, Json>)) {
        const c = columnFor(def, `${key}.${child}`, childRaw, required.has(key) && inner.has(child));
        if (c) out.push(c);
      }
      continue;
    }
    const c = columnFor(def, key, raw, required.has(key));
    if (c) out.push(key === 'code' && c.required && madeFor(def) ? { ...c, required: false, made: true } : c);
  }
  const shape = shapeOf(def.key);
  const hidden = new Set(shape?.hide ?? []);
  return [...out.filter((c) => !hidden.has(c.path)), ...(shape?.columns ?? [])].map((c) => {
    const named = shape?.names?.[c.path];
    const own = shape?.columns?.includes(c);
    return { ...c, ...(own && def.hints?.[c.path] ? { hint: def.hints[c.path] } : {}), ...(own && def.choiceLabels?.[c.path] ? { choiceNames: def.choiceLabels[c.path] } : {}), ...(named ? { label: named, aliases: [c.label] } : {}), ...(shape?.made?.includes(c.path) ? { required: false, made: true } : {}) };
  });
}

/** Whether a code may be made from a name: any text will do for most, not for a country's or a currency's. */
const madeFor = (def: MasterDefinition) => {
  const code = (def.createSchema as { shape: Record<string, z.ZodType> }).shape.code;
  return Boolean(code?.safeParse('MADE-FROM-A-NAME').success);
};

/** A company field as an import column (#97): the same kinds as built-in fields. Files are added on the record. */
function companyColumn(f: DynamicField): ImportColumn | undefined {
  const base = { path: `custom.${f.key}`, label: f.label, required: Boolean(f.required), ...(f.helpText ? { hint: f.helpText } : {}) };
  switch (f.type) {
    case 'number': return { ...base, kind: 'number' };
    case 'boolean': return { ...base, kind: 'boolean' };
    case 'date': return { ...base, kind: 'date' };
    case 'select': return { ...base, kind: 'choice', choices: f.options ?? [] };
    case 'multi_select': return { ...base, kind: 'list', of: 'choice', choices: f.options ?? [] };
    case 'reference': return f.referenceMaster ? { ...base, kind: 'ref', target: f.referenceMaster } : undefined;
    case 'image': case 'document': case 'files': return undefined;
    case 'phone': return { ...base, kind: 'phone' };
    default: return { ...base, kind: 'text' };
  }
}

/** Company fields a spreadsheet can't hold: files are added on each record. The template and the dialog name them. */
export async function leftOutOfImport(def: MasterDefinition) {
  if (def.customFields === false) return [];
  return (await companyFieldsOf(def.key)).filter((f) => isFileType(f.type)).map((f) => ({ label: f.label, reason: 'Files are added on the record, not by import' }));
}

/**
 * The columns as this company has shaped the master (#65): its names, its required fields, its choice names, and
 * without the fields it hid or kept out of import. `aliases` keeps the code's own names, so older sheets still load.
 */
export async function companyColumns(def: MasterDefinition): Promise<(ImportColumn & { aliases: string[] })[]> {
  const layout = await getLayout(def.key);
  const own = def.customFields === false ? [] : (await companyFieldsOf(def.key)).map(companyColumn).filter((c): c is ImportColumn => Boolean(c));
  const byPath = new Map(layout.fields.map((f) => [f.path, f]));
  const choices = new Map(layout.choices.map((c) => [c.path, c.values]));
  const fixed = systemRequired(def);
  return [...importColumns(def), ...own]
    .filter((c) => { const l = byPath.get(c.path); return c.path.startsWith('$') || fixed.has(c.path) || !(l?.hidden || l?.inImport === false); })
    .map((c) => {
      const l = byPath.get(c.path);
      const named = choices.get(c.path)?.filter((v) => v.label);
      const retired = new Set(choices.get(c.path)?.filter((v) => v.retired).map((v) => v.value));
      return {
        ...c,
        label: l?.label ?? c.label,
        required: c.required || (Boolean(l?.required) && !c.made),
        ...(l?.hint ? { hint: l.hint } : {}),
        ...(retired.size && c.choices ? { choices: c.choices.filter((v) => !retired.has(v)) } : {}),
        aliases: [...(c.aliases ?? []), ...(l?.label && l.label !== c.label ? [c.label] : [])],
        ...(named?.length ? { choiceNames: { ...(c.choiceNames ?? {}), ...Object.fromEntries(named.map((v) => [v.value, v.label!])) } } : {}),
      };
    });
}

export function importableMaster(key: string): MasterDefinition {
  const def = getMaster(key);
  if (!def) throw new NotFoundError(`No master "${key}"`);
  if (def.managed?.create) throw new ConflictError(`${def.label} are created through their own screen, not by import`);
  return def;
}

/** A CSV header line for the master: the columns' labels, quoted where needed. */
export async function templateCsv(def: MasterDefinition) {
  const cell = (v: string) => (/[",;\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  // A file field gets a column that says where it goes instead; the import leaves any column it doesn't know.
  const notes = (await leftOutOfImport(def)).map((f) => cell(`${f.label} (add on the record)`));
  return `${[...(await companyColumns(def)).map((c) => cell(`${c.label}${c.required ? ' *' : ''}`)), ...notes].join(',')}\r\n`;
}
