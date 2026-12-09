import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { syncIndexes } from '../../core/db/mongo.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { hashPassword } from '../../core/security/password.js';
import { randomToken } from '../../core/security/tokens.js';
import { DEFAULT_TENANT_ID, defaultTenant, runAsTenant, setDefaultTenant, setTenantLister, type Tenant, type TenantSettings } from '../../core/tenancy/context.js';
import { companyModels } from '../../core/tenancy/model.js';
import { applyOwnerPasswordReset, ensureFirstOwner } from '../auth/auth.service.js';
import { SystemState } from '../auth/systemState.model.js';
import { Company } from '../company/company.model.js';
import { refreshRegional } from '../company/regional.js';
import { migrateToConnections } from '../connections/migrate.js';
import { ensureBillingMessages, ensureDefaultMessages } from '../messaging/defaults.js';
import { ensureSystemRoles } from '../roles/roles.service.js';
import { Role } from '../roles/role.model.js';
import { applyCompanyFile } from '../setup/apply.js';
import { User } from '../users/user.model.js';
import { PlatformLog, Tenants, syncPlatformIndexes, type TenantRecord } from './platform.models.js';

/**
 * The companies on this server (multi-tenant), all in one database, each record marked with its company. This keeps
 * the list, starts each company
 * (indexes, roles, default messages, migrations), and lets developers create, suspend, resume and delete them.
 */

export const SLUG = /^[a-z0-9][a-z0-9-]{1,29}$/;
/** Codes that would read as part of the app, not a company. */
const RESERVED = new Set(['platform', 'api', 'www', 'admin', 'app', 'default', 'console', 'assets', 'static', 'health', 'login', 'signin', 'support']);

export interface Actor { developerId?: string; developerEmail?: string; ip?: string }

const toTenant = (r: TenantRecord): Tenant => ({
  id: String(r._id), slug: r.slug, name: r.name, status: r.status, isDefault: r.isDefault,
  settings: { ...(r.settings ?? {}) } as TenantSettings,
});

let tenants: Tenant[] = [];
let loadedAt = 0;
// How old the list may be when a request reads it: a company suspended on another server closes here within this.
const FRESH_MS = 10_000;
// The timers (reminders, outbox, escalations) run once for each company on this list.
setTenantLister(() => tenants);

/** Reads the list again, and names the default company for requests that name none. */
export async function loadTenants(): Promise<Tenant[]> {
  const records = await Tenants().find().sort({ createdAt: 1 }).lean<TenantRecord[]>();
  tenants = records.map(toTenant);
  loadedAt = Date.now();
  setDefaultTenant(tenants.find((t) => t.isDefault) ?? null);
  return tenants;
}

export const allTenants = () => tenants;

/** Reads the list again when it is older than a few seconds, so a suspension on another server reaches this one. */
export async function freshTenants() {
  if (Date.now() - loadedAt > FRESH_MS) await loadTenants();
}

/** The company with this code, read from the database when it is not in the list yet (another server made it). */
export async function tenantBySlug(slug: string): Promise<Tenant | null> {
  const code = slug.trim().toLowerCase();
  await freshTenants();
  const known = tenants.find((t) => t.slug === code);
  if (known) return known;
  if (!SLUG.test(code)) return null;
  const record = await Tenants().findOne({ slug: code }).lean<TenantRecord>();
  if (!record) return null;
  await loadTenants();
  return toTenant(record);
}

export async function tenantById(id: string): Promise<Tenant> {
  if (id !== DEFAULT_TENANT_ID && !/^[0-9a-f]{24}$/.test(id)) throw new NotFoundError('No company with that id');
  const record = await Tenants().findById(id).lean<TenantRecord>();
  if (!record) throw new NotFoundError('No company with that id');
  return toTenant(record);
}

async function log(actor: Actor, action: string, tenant: Pick<Tenant, 'id' | 'slug'> | null, summary: string) {
  await PlatformLog().create({ developerId: actor.developerId, developerEmail: actor.developerEmail, ip: actor.ip, action, tenantId: tenant?.id, tenantSlug: tenant?.slug, summary });
}

