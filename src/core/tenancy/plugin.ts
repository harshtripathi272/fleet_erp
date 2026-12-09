import type { Query, Schema } from 'mongoose';
import { DEFAULT_TENANT_ID, currentTenant } from './context.js';

/**
 * Keeps every company's records apart in the one shared database (multi-tenant). Each company model gets:
 *
 * - a `tenantId` on every record, set from the company doing the work and never changed afterwards;
 * - every query (find, count, update, delete, distinct, findOneAnd…) and aggregate limited to that company, whatever
 *   filter the caller gave, so a forgotten filter can't reach another company's records;
 * - its indexes led by `tenantId`, so "unique" means unique within a company (two companies can both have truck
 *   T001), and lookups stay fast as companies are added;
 * - records whose id is a word ("finance", a numbering series) kept apart too, by prefixing the word with the
 *   company's id (the first company keeps the plain word, as before).
 *
 * Work outside a request runs as the default company (see context.ts). Code that goes around Mongoose
 * (`Model.collection…`) must add `tenantId` itself; there are only a few such places, each commented.
 */

const QUERIES = [
  'countDocuments', 'deleteMany', 'deleteOne', 'distinct', 'find', 'findOne', 'findOneAndDelete', 'findOneAndReplace',
  'findOneAndUpdate', 'replaceOne', 'updateMany', 'updateOne',
] as const;

const prefixOf = (id: string) => (id === DEFAULT_TENANT_ID ? '' : `${id}|`);
/** A word id as stored for the current company. */
export function scopedWordId(key: string, id = currentTenant().id) {
  const prefix = prefixOf(id);
  return prefix && !key.startsWith(prefix) ? `${prefix}${key}` : key;
}

/** Word ids anywhere in a filter, including inside $or, $and and $nor. */
function scopeFilterIds(filter: Record<string, unknown>, id: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...filter };
  if ('_id' in out) out._id = scopeIdFilter(out._id, id);
  for (const op of ['$or', '$and', '$nor']) {
    if (Array.isArray(out[op])) out[op] = (out[op] as Record<string, unknown>[]).map((f) => (f && typeof f === 'object' ? scopeFilterIds(f, id) : f));
  }
  return out;
}

function scopeIdFilter(value: unknown, id: string): unknown {
  if (typeof value === 'string') return scopedWordId(value, id);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const op of ['$eq', '$ne']) if (typeof out[op] === 'string') out[op] = scopedWordId(out[op] as string, id);
    for (const op of ['$in', '$nin']) if (Array.isArray(out[op])) out[op] = (out[op] as unknown[]).map((v) => (typeof v === 'string' ? scopedWordId(v, id) : v));
    return out;
  }
  return value;
}

/** An update may never move a record to another company. */
function stripTenant(update: Record<string, unknown> | null | undefined) {
  if (!update) return;
  delete update.tenantId;
  for (const op of ['$set', '$unset', '$setOnInsert', '$rename', '$inc', '$push', '$addToSet', '$pull', '$min', '$max', '$mul', '$currentDate']) {
    const part = update[op] as Record<string, unknown> | undefined;
    if (part && typeof part === 'object') delete part.tenantId;
  }
}

