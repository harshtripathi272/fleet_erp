import mongoose, { type Model, type Schema } from 'mongoose';
import { tenantScope } from './plugin.js';

/**
 * Company models (multi-tenant). `model(name, schema)` is mongoose's own, with the company scope added first (see
 * ./plugin.ts): every record carries its company's id and every query is limited to the current company. Declare
 * every model that holds a company's records with it, never with mongoose's `model` directly.
 */

const names = new Set<string>();

function companyModelOf(name: string, schema: Schema): Model<any> {
  schema.plugin(tenantScope);
  names.add(name);
  return mongoose.model(name, schema);
}

/** Declares a company model: mongoose's `model`, with every record kept to its company. */
export const model = companyModelOf as unknown as typeof mongoose.model;

/** Every company model, by name. */
export function companyModels(): Record<string, Model<any>> {
  return Object.fromEntries([...names].map((n) => [n, mongoose.model(n) as Model<any>]));
}

export function companyModelNames(): string[] {
  return [...names];
}

export function companyModel(name: string): Model<any> {
  if (!names.has(name)) throw new Error(`No company model named ${name}`);
  return mongoose.model(name) as Model<any>;
}

/**
 * The data move to one shared database, safe to run at every start: records from before companies were marked get
 * the first company's id, then each model's indexes are made to match its schema (the old one-company unique
 * indexes go, and the per-company ones are built).
 */
export async function syncCompanyIndexes() {
  for (const m of Object.values(companyModels())) {
    // Before the company scope existed every record was the first company's. Raw on purpose: it fixes records the scope can't see.
    await m.collection.updateMany({ tenantId: { $exists: false } }, { $set: { tenantId: 'default' } });
    await m.syncIndexes();
  }
}