/** Runs `fn` as each company, one after another. One company's failure is logged and the next one still runs. */
export async function forEachTenant(fn: (tenant: Tenant) => Promise<unknown>, options: { includeSuspended?: boolean } = {}) {
  const list = tenants.length ? tenants : [defaultTenant()];
  const results: { slug: string; ok: boolean; error?: string }[] = [];
  for (const tenant of list) {
    if (tenant.status === 'suspended' && !options.includeSuspended) continue;
    try {
      await runAsTenant(tenant, () => fn(tenant));
      results.push({ slug: tenant.slug, ok: true });
    } catch (err) {
      logger.error({ err, company: tenant.slug }, 'A job failed for one company');
      results.push({ slug: tenant.slug, ok: false, error: (err as Error).message });
    }
  }
  return results;
}

/**
 * What every company needs before its first request, run at each start (all steps are safe to repeat): indexes,
 * the system roles, the moves of older data (migrations), regional formats and the default messages. The first
 * company also takes the server's own company file and Owner settings (COMPANY_CONFIG, OWNER_EMAIL, OWNER_PASSWORD).
 */
export async function startTenant(tenant: Tenant) {
  await runAsTenant(tenant, async () => {
    await ensureSystemRoles();
    await migrateToConnections();
    if (tenant.isDefault && env.COMPANY_CONFIG) await applyCompanyFile(env.COMPANY_CONFIG);
    await refreshRegional();
    if (tenant.isDefault) {
      await ensureFirstOwner();
      await applyOwnerPasswordReset();
    }
    await ensureDefaultMessages();
    await ensureBillingMessages();
  });
}

async function startRecorded(tenant: Tenant) {
  try {
    await startTenant(tenant);
    await Tenants().updateOne({ _id: tenant.id }, { $set: { lastStartedAt: new Date() }, $unset: { lastStartError: 1 } });
    return { slug: tenant.slug, ok: true };
  } catch (err) {
    logger.error({ err, company: tenant.slug }, 'A company could not start');
    await Tenants().updateOne({ _id: tenant.id }, { $set: { lastStartError: (err as Error).message.slice(0, 500) } });
    return { slug: tenant.slug, ok: false, error: (err as Error).message };
  }
}

/** Starts every active company: on the server's start, and when a developer runs the upgrades again. */
export async function startAllTenants(options: { indexes?: boolean } = {}) {
  // Once for the whole database: records from before companies get the first company's id; indexes per company.
  if (options.indexes !== false) await syncIndexes();
  const results = [];
  for (const tenant of tenants) if (tenant.status === 'active') results.push(await startRecorded(tenant));
  return results;
}

const slugFrom = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);

/**
 * The upgrade from one company per server: the company already here (its records marked "default" by syncIndexes)
 * becomes the first company on the list, with everything as it was. Runs once.
 */
export async function adoptDefaultDatabase() {
  if (await Tenants().exists({ _id: DEFAULT_TENANT_ID })) return null;
  const company = await runAsTenant(defaultTenant(), () => Company.findOne().select('tradingName legalName').lean<{ tradingName?: string; legalName?: string }>());
  const name = company?.tradingName || company?.legalName || 'First company';
  let slug = env.DEFAULT_COMPANY_CODE ?? (slugFrom(name).length >= 2 ? slugFrom(name) : 'main');
  if (RESERVED.has(slug)) slug = `${slug}-co`;
  while (await Tenants().exists({ slug })) slug = `${slug.slice(0, 27)}-${Math.floor(Math.random() * 90 + 10)}`;
  const created = await Tenants().create({ _id: DEFAULT_TENANT_ID, slug, name, isDefault: true, status: 'active', settings: {}, createdBy: 'upgrade' });
  logger.info({ company: slug }, 'The existing company is now the first company on the platform');
  await PlatformLog().create({ action: 'adopt', tenantId: String(created._id), tenantSlug: slug, summary: `The company already on this server became ${name} (${slug})` });
  return created;
}

/** The platform at the server's start: its indexes, the first company, the list, then every company started. */
export async function startPlatform() {
  await syncPlatformIndexes();
  await syncIndexes();
  await adoptDefaultDatabase();
  await loadTenants();
  return startAllTenants({ indexes: false });
}

function checkSettings(settings: TenantSettings) {
  if (settings.driverPhoneSimulator && (settings.copyPurpose ?? 'production') === 'production') {
    throw new ValidationError('The simulated driver phone is for a demonstration or trial company only', { driverPhoneSimulator: ['Not on a live company'] });
  }
  if (settings.trialEnds && !/^\d{4}-\d{2}-\d{2}$/.test(settings.trialEnds)) throw new ValidationError('Trial end: use YYYY-MM-DD', { trialEnds: ['YYYY-MM-DD'] });
}

