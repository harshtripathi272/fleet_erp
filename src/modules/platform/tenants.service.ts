import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { syncIndexes } from '../../core/db/mongo.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { hashPassword } from '../../core/security/password.js';
import { randomToken } from '../../core/security/tokens.js';
import { DEFAULT_TENANT_ID, defaultTenant, runAsTenant, setDefaultTenant, setTenantLister, type Tenant, type TenantLimits, type TenantLocks, type TenantSettings, type TenantStatus, SHARED_KEYS, type SharedKey, type TenantShared } from '../../core/tenancy/context.js';
import { companyModels, syncDatabaseIndexes } from '../../core/tenancy/model.js';
import { applyOwnerPasswordReset, ensureFirstOwner } from '../auth/auth.service.js';
import { SystemState } from '../auth/systemState.model.js';
import { AREA_KEYS } from '../company/areaList.js';
import { Company } from '../company/company.model.js';
import { refreshRegional } from '../company/regional.js';
import { migrateToConnections } from '../connections/migrate.js';
import { rewordRefusedLoads } from '../operations/tidy.js';
import { ensureBillingMessages, ensureDefaultMessages } from '../messaging/defaults.js';
import { ensureSystemRoles } from '../roles/roles.service.js';
import { Role } from '../roles/role.model.js';
import { applyCompanyFile } from '../setup/apply.js';
import { User } from '../users/user.model.js';
import { StoredFile } from '../files/file.model.js';
import { DataUpload } from '../meta/companyData/models.js';
import { storeOf } from '../../core/storage/index.js';
import { forgetSecrets, loadSecrets } from './secrets.service.js';
import { PlatformLog, Tenants, syncPlatformIndexes, type TenantRecord } from './platform.models.js';
import { attentionFor, attentionRules, figuresFor } from './overview.service.js';
import { platformSettings, type PlatformSettingsView } from './settings.service.js';

/**
 * The companies on this server (multi-tenant), all in one database, each record marked with its company. This keeps
 * the list, starts each company
 * (indexes, roles, default messages, migrations), and lets developers create, suspend, resume and delete them.
 */

export const SLUG = /^[a-z0-9][a-z0-9-]{1,29}$/;
/** Codes that would read as part of the app, not a company. */
const RESERVED = new Set(['platform', 'api', 'www', 'admin', 'app', 'default', 'console', 'assets', 'static', 'health', 'login', 'signin', 'support']);

export interface Actor { developerId?: string; developerEmail?: string; ip?: string }

const today = () => new Date().toISOString().slice(0, 10);

/**
 * The company as requests and jobs see it. A trial past its last day turns read-only (or suspended, or carries
 * on: the platform's choice), without anyone changing its record; extending the trial opens it again.
 */
const toTenant = (r: TenantRecord, platform: Pick<PlatformSettingsView, 'trialEndAction'> = { trialEndAction: 'read-only' }): Tenant => {
  let status: TenantStatus = r.status;
  let readOnlyReason = r.status === 'read-only' ? r.readOnlyReason || 'The platform made this company read-only' : undefined;
  const trialEnds = r.settings?.copyPurpose === 'trial' ? r.settings.trialEnds : undefined;
  if (status === 'active' && trialEnds && trialEnds < today() && platform.trialEndAction !== 'nothing') {
    status = platform.trialEndAction === 'suspend' ? 'suspended' : 'read-only';
    readOnlyReason = `The trial ended on ${trialEnds}`;
  }
  return {
    id: String(r._id), slug: r.slug, name: r.name, status, readOnlyReason, isDefault: r.isDefault,
    settings: { ...(r.settings ?? {}) } as TenantSettings,
    limits: r.limits ? Object.fromEntries(Object.entries(r.limits).filter(([, v]) => typeof v === 'number')) : undefined,
    allowedAreas: r.allowedAreas ?? undefined,
    locks: r.locks ?? undefined,
    shared: r.shared ?? undefined,
    banner: r.banner?.text ? r.banner : null,
    database: r.database || undefined,
  };
};

