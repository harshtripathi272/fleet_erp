import type { Model } from 'mongoose';
import { ForbiddenError } from '../errors/index.js';
import { currentTenant, lockedForCompany, type TenantLimits, type TenantLocks } from './context.js';

/**
 * What the platform holds a company to (multi-tenant): how many users, trucks, drivers and branches it may have,
 * and which parts of its set-up its own people may not change. A developer working on the company through the
 * platform's dashboard is held to neither.
 */

const LIMITED: Record<string, { limit: keyof TenantLimits; words: string }> = {
  users: { limit: 'users', words: 'active users' },
  vehicles: { limit: 'vehicles', words: 'trucks' },
  drivers: { limit: 'drivers', words: 'drivers' },
  branches: { limit: 'branches', words: 'branches' },
};

/** Refuses a new record past the company's limit for that master. */
export async function assertWithinLimit(master: string, model: Model<any>) {
  const rule = LIMITED[master];
  const tenant = currentTenant();
  const max = rule ? tenant.limits?.[rule.limit] : undefined;
  if (max === undefined || tenant.viaPlatform) return;
  const used = await model.countDocuments({ status: { $ne: 'archived' }, ...(master === 'users' ? { status: 'active' } : {}) });
  if (used >= max) throw new ForbiddenError(`This company may have ${max} ${rule!.words}, and has ${used}. Archive one, or ask the platform to raise the limit.`);
}

const LOCKED_MASTERS: Record<string, keyof TenantLocks> = { roles: 'roles', connections: 'connections' };
const LOCK_WORDS: Record<keyof TenantLocks, string> = {
  areas: 'Areas switched on', brand: 'Brand', roles: 'Roles', connections: 'Connections', regional: 'Regional settings', workspace: 'Desks, stages and words',
};

/** Refuses a change to a part of the set-up the platform locked for the company's own people. */
export function assertUnlocked(key: keyof TenantLocks) {
  if (lockedForCompany(key)) throw new ForbiddenError(`${LOCK_WORDS[key]} are set by the platform for this company and can't be changed here.`);
}

export function assertMasterUnlocked(master: string) {
  const key = LOCKED_MASTERS[master];
  if (key) assertUnlocked(key);
}
