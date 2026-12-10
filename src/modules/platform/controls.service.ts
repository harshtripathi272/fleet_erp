import mongoose from 'mongoose';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors/index.js';
import { create as createRecord, update as updateRecord } from '../../core/masters/service.js';
import type { Plain } from '../../core/masters/types.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { companyModels, connectionFor, syncDatabaseIndexes } from '../../core/tenancy/model.js';
import { listAuditLogs } from '../audit/audit.service.js';
import { supportSession } from '../auth/auth.service.js';
import { Session } from '../auth/session.model.js';
import { AREAS } from '../company/areaList.js';
import { clearAreasCache } from '../company/areas.js';
import { getCompany, saveCompany } from '../company/company.service.js';
import { refreshRegional } from '../company/regional.js';
import { connectionDefinition, connectionRules, kindsStatus, saveConnectionRules, testConnection } from '../connections/connections.service.js';
import { Connection } from '../connections/connection.model.js';
import { getSettings, saveSettings } from '../finance/settings.service.js';
import { knownResources, roleDefinition } from '../roles/roles.service.js';
import { Role } from '../roles/role.model.js';
import { fromInstallation } from '../setup/setup.service.js';
import { buildSnapshot } from '../setup/snapshot.js';
import { User } from '../users/user.model.js';
import { createUser, revokeSessions, setPassword, unlockUser, userDefinition } from '../users/users.service.js';
import { Tenants } from './platform.models.js';
import { loadTenants, tenantById } from './tenants.service.js';

/**
 * Everything the platform's dashboard does inside one company (multi-tenant), on behalf of a developer: its
 * settings, people, roles, connections, records, jobs and database. Each runs as the company through
 * runAsPlatform, so what the platform locked for the company's own people does not stop a developer.
 */

const as = <T>(tenant: Tenant, fn: () => Promise<T>) => runAsPlatform(tenant, fn);

/* Settings */

export const companySettings = (t: Tenant) => as(t, getCompany);
export const saveCompanySettings = (t: Tenant, input: Plain) => as(t, async () => {
  const saved = await saveCompany(input);
  clearAreasCache();
  await refreshRegional();
  return saved;
});
export const financeSettings = (t: Tenant) => as(t, getSettings);
export const saveFinanceSettings = (t: Tenant, input: Plain) => as(t, () => saveSettings(input as never));

export const areas = (t: Tenant) => as(t, async () => {
  const company = await getCompany().catch(() => null) as Plain | null;
  const chosen = (company?.modules as string[] | undefined) ?? null;
  return AREAS.map((a) => ({
    key: a.key, name: a.name, state: a.state, always: 'always' in a && Boolean(a.always),
    allowed: !t.allowedAreas || t.allowedAreas.includes(a.key), on: Boolean(('always' in a && a.always) || chosen?.includes(a.key)),
  }));
});

/* People */

export const users = (t: Tenant) => as(t, async () => {
  const [list, roles] = await Promise.all([
    User.find().sort({ createdAt: 1 }).select('name email phone status roleIds lastLoginAt lockedUntil failedLoginCount mustChangePassword createdAt version').lean<Plain[]>(),
    Role.find().select('key name').lean<Plain[]>(),
  ]);
  const roleName = new Map(roles.map((r) => [String(r._id), String(r.name)]));
  return list.map((u) => ({
    id: String(u._id), name: u.name, email: u.email, phone: u.phone ?? null, status: u.status,
    roles: ((u.roleIds as unknown[]) ?? []).map((id) => ({ id: String(id), name: roleName.get(String(id)) ?? 'Unknown role' })),
    lastLoginAt: u.lastLoginAt ?? null, locked: Boolean(u.lockedUntil && new Date(u.lockedUntil as Date) > new Date()),
    mustChangePassword: Boolean(u.mustChangePassword), createdAt: u.createdAt, version: u.version,
  }));
});

export const addUser = (t: Tenant, input: { name: string; email: string; roleIds: string[]; password?: string }) => as(t, () => createUser(input, {}));

export const resetUserPassword = (t: Tenant, userId: string, password: string) => as(t, async () => {
  await setPassword(userId, password, {});
  return { reset: true };
});
export const unlock = (t: Tenant, userId: string) => as(t, async () => { await unlockUser(userId); return { unlocked: true }; });
export const signOutUser = (t: Tenant, userId: string) => as(t, async () => { await revokeSessions(userId); return { signedOut: true }; });

async function userVersion(userId: string) {
  if (!mongoose.isValidObjectId(userId)) throw new NotFoundError('No such user');
  const user = await User.findById(userId).select('version').lean<{ version?: number }>();
  if (!user) throw new NotFoundError('No such user');
  return user.version;
}
export const setUserStatus = (t: Tenant, userId: string, status: 'active' | 'disabled') => as(t, async () =>
  updateRecord(userDefinition, userId, { status, version: await userVersion(userId) }, {}));