export interface NewTenant {
  slug: string;
  name: string;
  ownerEmail: string;
  ownerName?: string;
  /** Left out, one is made and shown once. Either way the Owner chooses their own at first sign-in. */
  ownerPassword?: string;
  settings?: TenantSettings;
  notes?: string;
}

/** A new company: its own empty database, started, with its company record and its Owner. */
export async function createTenant(input: NewTenant, actor: Actor) {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG.test(slug)) throw new ValidationError('Company code: 2-30 lowercase letters, digits or dashes, starting with a letter or digit', { slug: ['Invalid'] });
  if (RESERVED.has(slug)) throw new ValidationError(`"${slug}" is kept for the app itself; choose another code`, { slug: ['Reserved'] });
  if (await Tenants().exists({ slug })) throw new ConflictError(`A company already has the code ${slug}`);
  const settings = { copyPurpose: 'trial' as const, ...(input.settings ?? {}) };
  checkSettings(settings);
  // A new id every time: records left by a deleted company can never appear in a new one.
  const id = new mongoose.Types.ObjectId().toHexString();

  // Closed while it is being made: nobody can reach it (and sign up as its Owner) before its Owner exists.
  const record = await Tenants().create({ _id: id, slug, name: input.name.trim(), status: 'suspended', suspendedReason: 'Being made', isDefault: false, settings, notes: input.notes, createdBy: actor.developerEmail });
  const tenant = toTenant(record.toObject() as TenantRecord);
  try {
    await startTenant(tenant);
    const password = input.ownerPassword ?? `${randomToken(9)}7a`;
    const owner = await runAsTenant(tenant, async () => {
      await Company.create({ legalName: tenant.name });
      const role = await Role.findOne({ key: 'owner' }).select('_id').lean();
      if (!role) throw new Error('System roles are missing');
      // The Owner slot is taken, so nobody can sign up as this company's first Owner.
      await SystemState.updateOne({ key: 'owner-claimed' }, { $setOnInsert: { value: new Date() } }, { upsert: true });
      const user = await User.create({
        name: input.ownerName?.trim() || input.ownerEmail.split('@')[0]!.slice(0, 100) || 'Owner', email: input.ownerEmail.trim().toLowerCase(),
        passwordHash: await hashPassword(password), roleIds: [role._id], passwordChangedAt: new Date(), mustChangePassword: true,
      });
      await refreshRegional();
      return user;
    });
    await Tenants().updateOne({ _id: record._id }, { $set: { status: 'active' }, $unset: { suspendedReason: 1 } });
    tenant.status = 'active';
    await loadTenants();
    await log(actor, 'create', tenant, `Created the company ${tenant.name} (${slug}) with the Owner ${owner.email}`);
    return { tenant: await describe(tenant), owner: { email: owner.email, password: input.ownerPassword ? undefined : password } };
  } catch (err) {
    // Nothing half-made is left: the list entry and every record made for it go.
    await Tenants().deleteOne({ _id: record._id });
    await removeRecords(tenant).catch(() => undefined);
    await loadTenants();
    throw err;
  }
}

export async function updateTenant(id: string, changes: { name?: string; settings?: TenantSettings; notes?: string | null }, actor: Actor) {
  const tenant = await tenantById(id);
  const settings = changes.settings ? { ...tenant.settings, ...changes.settings } : tenant.settings;
  checkSettings(settings);
  await Tenants().updateOne({ _id: id }, {
    $set: { ...(changes.name ? { name: changes.name.trim() } : {}), settings, ...(typeof changes.notes === 'string' ? { notes: changes.notes } : {}) },
    ...(changes.notes === null ? { $unset: { notes: 1 } } : {}),
  });
  await loadTenants();
  await log(actor, 'update', tenant, `Changed ${tenant.name}: ${Object.keys(changes).join(', ')}`);
  return describe(await tenantById(id));
}

export async function setTenantStatus(id: string, status: 'active' | 'suspended', reason: string | undefined, actor: Actor) {
  const tenant = await tenantById(id);
  if (tenant.status === status) return describe(tenant);
  await Tenants().updateOne({ _id: id }, status === 'suspended' ? { $set: { status, suspendedReason: reason } } : { $set: { status }, $unset: { suspendedReason: 1 } });
  await loadTenants();
  const next = await tenantById(id);
  if (status === 'active') await startRecorded(next);
  await log(actor, status === 'suspended' ? 'suspend' : 'resume', tenant, status === 'suspended' ? `Suspended ${tenant.name}${reason ? `: ${reason}` : ''}` : `Resumed ${tenant.name}`);
  return describe(next);
}

