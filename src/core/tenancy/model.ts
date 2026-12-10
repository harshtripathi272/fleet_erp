import mongoose, { type Connection, type Model, type Schema } from 'mongoose';
import { currentTenant } from './context.js';
import { tenantScope } from './plugin.js';

/**
 * Company models (multi-tenant). `model(name, schema)` is mongoose's own, with the company scope added first (see
 * ./plugin.ts): every record carries its company's id and every query is limited to the current company. Declare
 * every model that holds a company's records with it, never with mongoose's `model` directly.
 *
 * Every company shares one database unless the platform gives it one of its own (`Tenant.database`, on the same
 * cluster). The model handed back is then a stand-in that, at each use, is the model on the current company's
 * database: `Trip.find()`, `new Trip()`, `doc instanceof Trip` and `populate` work the same either way.
 */

const schemas = new Map<string, Schema>();

/** The database the current company's records are in: the shared one, or its own. */
export function currentConnection(): Connection {
  const own = currentTenant().database;
  return own ? connectionFor(own) : mongoose.connection;
}

/** A company database of its own, on the shared database's cluster and sign-in. */
export function connectionFor(database: string): Connection {
  return mongoose.connection.useDb(database, { useCache: true });
}

/** Every company model compiled on this connection, so `ref` and `populate` find each other there. */
function registerAll(connection: Connection) {
  if (connection === mongoose.connection) return;
  for (const [name, schema] of schemas) if (!connection.models[name]) connection.model(name, schema);
}

function modelOn(connection: Connection, name: string): Model<any> {
  if (connection === mongoose.connection) return mongoose.model(name) as Model<any>;
  if (!connection.models[name]) registerAll(connection);
  return connection.models[name] as Model<any>;
}

function companyModelOf(name: string, schema: Schema): Model<any> {
  if (schemas.has(name)) throw new Error(`Model ${name} is declared twice`);
  schema.plugin(tenantScope);
  schemas.set(name, schema);
  const shared = mongoose.model(name, schema) as Model<any>;
  const resolve = (): Model<any> => (currentTenant().database ? modelOn(currentConnection(), name) : shared);
  // The target is only a shape for the proxy (a constructible function); every use goes to the company's model.
  const target = function companyModel() {} as unknown as Model<any>;
  return new Proxy(target, {
    get(_t, prop) {
      const real = resolve() as unknown as Record<PropertyKey, unknown>;
      const value = Reflect.get(real, prop, real);
      return typeof value === 'function' && prop !== 'prototype' && prop !== 'constructor' ? (value as (...a: unknown[]) => unknown).bind(real) : value;
    },
    set(_t, prop, value) {
      return Reflect.set(resolve() as object, prop, value);
    },
    has(_t, prop) {
      return Reflect.has(resolve() as object, prop);
    },
    construct(_t, args) {
      return Reflect.construct(resolve() as unknown as new (...a: unknown[]) => object, args);
    },
    apply(_t, thisArg, args) {
      return Reflect.apply(resolve() as unknown as (...a: unknown[]) => unknown, thisArg, args);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve() as object);
    },
  });
}

/** Declares a company model: mongoose's `model`, with every record kept to its company. */
export const model = companyModelOf as unknown as typeof mongoose.model;

/** Every company model on the current company's database, by name. */
export function companyModels(connection: Connection = currentConnection()): Record<string, Model<any>> {
  return Object.fromEntries([...schemas.keys()].map((n) => [n, modelOn(connection, n)]));
}

export function companyModelNames(): string[] {
  return [...schemas.keys()];
}

export function companyModel(name: string): Model<any> {
  if (!schemas.has(name)) throw new Error(`No company model named ${name}`);
  return modelOn(currentConnection(), name);
}

/**
 * The data move to one shared database, safe to run at every start: records from before companies were marked get
 * the first company's id, then each model's indexes are made to match its schema (the old one-company unique
 * indexes go, and the per-company ones are built).
 */
export async function syncCompanyIndexes() {
  for (const m of Object.values(companyModels(mongoose.connection))) {
    // Before the company scope existed every record was the first company's. Raw on purpose: it fixes records the scope can't see.
    await m.collection.updateMany({ tenantId: { $exists: false } }, { $set: { tenantId: 'default' } });
    await m.syncIndexes();
  }
}

/** Builds a company database's indexes (one the platform gave a company of its own). */
export async function syncDatabaseIndexes(database: string) {
  for (const m of Object.values(companyModels(connectionFor(database)))) await m.syncIndexes();
}