let tenants: Tenant[] = [];
let loadedAt = 0;
// How old the list may be when a request reads it: a company suspended on another server closes here within this.
const FRESH_MS = 10_000;
// The timers (reminders, outbox, escalations) run once for each company on this list.
setTenantLister(() => tenants);

/** Reads the list again, and names the default company for requests that name none. */
export async function loadTenants(): Promise<Tenant[]> {
  const [records, platform] = await Promise.all([Tenants().find().sort({ createdAt: 1 }).lean<TenantRecord[]>(), platformSettings()]);
  tenants = records.map((r) => toTenant(r, platform));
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
  return toTenant(record, await platformSettings());
}

export async function tenantById(id: string): Promise<Tenant> {
  if (id !== DEFAULT_TENANT_ID && !/^[0-9a-f]{24}$/.test(id)) throw new NotFoundError('No company with that id');
  const record = await Tenants().findById(id).lean<TenantRecord>();
  if (!record) throw new NotFoundError('No company with that id');
  return toTenant(record, await platformSettings());
}

async function log(actor: Actor, action: string, tenant: Pick<Tenant, 'id' | 'slug'> | null, summary: string, extra: { changes?: { path: string; from: unknown; to: unknown }[]; reason?: string } = {}) {
  await PlatformLog().create({
    developerId: actor.developerId, developerEmail: actor.developerEmail, ip: actor.ip, action, tenantId: tenant?.id, tenantSlug: tenant?.slug, summary,
    ...(extra.changes?.length ? { changes: extra.changes.slice(0, 200) } : {}), ...(extra.reason ? { reason: extra.reason } : {}),
  });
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
  // A company with a database of its own gets its indexes there (the shared database's are built once for all).
  if (tenant.database) await syncDatabaseIndexes(tenant.database);
  await runAsTenant(tenant, async () => {
    await ensureSystemRoles();
    await migrateToConnections();
    await rewordRefusedLoads();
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
  for (const tenant of tenants) if (tenant.status !== 'suspended') results.push(await startRecorded(tenant));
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
  await loadSecrets();
  return startAllTenants({ indexes: false });
}

function checkSettings(settings: TenantSettings) {
  if (settings.driverPhoneSimulator && (settings.copyPurpose ?? 'production') === 'production') {
    throw new ValidationError('The simulated driver phone is for a demonstration or trial company only', { driverPhoneSimulator: ['Not on a live company'] });
  }
  if (settings.trialEnds && !/^\d{4}-\d{2}-\d{2}$/.test(settings.trialEnds)) throw new ValidationError('Trial end: use YYYY-MM-DD', { trialEnds: ['YYYY-MM-DD'] });
}

function checkAreas(areas: string[] | null | undefined) {
  if (!areas) return;
  const unknown = areas.filter((a) => !AREA_KEYS.includes(a as never));
  if (unknown.length) throw new ValidationError(`No area called ${unknown.join(', ')}`, { allowedAreas: ['Unknown area'] });
}

const addDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** Whether the platform has the key a shared service needs (#394). */
const platformShares = (key: SharedKey) => Boolean(key === 'maps' ? env.GOOGLE_MAPS_BROWSER_KEY : key === 'routing' ? env.GOOGLE_ROUTING_KEY : (env.MARICHI_TALKS_EMAIL_KEY && env.MARICHI_TALKS_EMAIL_FROM) || env.SMTP_HOST);

export interface TenantControls {
  plan?: string | null;
  contact?: { name?: string; email?: string; phone?: string } | null;
  /** A null figure removes that limit. */
  limits?: { [K in keyof TenantLimits]?: number | null } | null;
  /** Null: every area allowed. */
  allowedAreas?: string[] | null;
  locks?: TenantLocks | null;
  /** Shared services on (true) or off (false) for the company; missing keys keep their value. */
  shared?: TenantShared | null;
  banner?: { text: string; tone: 'info' | 'warning' } | null;
}

export interface NewTenant extends TenantControls {
  slug: string;
  name: string;
  ownerEmail: string;
  ownerName?: string;
  /** Left out, one is made and shown once. Either way the Owner chooses their own at first sign-in. */
  ownerPassword?: string;
  settings?: TenantSettings;
  notes?: string;
  /** Another company whose set-up (settings, areas, desks, roles, lists, layouts, messages) the new one starts with. */
  templateFrom?: string;
  /** Which parts of its set-up; left out, everything but its brand. */
  templateParts?: import('./copy.service.js').CopyPart[];
}

const cleanLimits = (limits: TenantControls['limits']) => (limits ? Object.fromEntries(Object.entries(limits).filter(([, v]) => typeof v === 'number' && v >= 0)) : undefined);

/** A new company: started, with its company record and its Owner, and what the platform gives a new company. */
export async function createTenant(input: NewTenant, actor: Actor) {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG.test(slug)) throw new ValidationError('Company code: 2-30 lowercase letters, digits or dashes, starting with a letter or digit', { slug: ['Invalid'] });
  if (RESERVED.has(slug)) throw new ValidationError(`"${slug}" is kept for the app itself; choose another code`, { slug: ['Reserved'] });
  if (await Tenants().exists({ slug })) throw new ConflictError(`A company already has the code ${slug}`);
  const template = input.templateFrom ? await tenantById(input.templateFrom) : null;
  const defaults = (await platformSettings()).newCompany;
  const purpose = input.settings?.copyPurpose ?? defaults.copyPurpose;
  const settings: TenantSettings = { copyPurpose: purpose, ...(purpose === 'trial' ? { trialEnds: addDays(defaults.trialDays) } : {}), ...(input.settings ?? {}) };
  checkSettings(settings);
  const allowedAreas = input.allowedAreas === undefined ? defaults.allowedAreas ?? undefined : input.allowedAreas ?? undefined;
  checkAreas(allowedAreas);
  // A new id every time: records left by a deleted company can never appear in a new one.
  const id = new mongoose.Types.ObjectId().toHexString();

  // Closed while it is being made: nobody can reach it (and sign up as its Owner) before its Owner exists.
  const record = await Tenants().create({
    _id: id, slug, name: input.name.trim(), status: 'suspended', suspendedReason: 'Being made', isDefault: false, settings, notes: input.notes, createdBy: actor.developerEmail,
    plan: input.plan ?? defaults.plan, contact: input.contact ?? undefined, limits: cleanLimits(input.limits === undefined ? defaults.limits : input.limits),
    allowedAreas, locks: input.locks ?? undefined, shared: input.shared ?? undefined, banner: input.banner ?? null,
  });
  const tenant = toTenant(record.toObject() as TenantRecord);
  try {
    await startTenant(tenant);
    const password = input.ownerPassword ?? `${randomToken(9)}7a`;
    const owner = await runAsTenant(tenant, async () => {
      await Company.create({ legalName: tenant.name, ...(allowedAreas ? { modules: allowedAreas } : {}) });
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
    let copied: Awaited<ReturnType<typeof import('./copy.service.js').copyConfiguration>> | null = null;
    if (template) {
      const { copyConfiguration, MODEL_PART_KEYS } = await import('./copy.service.js');
      copied = await copyConfiguration(template, tenant, input.templateParts ?? MODEL_PART_KEYS);
    }
    await Tenants().updateOne({ _id: record._id }, { $set: { status: 'active' }, $unset: { suspendedReason: 1 } });
    tenant.status = 'active';
    await loadTenants();
    await log(actor, 'create', tenant, `Created the company ${tenant.name} (${slug}) with the Owner ${owner.email}${template ? `, set up like ${template.name}` : ''}`);
    return { tenant: await describe(tenant), owner: { email: owner.email, password: input.ownerPassword ? undefined : password }, ...(copied ? { copied, from: template!.name } : {}) };
  } catch (err) {
    // Nothing half-made is left: the list entry and every record made for it go.
    await Tenants().deleteOne({ _id: record._id });
    await removeRecords(tenant).catch(() => undefined);
    await loadTenants();
    throw err;
  }
}

export interface TenantChanges extends TenantControls {
  name?: string;
  settings?: TenantSettings;
  notes?: string | null;
}

export async function updateTenant(id: string, changes: TenantChanges, actor: Actor) {
  const tenant = await tenantById(id);
  const record = await Tenants().findById(id).lean<TenantRecord>();
  const settings = changes.settings ? { ...(record?.settings ?? {}), ...changes.settings } : record?.settings ?? {};
  if (changes.settings && 'trialEnds' in changes.settings && !changes.settings.trialEnds) delete (settings as TenantSettings).trialEnds;
  checkSettings(settings);
  checkAreas(changes.allowedAreas);
  const set: Record<string, unknown> = { settings };
  const unset: Record<string, 1> = {};
  const put = (key: string, value: unknown) => { if (value === undefined) return; if (value === null || value === '') unset[key] = 1; else set[key] = value; };
  if (changes.name) set.name = changes.name.trim();
  put('notes', changes.notes);
  put('plan', changes.plan);
  put('contact', changes.contact);
  if (changes.limits !== undefined) put('limits', changes.limits === null ? null : { ...(record?.limits ?? {}), ...changes.limits });
  if (set.limits) set.limits = cleanLimits(set.limits as TenantControls['limits']);
  put('allowedAreas', changes.allowedAreas);
  if (changes.shared !== undefined) put('shared', changes.shared === null ? null : { ...(record?.shared ?? {}), ...changes.shared });
  if (changes.locks !== undefined) put('locks', changes.locks === null ? null : { ...(record?.locks ?? {}), ...changes.locks });
  if (changes.banner !== undefined) set.banner = changes.banner?.text?.trim() ? { text: changes.banner.text.trim(), tone: changes.banner.tone } : null;
  await Tenants().updateOne({ _id: id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) });
  const after = await Tenants().findById(id).lean<TenantRecord>();
  await loadTenants();
  // Areas no longer allowed are switched off in the company too, so its screens match at once.
  if (changes.allowedAreas) {
    const { clearAreasCache } = await import('../company/areas.js');
    await runAsTenant(await tenantById(id), async () => {
      const company = await Company.findOne().select('modules');
      if (company?.get('modules')) {
        const kept = (company.get('modules') as string[]).filter((m) => changes.allowedAreas!.includes(m));
        await Company.updateOne({ _id: company._id }, { $set: { modules: kept } });
      }
      clearAreasCache();
    });
  }
  const { changesBetween, describeChanges } = await import('./companySettings.service.js');
  const pick = (r: TenantRecord | null) => ({ name: r?.name, notes: r?.notes, plan: r?.plan, contact: r?.contact, settings: r?.settings, limits: r?.limits, allowedAreas: r?.allowedAreas, locks: r?.locks, shared: r?.shared, banner: r?.banner });
  const diff = changesBetween(pick(record), pick(after));
  await log(actor, 'update', tenant, `Changed ${tenant.name}: ${diff.length ? describeChanges(diff) : 'nothing changed'}`, { changes: diff });
  return describe(await tenantById(id));
}

/** Marks a company as a model to start others from, with a line on what kind of company it suits; null unmarks it. */
export async function setModel(id: string, description: string | null, actor: Actor) {
  const tenant = await tenantById(id);
  const before = (await Tenants().findById(id).select('model').lean<TenantRecord>())?.model ?? null;
  if (description) await Tenants().updateOne({ _id: id }, { $set: { model: { description: description.trim(), markedBy: actor.developerEmail, markedAt: new Date() } } });
  else await Tenants().updateOne({ _id: id }, { $unset: { model: 1 } });
  await log(actor, 'model', tenant, description ? `Made ${tenant.name} a model company: ${description.trim()}` : `${tenant.name} is no longer a model company`,
    { changes: [{ path: 'model', from: before?.description ?? null, to: description?.trim() || null }] });
  return describe(await tenantById(id));
}

export async function setTenantStatus(id: string, status: 'active' | 'read-only' | 'suspended', reason: string | undefined, actor: Actor) {
  const tenant = await tenantById(id);
  const record = await Tenants().findById(id).lean<TenantRecord>();
  if (record?.status === status) return describe(tenant);
  if (tenant.isDefault && status === 'suspended' && !reason) throw new ValidationError('Give a reason to suspend the first company', { reason: ['Required'] });
  const update = status === 'suspended' ? { $set: { status, suspendedReason: reason }, $unset: { readOnlyReason: 1 } }
    : status === 'read-only' ? { $set: { status, readOnlyReason: reason }, $unset: { suspendedReason: 1 } }
      : { $set: { status }, $unset: { suspendedReason: 1, readOnlyReason: 1 } };
  await Tenants().updateOne({ _id: id }, update);
  await loadTenants();
  const next = await tenantById(id);
  if (status === 'active' && record?.status === 'suspended') await startRecorded(next);
  const words = { active: `Opened ${tenant.name} again`, 'read-only': `Made ${tenant.name} read-only`, suspended: `Suspended ${tenant.name}` };
  await log(actor, status === 'suspended' ? 'suspend' : status === 'read-only' ? 'read-only' : 'resume', tenant, `${words[status]}${reason ? `: ${reason}` : ''}`);
  return describe(next);
}

/** Every record of a company, in every company collection. */
/**
 * Removes a company's uploaded files from whatever storage holds each one (the server's own, or the storage
 * connection recorded on the file), before its records go. One that can't be removed is reported, not a reason to stop.
 */
async function removeFiles(tenant: Tenant) {
  return runAsTenant(tenant, async () => {
    // Its uploaded files, and the company data files it sent.
    const [stored, sent] = await Promise.all([StoredFile, DataUpload].map((m) => (m as typeof StoredFile).find().select('key connectionId').lean<Array<{ key: string; connectionId?: unknown }>>()));
    const files = [...stored!, ...sent!];
    const failed: Array<{ key: string; error: string }> = [];
    for (const f of files) {
      try { await (await storeOf(f)).remove(f.key); } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        // Already gone is what we wanted.
        if (!/ENOENT|not ?found|404/i.test(error)) failed.push({ key: f.key, error: error.slice(0, 200) });
      }
    }
    return { total: files.length, removed: files.length - failed.length, failed };
  });
}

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
  const files = await removeFiles(tenant);
  await removeRecords(tenant);
  await forgetSecrets(tenant.id);
  if (tenant.database) await (await import('../../core/tenancy/model.js')).connectionFor(tenant.database).dropDatabase().catch(() => undefined);
  await Tenants().deleteOne({ _id: id });
  await loadTenants();
  const kept = files.failed.length ? `; ${files.failed.length} of its ${files.total} uploaded files could not be removed from storage (${files.failed.slice(0, 5).map((f) => `${f.key}: ${f.error}`).join('; ')})` : '';
  await log(actor, 'delete', tenant, `Deleted ${tenant.name} (${tenant.slug}), all its records and ${files.removed} uploaded ${files.removed === 1 ? 'file' : 'files'}${kept}`);
  return { deleted: true, files };
}

/** What the dashboard shows for one company: the same row as the list, read fresh. */
export async function describe(tenant: Tenant) {
  return (await rowsFor([tenant]))[0]!;
}

/**
 * Every company with its figures and why it may need help, for the companies list. The figures come from one
 * grouped query per kind of record (overview.service.ts), never one company at a time, so 200 companies stay quick.
 */
export async function listTenants() {
  await loadTenants();
  return rowsFor(tenants);
}

async function rowsFor(list: Tenant[]) {
  const [records, figures, rules] = await Promise.all([
    Tenants().find(list.length === 1 ? { _id: list[0]!.id } : {}).lean<TenantRecord[]>(),
    figuresFor(list),
    attentionRules(),
  ]);
  const byId = new Map(records.map((r) => [String(r._id), r]));
  return list.map((tenant) => {
    const record = byId.get(tenant.id);
    const f = figures.get(tenant.id)!;
    const last = [f.lastAuditAt, f.lastSessionAt].filter(Boolean).map((v) => new Date(v as Date).getTime());
    return {
      id: tenant.id, slug: tenant.slug, name: tenant.name, status: tenant.status, setStatus: record?.status ?? tenant.status, isDefault: Boolean(tenant.isDefault),
      readOnlyReason: tenant.readOnlyReason ?? null,
      settings: {
        copyPurpose: tenant.settings.copyPurpose ?? (tenant.isDefault ? env.COPY_PURPOSE : 'production'),
        driverPhoneSimulator: tenant.settings.driverPhoneSimulator ?? (tenant.isDefault ? env.DRIVER_PHONE_SIMULATOR : false),
        trialEnds: tenant.settings.trialEnds ?? null,
        fromServer: Boolean(tenant.isDefault) && tenant.settings.copyPurpose === undefined,
      },
      plan: record?.plan ?? null, contact: record?.contact ?? null,
      limits: tenant.limits ?? {}, allowedAreas: tenant.allowedAreas ?? null, locks: tenant.locks ?? {}, banner: tenant.banner ?? null,
      shared: Object.fromEntries(SHARED_KEYS.map((k) => [k, { on: tenant.shared?.[k] !== false, platformHasIt: platformShares(k) }])),
      database: tenant.database ?? null, areasOn: f.company?.modules ?? null,
      companyName: f.company?.tradingName || f.company?.legalName || null,
      notes: record?.notes ?? null, suspendedReason: record?.suspendedReason ?? null,
      model: record?.model?.description ? { description: record.model.description, markedBy: record.model.markedBy ?? null, markedAt: record.model.markedAt ?? null } : null,
      createdAt: record?.createdAt ?? null, createdBy: record?.createdBy ?? null, lastStartedAt: record?.lastStartedAt ?? null, lastStartError: record?.lastStartError ?? null,
      counts: { users: f.users, trucks: f.trucks, drivers: f.drivers, branches: f.branches, trips: f.trips, tripsOpen: f.tripsOpen, tripsThisMonth: f.tripsThisMonth },
      lastActivityAt: last.length ? new Date(Math.max(...last)) : null,
      attention: attentionFor({ ...tenant, createdAt: record?.createdAt, lastStartError: record?.lastStartError }, f, rules),
    };
  });
}

/** Moves a trial's last day on by some days, from today or from its current end if that is later; a trial past its end opens again. */
export async function extendTrial(id: string, days: number, actor: Actor) {
  const tenant = await tenantById(id);
  const record = await Tenants().findById(id).lean<TenantRecord>();
  if ((record?.settings?.copyPurpose ?? (tenant.isDefault ? env.COPY_PURPOSE : 'production')) !== 'trial') throw new ConflictError(`${tenant.name} is not on a trial`);
  const current = record?.settings?.trialEnds;
  const from = current && current > today() ? new Date(`${current}T00:00:00Z`) : new Date(`${today()}T00:00:00Z`);
  const until = new Date(from.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  await Tenants().updateOne({ _id: id }, { $set: { 'settings.copyPurpose': 'trial', 'settings.trialEnds': until } });
  await loadTenants();
  await log(actor, 'trial', tenant, `Extended ${tenant.name}'s trial by ${days} day${days === 1 ? '' : 's'}, to ${until}`, { changes: [{ path: 'trialEnds', from: current ?? null, to: until }] });
  return describe(await tenantById(id));
}

/** A trial or demonstration becomes a live company: no end date, no simulated driver phone. Its records stay. */
export async function makeLive(id: string, actor: Actor) {
  const tenant = await tenantById(id);
  const record = await Tenants().findById(id).lean<TenantRecord>();
  const before = record?.settings ?? {};
  if (before.copyPurpose === 'production') throw new ConflictError(`${tenant.name} is already live`);
  await Tenants().updateOne({ _id: id }, { $set: { 'settings.copyPurpose': 'production', 'settings.driverPhoneSimulator': false }, $unset: { 'settings.trialEnds': 1 } });
  await loadTenants();
  await log(actor, 'live', tenant, `Made ${tenant.name} live`, { changes: [{ path: 'copyPurpose', from: before.copyPurpose ?? null, to: 'production' }, ...(before.trialEnds ? [{ path: 'trialEnds', from: before.trialEnds, to: null }] : [])] });
  return describe(await tenantById(id));
}

export async function platformLog(query: { tenant?: string; limit?: number; action?: string }) {
  const filter = { ...(query.tenant ? { tenantSlug: query.tenant } : {}), ...(query.action ? { action: query.action } : {}) };
  return PlatformLog().find(filter).sort({ at: -1 }).limit(Math.min(query.limit ?? 100, 500)).lean();
}

export { log as logPlatform };
