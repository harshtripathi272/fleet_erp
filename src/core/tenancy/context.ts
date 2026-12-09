import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose, { type Connection } from 'mongoose';

/**
 * Which company a piece of work is for (multi-tenant). Every company has its own database on the same MongoDB
 * server; nothing of one company is stored in another's. A request, a job or a script runs "as" one company, and
 * every model (see ./model.ts) reads and writes that company's database.
 *
 * With no company chosen, work runs as the default company: the database in MONGODB_URI. That is how a copy with
 * one company has always worked, and how the tests and scripts run.
 */

export type CopyPurpose = 'demo' | 'trial' | 'production';

/** What the platform decides for one company: what used to be the copy's environment. */
export interface TenantSettings {
  copyPurpose?: CopyPurpose;
  /** Staff can act as a driver's phone, labelled "simulated". */
  driverPhoneSimulator?: boolean;
  /** The last day of a trial, YYYY-MM-DD. */
  trialEnds?: string;
}

export interface Tenant {
  /** The tenant's record id on the platform, or "default" for MONGODB_URI's own database. */
  id: string;
  /** The company code people type at sign-in and that links carry: lowercase letters, digits and dashes. */
  slug: string;
  name: string;
  dbName: string;
  status: 'active' | 'suspended';
  settings: TenantSettings;
  /** The company whose database is MONGODB_URI's own: requests that name no company go to it. */
  isDefault?: boolean;
}

const storage = new AsyncLocalStorage<Tenant>();
let fallback: Tenant | null = null;

/** The database in MONGODB_URI, as a company: work with no company chosen runs here. */
export function defaultTenant(): Tenant {
  if (fallback) return fallback;
  return { id: 'default', slug: 'default', name: 'Default', dbName: mongoose.connection.name || 'default', status: 'active', settings: {}, isDefault: true };
}

/** The platform names the default company (the first one, adopted from MONGODB_URI's database). */
export function setDefaultTenant(tenant: Tenant | null) {
  fallback = tenant;
}

/** The company this work is for. */
export function currentTenant(): Tenant {
  return storage.getStore() ?? defaultTenant();
}

/** True when the work was given a company (a request with one, or a job running for each company). */
export function hasChosenTenant() {
  return storage.getStore() !== undefined;
}

/** Runs `fn` as the given company: every model inside reads and writes its database. */
export function runAsTenant<T>(tenant: Tenant, fn: () => T): T {
  return storage.run(tenant, fn);
}

/** A key for anything kept in memory per company (caches, settings), so companies never see each other's. */
export function tenantKey(key = '') {
  return `${currentTenant().dbName}\u0000${key}`;
}

/** The connection to a company's database. They share one client and its connection pool. */
export function connectionFor(dbName: string): Connection {
  const base = mongoose.connection;
  if (!dbName || dbName === base.name) return base;
  return base.useDb(dbName, { useCache: true });
}

export function currentConnection(): Connection {
  return connectionFor(currentTenant().dbName);
}

/**
 * A value kept in memory once per company: caches and settings that used to be module variables. Each company
 * gets its own; `clear` empties one company's (after its settings change) or every company's.
 */
export function perTenant<T>(init: () => T) {
  const values = new Map<string, T>();
  return {
    get(): T {
      const key = currentTenant().dbName;
      if (!values.has(key)) values.set(key, init());
      return values.get(key) as T;
    },
    set(value: T) {
      values.set(currentTenant().dbName, value);
    },
    clear(all = false) {
      if (all) values.clear();
      else values.delete(currentTenant().dbName);
    },
  };
}

/** Where a company's files go in a shared store: under a folder of its own, so no two companies' files mix. */
export function companyFileKey(rest: string) {
  return `${currentTenant().dbName}/${rest}`;
}

/* Every company, for work that runs on a timer (reminders, the outbox, escalations) */

let lister: () => Tenant[] = () => [];
/** The platform hands its list of companies here when it starts. */
export function setTenantLister(next: () => Tenant[]) {
  lister = next;
}

/**
 * Runs `fn` once as each active company, one after another; a server with no list runs it as the default company.
 * One company's failure never stops the others: it is reported to `onError` and the next company runs.
 */
export async function forEachCompany(fn: () => Promise<unknown>, onError: (err: unknown, tenant: Tenant) => void = () => undefined) {
  const all = lister();
  // A server with a list runs only its active companies; one with no list (one company) runs the default.
  for (const tenant of all.length ? all.filter((t) => t.status === 'active') : [defaultTenant()]) {
    try {
      await runAsTenant(tenant, fn);
    } catch (err) {
      onError(err, tenant);
    }
  }
}
