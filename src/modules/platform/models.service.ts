import mongoose from 'mongoose';
import { audit } from '../../core/masters/audit.js';
import { getMaster } from '../../core/masters/registry.js';
import type { Plain } from '../../core/masters/types.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { AREAS, DEFAULT_AREAS } from '../company/areaList.js';
import { workspace } from '../company/workspace.js';
import { fromInstallation } from '../setup/setup.service.js';

/**
 * Model companies (multi-tenant): a company kept to start new ones of its kind from, a fuel tanker company or a
 * flatbed one. Its set-up travels, never its records or people. Most of the set-up is in the company file
 * (copy.service.ts); the set-up kept as records (approval policies, document types, message templates and the
 * rules that send them) is copied here, each record matched by its code so a second copy updates instead of
 * doubling, and every link between records pointed at the new company's own records.
 */

/** Set-up kept as records, by the part of the copy that carries it, in the order they must be copied. */
export const RECORD_PARTS = {
  documents: ['document-types', 'consignment-document-types', 'pod-types'],
  messages: ['message-templates', 'notification-rules'],
  approvals: ['approval-policies'],
} as const;
export type RecordPart = keyof typeof RECORD_PARTS;
export const RECORD_PART_KEYS = Object.keys(RECORD_PARTS) as RecordPart[];

/** Records a copied record may point at, copied along when the new company has none with that code. */
const PULLED = new Set(['currencies', 'countries', 'pod-types', 'consignment-document-types', 'document-types', 'message-templates']);
/** Never copied, and links to them are dropped: people belong to their own company. */
const PEOPLE = new Set(['users', 'drivers', 'parties', 'customers', 'vehicles']);
const SYSTEM = ['_id', 'tenantId', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy', 'version', '__v'];

export interface RecordCopyResult { master: string; label: string; added: number; updated: number; skipped: { name: string; why: string }[] }

class Skip extends Error {}

const identityField = (master: string) => (master === 'roles' ? 'key' : 'code');
const nameOf = (r: Plain) => String(r.name ?? r.code ?? r.key ?? r._id);
const { EJSON } = mongoose.mongo.BSON;
/** A deep copy that keeps ids and dates as they are. */
const clone = <T>(v: T): T => EJSON.parse(EJSON.stringify(v, { relaxed: false })) as T;
/** A second way to find the same record, where the master holds it unique another way (one template per event and channel). */
const SAME_AS: Record<string, string[]> = { 'message-templates': ['event', 'channel', 'audience', 'language'] };

/** Changes every value at a dotted path, through arrays on the way. `undefined` from `fn` removes an array entry. */
async function mapPath(node: unknown, parts: string[], fn: (value: unknown) => Promise<unknown>): Promise<unknown> {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const item of node) {
      const next = await mapPath(item, parts, fn);
      if (next !== DROP) out.push(next);
    }
    return out;
  }
  if (typeof node !== 'object') return node;
  const [head, ...rest] = parts as [string, ...string[]];
  const obj = node as Plain;
  if (!(head in obj) || obj[head] === null || obj[head] === undefined) return node;
  if (!rest.length) {
    const value = obj[head];
    if (Array.isArray(value)) {
      const mapped = [];
      for (const v of value) { const m = await fn(v); if (m !== DROP) mapped.push(m); }
      obj[head] = mapped;
      return obj;
    }
    const m = await fn(value);
    // A single link to a person, inside a list entry: the entry goes (a notification's recipient who is a person).
    if (m === DROP) return DROP;
    obj[head] = m;
    return obj;
  }
  const inner = await mapPath(obj[head], rest, fn);
  if (inner === DROP) return DROP;
  obj[head] = inner;
  return obj;
}
const DROP = Symbol('drop');

/**
 * Copies the records of these masters from one company to another. A record with the same code in the target is
 * brought in line with the source's; a new one is added. A record that can't stand without a person or a record
 * the target lacks is left out, with the reason.
 */