export function tenantScope(schema: Schema) {
  if (schema.path('tenantId')) return;
  const wordIds = schema.path('_id')?.instance === 'String';

  schema.add({ tenantId: { type: String, required: true, immutable: true, default: () => currentTenant().id } });

  // Indexes: every one led by tenantId, except expiring (TTL) ones, which must stay on one field.
  schema.eachPath((path, type) => {
    const t = type as unknown as { _index?: unknown };
    const index = t._index;
    if (path === '_id' || path === 'tenantId' || !index) return;
    const options = typeof index === 'object' ? { ...(index as Record<string, unknown>) } : {};
    if ('expires' in options || 'expireAfterSeconds' in options) return;
    t._index = null;
    const keys = typeof index === 'string' ? { [path]: index } : { [path]: (options.type as string | undefined) ?? 1 };
    delete options.type;
    schema.index({ tenantId: 1, ...keys }, perCompany(options, path));
  });
  // Paths inside arrays and sub-records keep their own index settings: those are led by tenantId too.
  scopeNestedIndexes(schema, schema, '');
  const declared = (schema as unknown as { _indexes: [Record<string, unknown>, Record<string, unknown>][] })._indexes;
  for (const entry of declared) {
    const [fields, options = {}] = entry;
    if ('tenantId' in fields || 'expireAfterSeconds' in options || 'expires' in options) continue;
    entry[0] = { tenantId: 1, ...fields };
    entry[1] = perCompany(options, Object.keys(fields)[0]!);
  }
  schema.index({ tenantId: 1, _id: 1 });

  schema.pre(QUERIES as unknown as RegExp, function (this: Query<unknown, unknown>) {
    const id = currentTenant().id;
    if (wordIds) {
      this.setQuery(scopeFilterIds(this.getFilter() as Record<string, unknown>, id));
    }
    this.where({ tenantId: id });
    const update = this.getUpdate() as Record<string, unknown> | null;
    if (update) {
      stripTenant(update);
      // A replacement keeps its company.
      if (!Object.keys(update).some((k) => k.startsWith('$')) && ['replaceOne', 'findOneAndReplace'].includes((this as unknown as { op?: string }).op ?? '')) update.tenantId = id;
    }
  });
  // Bulk writes carry their own filters, past the query hooks: refused until one is needed and scoped.
  for (const op of ['bulkWrite', 'bulkSave'] as const) {
    schema.pre(op as never, function () {
      throw new Error(`${op} is not limited to one company; use the single-record operations`);
    });
  }
  schema.pre('estimatedDocumentCount', function () {
    throw new Error('estimatedDocumentCount counts every company; use countDocuments');
  });
  schema.pre('aggregate', function () {
    const id = currentTenant().id;
    const pipeline = this.pipeline() as unknown as Record<string, unknown>[];
    const first = pipeline[0] as { $geoNear?: { query?: Record<string, unknown> } } | undefined;
    if (first?.$geoNear) first.$geoNear.query = { ...(first.$geoNear.query ?? {}), tenantId: id };
    else pipeline.unshift({ $match: { tenantId: id } });
  });
  schema.pre('save', function () {
    const id = currentTenant().id;
    const doc = this as unknown as { isNew: boolean; tenantId?: string; _id?: unknown };
    if (doc.isNew) {
      // A new record is always the current company's, whatever the caller put in it.
      doc.tenantId = id;
      if (wordIds && typeof doc._id === 'string') doc._id = scopedWordId(doc._id, id);
      return;
    }
    if (doc.tenantId !== id) throw new Error('This record belongs to another company');
  });
  schema.pre('insertMany', function (this: unknown, ...args: unknown[]) {
    const docs = args.find(Array.isArray) as Record<string, unknown>[] | undefined;
    const id = currentTenant().id;
    for (const d of docs ?? []) {
      if (d && typeof d === 'object') {
        d.tenantId = id;
        if (wordIds && typeof d._id === 'string') d._id = scopedWordId(d._id, id);
      }
    }
  });
}

type IndexedType = { _index?: unknown; schema?: Schema; embeddedSchemaType?: { _index?: unknown } };

function scopeNestedIndexes(root: Schema, schema: Schema, prefix: string) {
  schema.eachPath((path, type) => {
    const t = type as unknown as IndexedType;
    const full = `${prefix}${path}`;
    // A list of plain values (tags: [{ type: String, index: true }]).
    const element = t.embeddedSchemaType;
    if (element?._index && full) moveIndex(root, element, full);
    // A sub-record or a list of them: their own paths, and indexes declared on their schema.
    if (t.schema && path !== '_id') {
      if (prefix) moveIndex(root, t, full);
      t.schema.eachPath((sub, subType) => {
        const st = subType as unknown as IndexedType;
        if (sub !== '_id' && st._index) moveIndex(root, st, `${full}.${sub}`);
      });
      scopeNestedIndexes(root, t.schema, `${full}.`);
    }
  });
}

function moveIndex(root: Schema, t: IndexedType, path: string) {
  const index = t._index;
  if (!index) return;
  const options = typeof index === 'object' ? { ...(index as Record<string, unknown>) } : {};
  if ('expires' in options || 'expireAfterSeconds' in options) return;
  t._index = null;
  const keys = typeof index === 'string' ? { [path]: index } : { [path]: (options.type as string | undefined) ?? 1 };
  delete options.type;
  root.index({ tenantId: 1, ...keys }, perCompany(options, path));
}

/**
 * A unique index within a company. "sparse" means nothing once tenantId leads the index (every record has it), so
 * it becomes "only records that have the field", which is what it meant.
 */
function perCompany(options: Record<string, unknown>, path: string) {
  const out = { ...options };
  if (out.sparse) {
    delete out.sparse;
    if (out.unique && !out.partialFilterExpression) out.partialFilterExpression = { [path]: { $exists: true } };
  }
  return out;
}
