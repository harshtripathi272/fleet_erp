import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which company a piece of work is for (multi-tenant). Every company's records live in the same database, each
 * marked with its company's id (`tenantId`), and every read and write is limited to the current company (see
 * ./plugin.ts). A request, a job or a script runs "as" one company.
 *
 * With no company chosen, work runs as the default company, id "default": the one a server with a single company
 * has always had, and the one the tests and scripts use.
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
  /** The id every record of the company carries; "default" for the first company. */
  id: string;
  /** The company code people type at sign-in and that links carry: lowercase letters, digits and dashes. */
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  settings: TenantSettings;
  /** The first company (id "default"): requests that name no company go to it. */
  isDefault?: boolean;
}

export const DEFAULT_TENANT_ID = 'default';

const storage = new AsyncLocalStorage<Tenant>();
let fallback: Tenant | null = null;

/** The first company: work with no company chosen runs as it. */
export function defaultTenant(): Tenant {
  return fallback ?? { id: DEFAULT_TENANT_ID, slug: 'default', name: 'Default', status: 'active', settings: {}, isDefault: true };
}

/** The platform names the default company once it has read the list. */
export function setDefaultTenant(tenant: Tenant | null) {
  fallback = tenant;
}

/** The company this work is for. */
export function currentTenant(): Tenant {
  return storage.getStore() ?? defaultTenant();
}

/** Runs `fn` as the given company: every model inside reads and writes only its records. */
export function runAsTenant<T>(tenant: Tenant, fn: () => T): T {
  return storage.run(tenant, () => {
    const result = fn();
    // A query handed back un-run (Model.find() without await) runs here, inside the company, not later outside it.
    const query = result as unknown as { exec?: () => unknown; then?: unknown };
    return (query && typeof query.exec === 'function' && typeof query.then === 'function' ? query.exec() : result) as T;
  });
}

/** A key for anything kept in memory per company (caches, settings), so companies never see each other's. */
export function tenantKey(key = '') {
  return `${currentTenant().id}\u0000${key}`;
}

/**
 * A value kept in memory once per company: caches and settings that used to be module variables. Each company
 * gets its own; `clear` empties one company's (after its settings change) or every company's.
 */
export function perTenant<T>(init: () => T) {
  const values = new Map<string, T>();
  return {
    get(): T {
      const key = currentTenant().id;
      if (!values.has(key)) values.set(key, init());
      return values.get(key) as T;
    },
    set(value: T) {
      values.set(currentTenant().id, value);
    },
    clear(all = false) {
      if (all) values.clear();
      else values.delete(currentTenant().id);
    },
  };
}

/** Where a company's files go in a shared store: under a folder of its own, so no two companies' files mix. */
export function companyFileKey(rest: string) {
  return `${currentTenant().id}/${rest}`;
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