export async function copyRecords(from: Tenant, to: Tenant, masters: readonly string[], fromName = from.name): Promise<RecordCopyResult[]> {
  const results: RecordCopyResult[] = [];
  // Source id → target id, per master, so a record linked twice is resolved once.
  const mapped = new Map<string, string>();

  async function targetIdFor(master: string, sourceId: unknown, depth: number): Promise<string> {
    const key = `${master}:${String(sourceId)}`;
    const known = mapped.get(key);
    if (known) return known;
    const def = getMaster(master);
    if (!def) throw new Skip(`it points at ${master}, which this server doesn't have`);
    const source = await runAsPlatform(from, () => def.model.findById(sourceId).lean<Plain>());
    if (!source) throw new Skip(`it points at a ${def.singular.toLowerCase()} that no longer exists`);
    const field = identityField(master);
    const identity = source[field];
    const found = identity ? await runAsPlatform(to, () => def.model.findOne({ [field]: identity }).select('_id').lean<Plain>()) : null;
    if (found) { mapped.set(key, String(found._id)); return String(found._id); }
    if (!PULLED.has(master) || depth > 2) throw new Skip(`it needs the ${def.singular.toLowerCase()} "${nameOf(source)}", which ${to.name} doesn't have`);
    const id = await put(master, source, depth + 1, null);
    mapped.set(key, id);
    return id;
  }

  /** Adds or updates one record in the target; returns its id there. */
  async function put(master: string, source: Plain, depth: number, result: RecordCopyResult | null): Promise<string> {
    const def = getMaster(master)!;
    let data = clone(source);
    let person = false;
    for (const ref of def.refs ?? []) {
      if (ref.usageOnly) continue;
      data = (await mapPath(data, ref.path.split('.'), async (value) => {
        if (value === null || value === undefined || value === '') return value;
        if (PEOPLE.has(ref.target)) { person = true; return DROP; }
        return targetIdFor(ref.target, value, depth);
      })) as Plain;
      if ((data as unknown) === DROP) throw new Skip('it names a person, and people are never copied');
      // A list left empty by taking its people out (an approval with only a person on it) can't stand.
      const head = ref.path.split('.')[0]!;
      if (PEOPLE.has(ref.target) && Array.isArray(source[head]) && (source[head] as unknown[]).length && !(data[head] as unknown[] | undefined)?.length) {
        throw new Skip('it names a person, and people are never copied');
      }
    }
    for (const k of SYSTEM) delete data[k];
    const field = identityField(master);
    return runAsPlatform(to, async () => {
      const same = SAME_AS[master];
      const existing = (data[field] ? await def.model.findOne({ [field]: data[field] }).lean<Plain>() : null)
        ?? (same ? await def.model.findOne({ ...Object.fromEntries(same.map((k) => [k, data[k] ?? null])), status: 'active' }).lean<Plain>() : null);
      // The master's own checks, as if it were typed in: an approval level left without its person fails here.
      if (def.prepare) {
        try {
          const ready = await def.prepare(clone(data), existing ? { mode: 'update', id: String(existing._id), existing } : { mode: 'create' });
          if (ready) data = ready;
        } catch (err) {
          if (person) throw new Skip('it names a person, and people are never copied');
          const message = (err as Error).message;
          const details = (err as { details?: Record<string, string[]> }).details;
          throw new Skip(details ? `${message}: ${Object.values(details).flat().join('; ')}` : message);
        }
      }
      if (existing) {
        await def.model.updateOne({ _id: existing._id }, { $set: data, $inc: { version: 1 } });
        await audit({ entity: master, entityId: existing._id, action: 'update', summary: `Set up like the model company ${fromName}` });
        if (result) result.updated += 1;
        return String(existing._id);
      }
      const created = await def.model.create(data).catch((err: { code?: number }) => {
        if (err.code === 11000) throw new Skip(`${to.name} already has a ${def.singular.toLowerCase()} like it`);
        throw err;
      });
      await audit({ entity: master, entityId: created._id, action: 'create', summary: `Copied from the model company ${fromName}` });
      if (result) result.added += 1;
      return String(created._id);
    });
  }

  for (const master of masters) {
    const def = getMaster(master);
    if (!def) continue;
    const result: RecordCopyResult = { master, label: def.label, added: 0, updated: 0, skipped: [] };
    const rows = await runAsPlatform(from, () => def.model.find({ status: { $ne: 'archived' } }).sort({ createdAt: 1 }).lean<Plain[]>());
    for (const row of rows) {
      try {
        mapped.set(`${master}:${String(row._id)}`, await put(master, row, 0, result));
      } catch (err) {
        if (!(err instanceof Skip)) throw err;
        result.skipped.push({ name: nameOf(row), why: err.message });
      }
    }
    results.push(result);
  }
  return results;
}

/* What a copy would carry */

export interface PreviewPart { key: string; title: string; items: string[]; empty: string; onByDefault: boolean }

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** A regional setting in words: "Dates written DD/MM/YYYY", "Financial year from April". */
function regionalWords(key: string, value: unknown) {
  switch (key) {
    case 'dateFormat': return `Dates written ${String(value)}`;
    case 'fiscalYearStartMonth': return `Financial year from ${MONTH[Number(value) - 1] ?? String(value)}`;
    case 'timezone': return `Time zone ${String(value)}`;
    case 'timeFormat': return value === '12h' ? '12-hour clock' : '24-hour clock';
    case 'firstDayOfWeek': return `Weeks start on ${String(value).replace(/^./, (c) => c.toUpperCase())}`;
    case 'phoneCountryCode': return `Phone numbers ${String(value)}`;
    default: return `${key.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase())}: ${String(value)}`;
  }
}

const names = (rows: Plain[]) => rows.map(nameOf).sort((a, b) => a.localeCompare(b));

