import { Router, type Request } from 'express';
import { z } from 'zod';
import { clientIp, rateLimit } from '../../core/rateLimit/index.js';
import { ApiResponse } from '../../core/response/index.js';
import { LIMIT_KEYS, LOCK_KEYS, SHARED_KEYS, runAsTenant } from '../../core/tenancy/context.js';
import { validate } from '../../middleware/validate.js';
import { AREA_KEYS } from '../company/areaList.js';
import { companyName, resetDemo } from '../setup/setup.service.js';
import { applyBulk, previewBulk, type BulkChange } from './bulk.service.js';
import companyData from './companyData.router.js';
import * as Controls from './controls.service.js';
import { COPY_PART_KEYS, copyConfiguration, type CopyPart } from './copy.service.js';
import { settingsHistory } from './history.service.js';
import { modelPreview } from './models.service.js';
import { endSupport, openSupport, ownerOf, supportHistory } from './support.service.js';
import { removeSecret, saveSecret } from './secrets.service.js';
import * as Developers from './developers.service.js';
import { DEVELOPER_ROLES } from './platform.models.js';
import { platformSettings, savePlatformSettings } from './settings.service.js';
import * as Tenants from './tenants.service.js';
import * as Settings from './companySettings.service.js';
import { onboarding } from './overview.service.js';

/**
 * The platform dashboard's API (multi-tenant): developers sign in here, see every company, and control everything
 * about each: its standing, plan, limits, areas, locks, notices, settings, people, roles, connections, records,
 * jobs and database. None of it is reachable with a company's sign-in. What a developer may do follows their
 * platform role: viewers look, support helps people, admins run companies, owners also run the platform.
 */

const MINUTE = 60_000;
// A company's id is an ObjectId's hex, or "default" for the first company; developers' ids are ObjectIds.
const tenantId = z.string().regex(/^([0-9a-f]{24}|default)$/, 'Not an id');
const objectId = z.string().regex(/^[0-9a-f]{24}$/, 'Not an id');
const id = z.strictObject({ id: tenantId });
const idAnd = (key: string) => z.strictObject({ id: tenantId, [key]: objectId });
const slug = z.string().trim().toLowerCase().regex(Tenants.SLUG, '2-30 lowercase letters, digits or dashes');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const settings = z.strictObject({
  copyPurpose: z.enum(['demo', 'trial', 'production']).optional(),
  driverPhoneSimulator: z.boolean().optional(),
  trialEnds: day.or(z.literal('')).optional(),
});
const limit = z.number().int().min(0).max(1_000_000).nullable();
const limits = z.strictObject(Object.fromEntries(LIMIT_KEYS.map((k) => [k, limit.optional()]))).nullable();
const locks = z.strictObject(Object.fromEntries(LOCK_KEYS.map((k) => [k, z.boolean().optional()]))).nullable();
const banner = z.strictObject({ text: z.string().trim().max(300), tone: z.enum(['info', 'warning']) }).nullable();
const controls = {
  plan: z.string().trim().max(60).nullable().optional(),
  contact: z.strictObject({ name: z.string().trim().max(100).optional(), email: z.string().trim().max(200).optional(), phone: z.string().trim().max(40).optional() }).nullable().optional(),
  limits: limits.optional(),
  allowedAreas: z.array(z.enum(AREA_KEYS)).max(AREA_KEYS.length).nullable().optional(),
  locks: locks.optional(),
  shared: z.strictObject(Object.fromEntries(SHARED_KEYS.map((k) => [k, z.boolean().optional()]))).nullable().optional(),
  banner: banner.optional(),
};
const password = z.string().min(8, 'At least 8 characters').max(128).regex(/[A-Za-z]/, 'Needs a letter').regex(/\d/, 'Needs a digit');
const email = z.string().trim().toLowerCase().pipe(z.email());
const copyParts = z.array(z.enum(COPY_PART_KEYS as [CopyPart, ...CopyPart[]])).max(COPY_PART_KEYS.length);
const createBody = z.strictObject({
  slug, name: z.string().trim().min(2).max(120),
  ownerEmail: email, ownerName: z.string().trim().max(100).optional(), ownerPassword: password.optional(),
  settings: settings.optional(), notes: z.string().max(2000).optional(), templateFrom: tenantId.optional(), templateParts: copyParts.optional(), ...controls,
});
const updateBody = z.strictObject({ name: z.string().trim().min(2).max(120).optional(), settings: settings.optional(), notes: z.string().max(2000).nullable().optional(), ...controls });
const anything = z.record(z.string(), z.unknown());

