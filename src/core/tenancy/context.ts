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

/** How many of each a company may have; a missing figure has no limit. */
export interface TenantLimits { users?: number; vehicles?: number; drivers?: number; branches?: number }
export const LIMIT_KEYS = ['users', 'vehicles', 'drivers', 'branches'] as const;

/** Parts of a company's set-up only the platform may change; the company's own people see them but can't edit. */
export interface TenantLocks { areas?: boolean; brand?: boolean; roles?: boolean; connections?: boolean; regional?: boolean; workspace?: boolean }
export const LOCK_KEYS = ['areas', 'brand', 'roles', 'connections', 'regional', 'workspace'] as const;

/**
 * The services the platform shares from its own keys (#394): Google's map, Google road routes and address search, and
 * the platform's e-mail server. Each is on for every company unless the platform switches it off for one; a company's
 * own connection always comes first.
 */
export const SHARED_KEYS = ['maps', 'routing', 'email'] as const;
export type SharedKey = (typeof SHARED_KEYS)[number];
export type TenantShared = { [K in SharedKey]?: boolean };

export type TenantStatus = 'active' | 'read-only' | 'suspended';

export interface Tenant {
  /** The id every record of the company carries; "default" for the first company. */
  id: string;
  /** The company code people type at sign-in and that links carry: lowercase letters, digits and dashes. */
  slug: string;
  name: string;
  /** Read-only: people sign in and see everything, and nothing can be changed. Suspended: nobody gets in. */
  status: TenantStatus;
  /** Why it is read-only, when it is (the platform's reason, or "The trial ended on …"). */
  readOnlyReason?: string;
  settings: TenantSettings;
  /** The first company (id "default"): requests that name no company go to it. */
  isDefault?: boolean;
  limits?: TenantLimits;
  /** The areas the company may switch on; missing, every area. */
  allowedAreas?: string[];
  locks?: TenantLocks;
  /** Shared services switched off for this company; missing or true: on. */
  shared?: TenantShared;
  /** A notice shown at the top of every screen of the company. */
  banner?: { text: string; tone: 'info' | 'warning' } | null;
  /** A database of its own on the same cluster; missing, the shared database. */
  database?: string;
  /** Set while the platform's dashboard works on the company: locks and limits don't stop a developer. */
  viaPlatform?: boolean;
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

/** Whether the current company may use one of the platform's shared services. */
export const usesShared = (key: SharedKey) => currentTenant().shared?.[key] !== false;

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

/** Runs `fn` as the company on behalf of the platform: what it locked for the company's people, a developer may still change. */
export function runAsPlatform<T>(tenant: Tenant, fn: () => T): T {
  return runAsTenant({ ...tenant, viaPlatform: true }, fn);
}

/** Whether the platform locked this part of the current company's set-up against its own people. */
export const lockedForCompany = (key: keyof TenantLocks) => Boolean(currentTenant().locks?.[key]) && !currentTenant().viaPlatform;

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
  // A read-only company changes nothing, so its timers (reminders, escalations, sends) wait too.
  for (const tenant of all.length ? all.filter((t) => t.status === 'active') : [defaultTenant()]) {
    try {
      await runAsTenant(tenant, fn);
    } catch (err) {
      onError(err, tenant);
    }
  }
}