/** What starting a company from this one would copy, part by part, in words, and what never travels. */
export async function modelPreview(tenant: Tenant) {
  return runAsPlatform(tenant, async () => {
    const [{ file }, ws] = await Promise.all([fromInstallation(), workspace()]);
    const f = file as Plain & { areas?: string[]; roles?: Plain[]; masters?: { fields?: Plain[]; customMasters?: Plain[]; lists?: Plain[]; layouts?: Plain[] }; regional?: Plain; brand?: Plain; connectionRules?: Plain; selfSignUp?: boolean };
    const count = async (master: string) => {
      const def = getMaster(master);
      return def ? def.model.find({ status: { $ne: 'archived' } }).select('code name key').lean<Plain[]>() : [];
    };
    const [approvals = [], documentTypes = [], cargoDocs = [], podTypes = [], templates = [], rules = []] = await Promise.all(
      ['approval-policies', 'document-types', 'consignment-document-types', 'pod-types', 'message-templates', 'notification-rules'].map(count),
    );
    const areasOn = f.areas ?? DEFAULT_AREAS;
    const fieldsBy = new Map<string, number>();
    for (const fd of f.masters?.fields ?? []) fieldsBy.set(String(fd.entity), (fieldsBy.get(String(fd.entity)) ?? 0) + 1);
    const masterLabel = (key: string) => getMaster(key)?.label ?? key;
    const renamed = Object.entries(ws.words).filter(([k, w]) => w.singular !== (ws.terms as Record<string, { singular: string }>)[k]?.singular).map(([k, w]) => `${(ws.terms as Record<string, { singular: string }>)[k]?.singular} is called ${w.singular}`);
    const parts: PreviewPart[] = [
      { key: 'areas', title: 'Areas switched on', items: AREAS.filter((a) => areasOn.includes(a.key) && !('always' in a && a.always)).map((a) => a.name), empty: 'Only the masters', onByDefault: true },
      {
        key: 'workflow', title: 'Trip stages, words, desks and how trips and maintenance work', onByDefault: true, empty: 'The defaults',
        items: [
          ...ws.stages.filter((s) => s.optional).map((s) => `${s.name} stage ${s.switchedOff ? 'off' : 'on'}`),
          ...renamed,
          `Desks: ${ws.desks.map((d) => d.name).join(', ')}`,
          'Trip, maintenance and freight settings',
        ],
      },
      { key: 'roles', title: 'Roles', items: names((f.roles ?? []) as Plain[]), empty: 'Only the built-in roles', onByDefault: true },
      {
        key: 'masters', title: 'Own fields, lists, own masters and layouts', onByDefault: true, empty: 'None of its own',
        items: [
          ...[...fieldsBy].map(([entity, n]) => `${n} own field${n === 1 ? '' : 's'} on ${masterLabel(entity)}`),
          ...(f.masters?.customMasters ?? []).map((m) => `Own master: ${String(m.name)}`),
          ...(f.masters?.lists ?? []).map((l) => `List: ${String(l.name)}`),
          ...((f.masters?.layouts ?? []).length ? [`Form layouts for ${(f.masters?.layouts ?? []).length} masters`] : []),
        ],
      },
      { key: 'approvals', title: 'Approval policies', items: names(approvals), empty: 'None', onByDefault: true },
      { key: 'documents', title: 'Document types', items: [...names(documentTypes), ...names(cargoDocs).map((n) => `${n} (consignments)`), ...names(podTypes).map((n) => `${n} (delivery proof)`)], empty: 'None', onByDefault: true },
      { key: 'messages', title: 'Message templates and when they are sent', items: [`${templates.length} message template${templates.length === 1 ? '' : 's'}`, `${rules.length} notification rule${rules.length === 1 ? '' : 's'}`], empty: 'None', onByDefault: true },
      { key: 'regional', title: 'Regional settings', items: Object.entries(f.regional ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => regionalWords(k, v)), empty: 'The country\'s', onByDefault: true },
      { key: 'rules', title: 'Which connections it may use, and self sign-up', items: [...Object.keys(f.connectionRules ?? {}).map((k) => `Rules for ${k}`), ...(f.selfSignUp ? ['Self sign-up on'] : [])], empty: 'No rules', onByDefault: true },
      { key: 'brand', title: 'Brand: product name, logo, colours and watermark', items: [f.brand?.productName ? `Product name ${String(f.brand.productName)}` : '', ...Object.keys((f.brand?.files ?? {}) as Plain).map((k) => `The ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}`)].filter(Boolean), empty: 'None', onByDefault: false },
    ];
    return {
      parts,
      never: [
        'Trips, consignments, customers, trucks, drivers, places and every other record',
        'People, their sign-ins and passwords',
        'Connections and their secrets',
        'Uploaded files, except a brand logo when Brand is copied',
        'The company\'s name, address and other details',
      ],
    };
  });
}