export const setUserRoles = (t: Tenant, userId: string, roleIds: string[]) => as(t, async () =>
  updateRecord(userDefinition, userId, { roleIds, version: await userVersion(userId) }, {}));

/** Opens the company as this person, for support: both logs record it. */
export const openAs = (t: Tenant, userId: string, client: { ip?: string; userAgent?: string }, developerEmail: string) =>
  as(t, () => supportSession(new mongoose.Types.ObjectId(userId), client, developerEmail));

/** Sign-ins of the last days: who, from where, when last used, and whether still open. */
export const sessions = (t: Tenant) => as(t, async () => {
  const list = await Session.find().sort({ createdAt: -1 }).limit(300).lean<Plain[]>();
  const people = new Map((await User.find({ _id: { $in: list.map((s) => s.userId) as never[] } }).select('name email').lean<Plain[]>()).map((u) => [String(u._id), u]));
  return list.map((s) => ({
    id: String(s._id), user: people.get(String(s.userId)) ? { name: people.get(String(s.userId))!.name, email: people.get(String(s.userId))!.email } : null,
    ip: s.ip ?? null, userAgent: s.userAgent ?? null, createdAt: s.createdAt, lastUsedAt: s.lastUsedAt ?? null, open: !s.revokedAt && (!s.expiresAt || new Date(s.expiresAt as Date) > new Date()),
    revokedReason: s.revokedReason ?? null,
  }));
});

/* Roles */

export const roles = (t: Tenant) => as(t, async () => ({
  roles: (await Role.find().sort({ isSystem: -1, name: 1 }).lean<Plain[]>()).map((r) => ({ id: String(r._id), key: r.key, name: r.name, description: r.description ?? null, isSystem: Boolean(r.isSystem), status: r.status, permissions: r.permissions, version: r.version })),
  resources: knownResources(),
}));
export const addRole = (t: Tenant, input: Plain) => as(t, () => createRecord(roleDefinition, input, {}));
export const changeRole = (t: Tenant, roleId: string, input: Plain) => as(t, () => updateRecord(roleDefinition, roleId, input, {}));

/* Connections */

export const connections = (t: Tenant) => as(t, async () => ({
  connections: (await Connection.find().sort({ kind: 1, code: 1 }).lean<Plain[]>()).map((c) => ({
    id: String(c._id), code: c.code, name: c.name, kind: c.kind, provider: c.provider, enabled: Boolean(c.enabled), status: c.status,
    settings: c.settings ?? {}, secrets: Object.keys((c.secrets as Plain | undefined) ?? {}), secretNames: c.secrets ?? {},
    secretsSet: Object.fromEntries(Object.entries((c.secrets as Record<string, string> | undefined) ?? {}).map(([k, env]) => [k, Boolean(process.env[env])])),
    lastTest: c.lastTest ?? null, lastError: c.lastError ?? null, lastUsedAt: c.lastUsedAt ?? null, version: c.version,
  })),
  kinds: await kindsStatus(),
  rules: await connectionRules(),
}));
export const setConnectionRules = (t: Tenant, rules: Record<string, { providers?: string[]; locked?: boolean }>) => as(t, async () => { await saveConnectionRules(rules); return connectionRules(); });
export const testOne = (t: Tenant, connectionId: string, to?: string) => as(t, () => testConnection(connectionId, { to }));
export const switchConnection = (t: Tenant, connectionId: string, enabled: boolean) => as(t, async () => {
  const c = await Connection.findById(connectionId).select('version').lean<{ version?: number }>();
  if (!c) throw new NotFoundError('No such connection');
  return updateRecord(connectionDefinition, connectionId, { enabled, version: c.version }, {});
});

/* Records */

export const activity = (t: Tenant, query: Plain) => as(t, () => listAuditLogs({ page: 1, limit: 50, ...query } as never, { can: () => true }));

/** How many records the company has in each collection. */
export const records = (t: Tenant) => as(t, async () => {
  const counts = await Promise.all(Object.entries(companyModels()).map(async ([name, m]) => ({ name, collection: m.collection.collectionName, count: await m.countDocuments({}).catch(() => 0) })));
  return counts.filter((c) => c.count > 0).sort((a, b) => b.count - a.count);
});

/** The company's set-up as a company file (no records, secrets or passwords). */
export const exportConfiguration = (t: Tenant) => as(t, fromInstallation);
/** Every record of the company (no people, sign-ins, log or messages), for a backup or a move. */
export const exportRecords = (t: Tenant) => as(t, () => buildSnapshot('everything', false));

/* Jobs */