const actor = (req: Request) => ({ developerId: req.developer?.id, developerEmail: req.developer?.email, ip: req.ip });
const tenantOf = (req: Request) => Tenants.tenantById(String(req.params.id));
const { requireRole: can } = Developers;

const router = Router();

router.post('/auth/login',
  rateLimit({ name: 'platform-login-ip', limit: 20, windowMs: MINUTE }),
  validate({ body: z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email()), password: z.string().min(1).max(128), code: z.string().trim().max(20).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Developers.login(req.body.email, req.body.password, clientIp(req), req.body.code)));

router.use(Developers.requireDeveloper);
// Looking needs any role; every change below names the role it needs.
router.use((req, _res, next) => (['GET', 'HEAD'].includes(req.method) || req.path.startsWith('/me') ? next() : can('support')(req, _res, next)));

router.get('/me', async (req, res) => ApiResponse.success(res, await Developers.me(req.developer!.id)));
router.post('/me/password', validate({ body: z.strictObject({ current: z.string().min(1).max(128), password: z.string().min(1).max(128) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.changePassword(req.developer!.id, req.body.current, req.body.password)));
const code = z.string().trim().min(1, 'Enter the code').max(20);
router.post('/me/second-factor/start', validate({ body: z.strictObject({ password: z.string().min(1).max(128) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.startSecondFactor(req.developer!.id, req.body.password)));
router.post('/me/second-factor/confirm', validate({ body: z.strictObject({ code }) }),
  async (req, res) => ApiResponse.success(res, await Developers.confirmSecondFactor(req.developer!.id, req.body.code)));
router.post('/me/second-factor/off', validate({ body: z.strictObject({ password: z.string().min(1).max(128), code }) }),
  async (req, res) => ApiResponse.success(res, await Developers.turnOffSecondFactor(req.developer!.id, req.body.password, req.body.code)));
router.post('/me/recovery-codes', validate({ body: z.strictObject({ code }) }),
  async (req, res) => ApiResponse.success(res, await Developers.newRecovery(req.developer!.id, req.body.code)));
router.post('/me/sign-out-everywhere', async (req, res) => { await Developers.signOutEverywhere(req.developer!.id); ApiResponse.success(res, { signedOut: true }); });

/* Developers (owners) */

router.get('/developers', async (_req, res) => ApiResponse.success(res, await Developers.listDevelopers()));
router.post('/developers', can('owner'), validate({ body: z.strictObject({ email, name: z.string().trim().min(1).max(100), password: z.string().max(128).optional(), role: z.enum(DEVELOPER_ROLES).optional() }) }),
  async (req, res) => ApiResponse.created(res, await Developers.addDeveloper(req.body, req.developer!)));
router.patch('/developers/:id', can('owner'), validate({ params: z.strictObject({ id: objectId }), body: z.strictObject({ role: z.enum(DEVELOPER_ROLES).optional(), name: z.string().trim().min(1).max(100).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Developers.changeDeveloper(String(req.params.id), req.body, req.developer!)));
router.post('/developers/:id/status', can('owner'), validate({ params: z.strictObject({ id: objectId }), body: z.strictObject({ status: z.enum(['active', 'disabled']) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.setDeveloperStatus(String(req.params.id), req.body.status, req.developer!)));
router.post('/developers/:id/password', can('owner'), validate({ params: z.strictObject({ id: objectId }) }),
  async (req, res) => ApiResponse.success(res, await Developers.resetDeveloperPassword(String(req.params.id), req.developer!)));

router.post('/developers/:id/second-factor/reset', can('owner'), validate({ params: z.strictObject({ id: objectId }) }),
  async (req, res) => ApiResponse.success(res, await Developers.resetSecondFactor(String(req.params.id), req.developer!)));

/* The platform itself */

router.get('/settings', async (_req, res) => ApiResponse.success(res, await platformSettings()));
router.put('/settings', can('owner'), validate({
  body: z.strictObject({
    maintenance: z.strictObject({ on: z.boolean(), message: z.string().trim().max(300).optional() }).optional(),
    banner: banner.optional(),
    newCompany: z.strictObject({
      trialDays: z.number().int().min(1).max(365).optional(), copyPurpose: z.enum(['demo', 'trial', 'production']).optional(), plan: z.string().trim().max(60).optional(),
      limits: z.strictObject(Object.fromEntries(LIMIT_KEYS.map((k) => [k, z.number().int().min(0).max(1_000_000).optional()]))).optional(),
      allowedAreas: z.array(z.enum(AREA_KEYS)).nullable().optional(),
    }).optional(),
    trialEndAction: z.enum(['read-only', 'suspend', 'nothing']).optional(),
    attention: z.strictObject({
      trialEndingDays: z.number().int().min(0).max(90).optional(), signInWithinDays: z.number().int().min(0).max(90).optional(),
      firstTripWithinDays: z.number().int().min(0).max(365).optional(), quietDays: z.number().int().min(1).max(365).optional(),
    }).optional(),
  }),
}), async (req, res) => {
  const saved = await savePlatformSettings(req.body, req.developer!.email);
  await Tenants.loadTenants();
  await Tenants.logPlatform(actor(req), 'settings', null, `Changed the platform's settings: ${Object.keys(req.body).join(', ')}`);
  ApiResponse.success(res, saved);
});
router.get('/system', async (_req, res) => ApiResponse.success(res, await Controls.system()));

/** Starts every company again: indexes, roles, migrations, default messages. Safe to run any time. */
router.post('/upgrade', can('admin'), async (req, res) => {
  const results = await Tenants.startAllTenants();
  await Tenants.logPlatform(actor(req), 'upgrade', null, `Ran the upgrades on ${results.length} companies: ${results.filter((r) => !r.ok).length} failed`);
  ApiResponse.success(res, results);
});

router.get('/log', validate({ query: z.object({ tenant: z.string().max(30).optional(), action: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.platformLog(req.query as { tenant?: string; limit?: number; action?: string })));

/* Companies */

router.get('/tenants', async (_req, res) => ApiResponse.success(res, await Tenants.listTenants()));

/** One change to several companies: first what it would do to each, then each company changed on its own. */
const bulkChange = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('limits'), limits: limits }),
  z.strictObject({ kind: z.literal('plan'), plan: z.string().trim().max(60).nullable() }),
  z.strictObject({ kind: z.literal('banner'), banner }),
  z.strictObject({ kind: z.literal('allowedAreas'), allowedAreas: z.array(z.enum(AREA_KEYS)).max(AREA_KEYS.length).nullable() }),
  z.strictObject({ kind: z.literal('locks'), locks: z.strictObject(Object.fromEntries(LOCK_KEYS.map((k) => [k, z.boolean().optional()]))) }),
  z.strictObject({ kind: z.literal('setting'), path: z.string().min(1).max(80), value: z.unknown() }),
]);
const bulkBody = z.strictObject({ ids: z.array(tenantId).min(1).max(500), change: bulkChange });
router.post('/bulk/preview', can('admin'), validate({ body: bulkBody }), async (req, res) => ApiResponse.success(res, await previewBulk(req.body.ids, req.body.change as BulkChange)));
router.post('/bulk/apply', can('admin'), validate({ body: bulkBody }), async (req, res) => ApiResponse.success(res, await applyBulk(req.body.ids, req.body.change as BulkChange, actor(req))));
router.post('/tenants', can('admin'), validate({ body: createBody }), async (req, res) => ApiResponse.created(res, await Tenants.createTenant(req.body, actor(req))));
router.get('/tenants/:id', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Tenants.describe(await tenantOf(req))));
router.patch('/tenants/:id', can('admin'), validate({ params: id, body: updateBody }), async (req, res) => ApiResponse.success(res, await Tenants.updateTenant(String(req.params.id), req.body, actor(req))));
router.post('/tenants/:id/status', can('admin'), validate({ params: id, body: z.strictObject({ status: z.enum(['active', 'read-only', 'suspended']), reason: z.string().trim().max(500).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.setTenantStatus(String(req.params.id), req.body.status, req.body.reason, actor(req))));
// The older two, kept for anything that calls them.
router.post('/tenants/:id/suspend', can('admin'), validate({ params: id, body: z.strictObject({ reason: z.string().trim().max(500).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.setTenantStatus(String(req.params.id), 'suspended', req.body.reason, actor(req))));
router.post('/tenants/:id/resume', can('admin'), validate({ params: id }), async (req, res) => ApiResponse.success(res, await Tenants.setTenantStatus(String(req.params.id), 'active', undefined, actor(req))));
router.post('/tenants/:id/delete', can('admin'), validate({ params: id, body: z.strictObject({ confirm: z.string().max(60) }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.deleteTenant(String(req.params.id), req.body.confirm, actor(req))));

/** Every setting of a company, with the defaults and the lists its choices come from (companySettings.service.ts). */
router.get('/tenants/:id/settings', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Settings.settingsBundle(await tenantOf(req))));
const settingsSave = (path: string, words: string, save: (t: Awaited<ReturnType<typeof tenantOf>>, body: unknown) => Promise<{ changes: Settings.Change[]; bundle: unknown }>) =>
  router.put(`/tenants/:id/settings/${path}`, can('admin'), validate({ params: id, body: anything }), async (req, res) => {
    const tenant = await tenantOf(req);
    const { changes, bundle } = await save(tenant, req.body);
    if (changes.length) await Tenants.logPlatform(actor(req), 'settings', tenant, `Changed ${tenant.name}'s ${words}: ${Settings.describeChanges(changes)}`, { changes });
    ApiResponse.success(res, { changes, settings: bundle });
  });
settingsSave('company', 'settings', Settings.saveCompanySettings);
settingsSave('finance', 'money settings', Settings.saveFinanceSettings);
settingsSave('rate-feed', 'exchange-rate feed', Settings.saveRateFeed);

/** Every change to the company's settings, from its own people and from the platform: who, when, from what, to what. */
router.get('/tenants/:id/history', validate({ params: id }), async (req, res) => ApiResponse.success(res, await settingsHistory(await tenantOf(req))));

/** A model company: kept to start others of its kind from. What starting from it would copy, and marking it. */
router.get('/tenants/:id/model', validate({ params: id }), async (req, res) => ApiResponse.success(res, await modelPreview(await tenantOf(req))));
router.put('/tenants/:id/model', can('admin'), validate({ params: id, body: z.strictObject({ description: z.string().trim().min(3, 'Say what kind of company it suits').max(300).nullable() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.setModel(String(req.params.id), req.body.description, actor(req))));

/** Where the company is in getting started, and what it used this month. */
router.get('/tenants/:id/onboarding', validate({ params: id }), async (req, res) => ApiResponse.success(res, await onboarding(await tenantOf(req))));
router.post('/tenants/:id/trial', can('admin'), validate({ params: id, body: z.strictObject({ days: z.number().int().min(1).max(365) }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.extendTrial(String(req.params.id), req.body.days, actor(req))));
router.post('/tenants/:id/make-live', can('admin'), validate({ params: id, body: z.strictObject({}) }),
  async (req, res) => ApiResponse.success(res, await Tenants.makeLive(String(req.params.id), actor(req))));

/** Copies another company's set-up onto this one: settings, areas, workflow, masters, roles, rules. */
router.post('/tenants/:id/copy', can('admin'), validate({ params: id, body: z.strictObject({ from: tenantId, parts: copyParts.min(1).optional() }) }), async (req, res) => {
  const [to, from] = await Promise.all([tenantOf(req), Tenants.tenantById(req.body.from)]);
  const results = await copyConfiguration(from, to, req.body.parts);
  await Tenants.logPlatform(actor(req), 'copy', to, `Set up ${to.name} like ${from.name}: ${(req.body.parts ?? COPY_PART_KEYS).join(', ')}`);
  ApiResponse.success(res, results);
});

/* People */

router.get('/tenants/:id/users', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Controls.users(await tenantOf(req))));
router.post('/tenants/:id/users', can('admin'), validate({ params: id, body: z.strictObject({ name: z.string().trim().min(1).max(100), email, roleIds: z.array(objectId).min(1), password: password.optional() }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const created = await Controls.addUser(tenant, req.body);
  await Tenants.logPlatform(actor(req), 'user', tenant, `Added ${req.body.email} to ${tenant.name}`);
  ApiResponse.created(res, created);
});
const userAction = (path: string, summary: string, body: z.ZodType<object>, run: (t: Awaited<ReturnType<typeof tenantOf>>, userId: string, body: any) => Promise<object>, need: Developers.Need = 'support') =>
  router.post(`/tenants/:id/users/:userId/${path}`, can(need), validate({ params: idAnd('userId'), body }), async (req, res) => {
    const tenant = await tenantOf(req);
    const result = await run(tenant, String(req.params.userId), req.body);
    await Tenants.logPlatform(actor(req), 'user', tenant, `${summary} (${tenant.name}, user ${req.params.userId})`);
    ApiResponse.success(res, result);
  });
userAction('password', 'Set a new password', z.strictObject({ password }), (t, u, b) => Controls.resetUserPassword(t, u, b.password));
userAction('unlock', 'Unlocked a user', z.strictObject({}), (t, u) => Controls.unlock(t, u));
userAction('sign-out', 'Signed a user out everywhere', z.strictObject({}), (t, u) => Controls.signOutUser(t, u));
userAction('status', 'Switched a user on or off', z.strictObject({ status: z.enum(['active', 'disabled']) }), (t, u, b) => Controls.setUserStatus(t, u, b.status), 'admin');
userAction('roles', 'Changed a user\'s roles', z.strictObject({ roleIds: z.array(objectId).min(1) }), (t, u, b) => Controls.setUserRoles(t, u, b.roleIds), 'admin');
/**
 * Support access: a reason is always asked for. Read-only is the usual way and any support developer may use it;
 * opening with changes allowed needs an admin. The server holds the session to it (support.service.ts).
 */
const supportBody = z.strictObject({ reason: z.string().trim().min(5, 'Say why, in a few words').max(300), readOnly: z.boolean().default(true) });
const needsAdminForChanges: import('express').RequestHandler = (req, res, next) => (req.body?.readOnly === false ? can('admin')(req, res, next) : next());
router.post('/tenants/:id/users/:userId/open', can('support'), validate({ params: idAnd('userId'), body: supportBody }), needsAdminForChanges, async (req, res) => {
  const tenant = await tenantOf(req);
  ApiResponse.success(res, await openSupport(tenant, { userId: String(req.params.userId), readOnly: req.body.readOnly, reason: req.body.reason }, { ...actor(req), developerEmail: req.developer!.email }, { ip: clientIp(req), userAgent: req.get('user-agent') }));
});
router.get('/tenants/:id/sessions', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Controls.sessions(await tenantOf(req))));

/* Roles */

const permissions = z.array(z.strictObject({ resource: z.string().min(1).max(60), actions: z.array(z.enum(['*', 'read', 'create', 'update', 'archive', 'delete', 'sensitive'])).min(1) })).max(200);
router.get('/tenants/:id/roles', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Controls.roles(await tenantOf(req))));
router.post('/tenants/:id/roles', can('admin'), validate({ params: id, body: z.strictObject({ key: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), name: z.string().trim().min(1).max(80), description: z.string().max(300).optional(), permissions }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const created = await Controls.addRole(tenant, req.body);
  await Tenants.logPlatform(actor(req), 'role', tenant, `Added the role ${req.body.name} to ${tenant.name}`);
  ApiResponse.created(res, created);
});
router.put('/tenants/:id/roles/:roleId', can('admin'), validate({ params: idAnd('roleId'), body: z.strictObject({ version: z.number().int(), name: z.string().trim().min(1).max(80).optional(), description: z.string().max(300).optional(), permissions: permissions.optional() }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const saved = await Controls.changeRole(tenant, String(req.params.roleId), req.body);
  await Tenants.logPlatform(actor(req), 'role', tenant, `Changed the role ${String(saved.name)} in ${tenant.name}`);
  ApiResponse.success(res, saved);
});

/* Connections */

router.get('/tenants/:id/connections', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Controls.connections(await tenantOf(req))));
router.put('/tenants/:id/connection-rules', can('admin'), validate({ params: id, body: z.record(z.string(), z.strictObject({ providers: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)).max(30).optional(), locked: z.boolean().optional() })) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const saved = await Controls.setConnectionRules(tenant, req.body);
  await Tenants.logPlatform(actor(req), 'connections', tenant, `Changed which connections ${tenant.name} may use`);
  ApiResponse.success(res, saved);
});
const secretParams = z.strictObject({ id: tenantId, connectionId: objectId, key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/) });
// The value is called "secret" so the logger's redaction hides it if a request body is ever logged.
router.put('/tenants/:id/connections/:connectionId/secrets/:key', can('admin'), validate({ params: secretParams, body: z.strictObject({ secret: z.string().min(1, 'Enter the value').max(8000) }) }),
  async (req, res) => ApiResponse.success(res, await saveSecret(await tenantOf(req), String(req.params.connectionId), String(req.params.key), req.body.secret, actor(req))));
router.delete('/tenants/:id/connections/:connectionId/secrets/:key', can('admin'), validate({ params: secretParams }),
  async (req, res) => ApiResponse.success(res, await removeSecret(await tenantOf(req), String(req.params.connectionId), String(req.params.key), actor(req))));
router.post('/tenants/:id/connections/:connectionId/test', can('support'), validate({ params: idAnd('connectionId'), body: z.strictObject({ to: z.string().max(200).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Controls.testOne(await tenantOf(req), String(req.params.connectionId), req.body.to)));
router.post('/tenants/:id/connections/:connectionId/enabled', can('admin'), validate({ params: idAnd('connectionId'), body: z.strictObject({ enabled: z.boolean() }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const saved = await Controls.switchConnection(tenant, String(req.params.connectionId), req.body.enabled);
  await Tenants.logPlatform(actor(req), 'connections', tenant, `Switched ${String(saved.name)} ${req.body.enabled ? 'on' : 'off'} in ${tenant.name}`);
  ApiResponse.success(res, saved);
});

/* Records, activity, exports */

router.get('/tenants/:id/records', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Controls.records(await tenantOf(req))));
router.get('/tenants/:id/activity', validate({ params: id, query: z.object({ page: z.coerce.number().int().min(1).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), entity: z.string().max(60).optional(), action: z.string().max(30).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Controls.activity(await tenantOf(req), req.query as Record<string, unknown>)));
router.get('/tenants/:id/export/:kind', can('admin'), validate({ params: z.strictObject({ id: tenantId, kind: z.enum(['configuration', 'records']) }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const body = req.params.kind === 'configuration' ? await Controls.exportConfiguration(tenant) : await Controls.exportRecords(tenant);
  await Tenants.logPlatform(actor(req), 'export', tenant, `Downloaded ${tenant.name}'s ${req.params.kind}`);
  res.setHeader('Content-Disposition', `attachment; filename="${tenant.slug}-${req.params.kind}-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(body);
});

/** The company's spreadsheets: its workbook, uploads, loads and their history. */
router.use('/tenants/:id/company-data', companyData);

/* Jobs */

router.get('/jobs', (_req, res) => ApiResponse.success(res, Object.entries(Controls.JOBS).map(([key, j]) => ({ key, name: j.name }))));
router.post('/tenants/:id/jobs/:job', can('support'), validate({ params: z.strictObject({ id: tenantId, job: z.enum(Object.keys(Controls.JOBS) as [Controls.JobKey, ...Controls.JobKey[]]) }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const result = await Controls.runJob(tenant, req.params.job as Controls.JobKey);
  await Tenants.logPlatform(actor(req), 'job', tenant, `Ran "${result.name}" for ${tenant.name}`);
  ApiResponse.success(res, result);
});

/* Database */

router.post('/tenants/:id/database', can('owner'), validate({ params: id, body: z.strictObject({ database: z.string().trim().max(38).nullable() }) }), async (req, res) => {
  const tenant = await tenantOf(req);
  const result = await Controls.moveDatabase(tenant.id, req.body.database || null);
  await Tenants.logPlatform(actor(req), 'database', tenant, `Moved ${tenant.name} from ${result.from} to ${result.to} (${result.moved.reduce((n, m) => n + m.count, 0)} records)`);
  ApiResponse.success(res, { ...result, tenant: await Tenants.describe(await tenantOf(req)) });
});

/* Support */

/** Opens the company as its Owner, for support. Both the platform's log and the company's own log record it, with the reason. */
router.post('/tenants/:id/support-session', can('support'), validate({ params: id, body: supportBody }), needsAdminForChanges, async (req, res) => {
  const tenant = await tenantOf(req);
  ApiResponse.success(res, await openSupport(tenant, { readOnly: req.body.readOnly, reason: req.body.reason }, { ...actor(req), developerEmail: req.developer!.email }, { ip: clientIp(req), userAgent: req.get('user-agent') }));
});
router.get('/tenants/:id/support', validate({ params: id }), async (req, res) => ApiResponse.success(res, await supportHistory(await tenantOf(req))));
router.post('/tenants/:id/support/:accessId/end', can('support'), validate({ params: idAnd('accessId') }),
  async (req, res) => ApiResponse.success(res, await endSupport(await tenantOf(req), String(req.params.accessId), { ...actor(req), developerEmail: req.developer!.email })));

/** Resets a demonstration company to its made-up data, with a fresh sign-in for each desk. */
router.post('/tenants/:id/reset-demo', can('admin'), validate({ params: id }), async (req, res) => {
  const tenant = await tenantOf(req);
  const result = await runAsTenant(tenant, async () => resetDemo(await companyName(), { userId: String((await ownerOf())._id) }));
  await Tenants.logPlatform(actor(req), 'reset', tenant, `${req.developer!.email} reset the demonstration ${tenant.name}`);
  ApiResponse.success(res, result);
});

export default router;
