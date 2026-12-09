import mongoose, { type Connection, type Model, type Schema } from 'mongoose';
import { connectionFor, currentConnection } from './context.js';

/**
 * Models that belong to the company doing the work (multi-tenant). `model(name, schema)` is a drop-in for
 * mongoose's: it returns a stand-in that, at each use, is the model compiled on the current company's database.
 * `Trip.find()`, `new Trip()`, `doc instanceof Trip` and `populate` all work as before; they only ever touch the
 * database of the company the request or job is for.
 */

const schemas = new Map<string, Schema>();
const ready = new WeakSet<Connection>();

/** Every company model, compiled on this connection (so `ref` and `populate` find each other). */
function registerAll(connection: Connection) {
  if (ready.has(connection) && Object.keys(connection.models).length >= schemas.size) return;
  for (const [name, schema] of schemas) if (!connection.models[name]) connection.model(name, schema);
  ready.add(connection);
}

function modelOn(connection: Connection, name: string): Model<any> {
  const existing = connection.models[name];
  if (existing) return existing;
  registerAll(connection);
  return connection.models[name] ?? connection.model(name, schemas.get(name)!);
}

function tenantModel(name: string, schema: Schema): Model<any> {
  if (schemas.has(name) && schemas.get(name) !== schema) throw new Error(`Model ${name} is declared twice`);
  schemas.set(name, schema);
  const resolve = () => modelOn(currentConnection(), name);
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

/** Declares a company model: mongoose's `model`, bound to the current company's database at each use. */
export const model = tenantModel as unknown as typeof mongoose.model;

/** Every company model on the current company's database, by name (in place of `mongoose.models`). */
export function companyModels(connection: Connection = currentConnection()): Record<string, Model<any>> {
  registerAll(connection);
  return connection.models as Record<string, Model<any>>;
}

/** Names of the company models (in place of `mongoose.modelNames()`). */
export function companyModelNames(): string[] {
  return [...schemas.keys()];
}

/** One company model by name on the current company's database (in place of `mongoose.model(name)`). */
export function companyModel(name: string): Model<any> {
  if (!schemas.has(name)) throw new Error(`No model named ${name}`);
  return modelOn(currentConnection(), name);
}

/** Builds a company database's indexes, so unique rules hold before its first request. */
export async function syncCompanyIndexes(dbName: string) {
  const connection = connectionFor(dbName);
  registerAll(connection);
  await Promise.all(Object.values(connection.models).map((m) => m.init()));
}