/** Every record of a company, in every company collection. */
async function removeRecords(tenant: Tenant) {
  await runAsTenant(tenant, async () => {
    for (const m of Object.values(companyModels())) await m.deleteMany({});
  });
}

/** Deletes a company and all its records, for good. The first company is never deleted. */
export async function deleteTenant(id: string, confirm: string, actor: Actor) {
  const tenant = await tenantById(id);
  if (tenant.isDefault) throw new ForbiddenError('The first company can\'t be deleted');
  if (confirm.trim().toLowerCase() !== tenant.slug) throw new ValidationError(`Type the company code, ${tenant.slug}, to delete it`, { confirm: ['Does not match'] });
  if (tenant.status !== 'suspended') throw new ConflictError('Suspend the company first, so nobody is working in it while it is deleted');
  await removeRecords(tenant);
  await Tenants().deleteOne({ _id: id });
  await loadTenants();
  await log(actor, 'delete', tenant, `Deleted ${tenant.name} (${tenant.slug}) and all its records`);
  return { deleted: true };
}

/** What the dashboard shows for a company: its settings, people and work, and how many records it holds. */
export async function describe(tenant: Tenant) {
  const record = await Tenants().findById(tenant.id).lean<TenantRecord>().catch(() => null);
  const models = companyModels();
  const figures = await runAsTenant(tenant, async () => {
    const count = (name: string, filter: Record<string, unknown> = {}) => (models[name] ? models[name].countDocuments(filter).catch(() => 0) : Promise.resolve(0));
    const [users, trucks, drivers, trips, tripsOpen, lastAudit, lastSession, company] = await Promise.all([
      count('User', { status: 'active' }), count('Vehicle'), count('Driver'), count('Trip'), count('Trip', { endedAt: null, cancelledAt: null }),
      models.AuditLog?.findOne().sort({ at: -1 }).select('at').lean<{ at?: Date }>().catch(() => null),
      models.Session?.findOne().sort({ lastUsedAt: -1 }).select('lastUsedAt').lean<{ lastUsedAt?: Date }>().catch(() => null),
      models.Company?.findOne().select('legalName tradingName').lean<{ legalName?: string; tradingName?: string }>().catch(() => null),
    ]);
    return { users, trucks, drivers, trips, tripsOpen, lastAudit, lastSession, company };
  });
  const times = [figures.lastAudit?.at, figures.lastSession?.lastUsedAt].filter(Boolean).map((v) => new Date(v as Date).getTime());
  return {
    id: tenant.id, slug: tenant.slug, name: tenant.name, status: tenant.status, isDefault: Boolean(tenant.isDefault),
    settings: {
      copyPurpose: tenant.settings.copyPurpose ?? (tenant.isDefault ? env.COPY_PURPOSE : 'production'),
      driverPhoneSimulator: tenant.settings.driverPhoneSimulator ?? (tenant.isDefault ? env.DRIVER_PHONE_SIMULATOR : false),
      trialEnds: tenant.settings.trialEnds ?? null,
      fromServer: Boolean(tenant.isDefault) && tenant.settings.copyPurpose === undefined,
    },
    companyName: figures.company?.tradingName || figures.company?.legalName || null,
    notes: record?.notes ?? null, suspendedReason: record?.suspendedReason ?? null,
    createdAt: record?.createdAt ?? null, lastStartedAt: record?.lastStartedAt ?? null, lastStartError: record?.lastStartError ?? null,
    counts: { users: figures.users, trucks: figures.trucks, drivers: figures.drivers, trips: figures.trips, tripsOpen: figures.tripsOpen },
    lastActivityAt: times.length ? new Date(Math.max(...times)) : null,
  };
}

export async function listTenants() {
  await loadTenants();
  return Promise.all(tenants.map(describe));
}

export async function platformLog(query: { tenant?: string; limit?: number }) {
  const filter = query.tenant ? { tenantSlug: query.tenant } : {};
  return PlatformLog().find(filter).sort({ at: -1 }).limit(Math.min(query.limit ?? 100, 500)).lean();
}

export { log as logPlatform };