export const JOBS = {
  escalations: { name: 'Escalate overdue approvals', run: async () => (await import('../operations/escalation.js')).escalateDue() },
  services: { name: 'Service reminders', run: async () => (await import('../maintenance/maintenance.service.js')).remindDueServices() },
  documents: { name: 'Expiring document reminders', run: async () => (await import('../compliance/expiryReminders.js')).remindExpiringDocuments() },
  rates: { name: 'Fetch exchange rates', run: async () => (await import('../finance/rateFeed.service.js')).fetchRates({ trigger: 'manual' }) },
  outbox: { name: 'Send waiting messages', run: async () => (await import('../messaging/dispatcher.js')).processDue(100) },
  templates: { name: 'Refresh WhatsApp templates', run: async () => (await import('../messaging/whatsapp/service.js')).refreshTemplates() },
} as const;
export type JobKey = keyof typeof JOBS;

export const runJob = (t: Tenant, job: JobKey) => as(t, async () => {
  const started = Date.now();
  const result = await JOBS[job].run();
  await (await import('../messaging/dispatcher.js')).settleSends();
  return { job, name: JOBS[job].name, result: result ?? null, ms: Date.now() - started };
});

/* Database */

const DB_NAME = /^[a-zA-Z0-9_-]{2,38}$/;

/**
 * Moves a company's records to a database of its own on the same cluster, or back to the shared one. The company
 * is closed while they move, every record is copied and counted, and only then removed from where it was. Its
 * people sign in again afterwards as usual.
 */
export async function moveDatabase(tenantId: string, target: string | null, onStep: (s: string) => void = () => undefined) {
  const tenant = await tenantById(tenantId);
  const from = tenant.database ?? null;
  if (target === from) throw new ConflictError(target ? `The company is already in ${target}` : 'The company is already in the shared database');
  if (target && !DB_NAME.test(target)) throw new ValidationError('Database name: 2-38 letters, digits, dashes or underscores', { database: ['Invalid'] });
  const shared = mongoose.connection;
  if (target && target === shared.name) throw new ValidationError('That is the shared database; choose "shared" instead', { database: ['Shared'] });
  if (target && (await Tenants().exists({ database: target, _id: { $ne: tenantId } }))) throw new ConflictError(`Another company already uses ${target}`);
  const source = from ? connectionFor(from) : shared;
  const destination = target ? connectionFor(target) : shared;
  const record = await Tenants().findById(tenantId).lean<{ status: string; suspendedReason?: string }>();
  await Tenants().updateOne({ _id: tenantId }, { $set: { status: 'suspended', suspendedReason: 'Moving to another database' } });
  await loadTenants();
  const moved: { collection: string; count: number }[] = [];
  try {
    if (target) await syncDatabaseIndexes(target);
    for (const [, m] of Object.entries(companyModels(shared))) {
      const name = m.collection.collectionName;
      const docs = await source.collection(name).find({ tenantId }).toArray();
      if (!docs.length) continue;
      // Anything left from an earlier try goes first, so the copy is exact.
      await destination.collection(name).deleteMany({ tenantId });
      for (let i = 0; i < docs.length; i += 500) await destination.collection(name).insertMany(docs.slice(i, i + 500), { ordered: false });
      const copied = await destination.collection(name).countDocuments({ tenantId });
      if (copied !== docs.length) throw new Error(`${name}: copied ${copied} of ${docs.length}`);
      moved.push({ collection: name, count: docs.length });
      onStep(`${name}: ${docs.length}`);
    }
    for (const { collection } of moved) await source.collection(collection).deleteMany({ tenantId });
    await Tenants().updateOne({ _id: tenantId }, target ? { $set: { database: target } } : { $unset: { database: 1 } });
  } catch (err) {
    // The company stays where it was, untouched: copies made so far are removed.
    if (destination !== source) for (const { collection } of moved) await destination.collection(collection).deleteMany({ tenantId }).catch(() => undefined);
    throw err;
  } finally {
    await Tenants().updateOne({ _id: tenantId }, record?.status === 'suspended' ? { $set: { status: 'suspended', suspendedReason: record.suspendedReason } } : { $set: { status: record?.status ?? 'active' }, $unset: { suspendedReason: 1 } });
    await loadTenants();
  }
  return { from: from ?? 'shared', to: target ?? 'shared', moved };
}

/* The server */

export async function system() {
  const db = mongoose.connection.db;
  const stats = db ? await db.stats().catch(() => null) : null;
  const memory = process.memoryUsage();
  return {
    version: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? process.env.GIT_SHA?.slice(0, 7) ?? null,
    node: process.version, uptimeSeconds: Math.round(process.uptime()), memoryMb: Math.round(memory.rss / 1048576),
    database: { name: mongoose.connection.name, dataMb: stats ? +(Number(stats.dataSize) / 1048576).toFixed(1) : null, storageMb: stats ? +(Number(stats.storageSize) / 1048576).toFixed(1) : null, collections: stats?.collections ?? null, indexes: stats?.indexes ?? null },
  };
}
