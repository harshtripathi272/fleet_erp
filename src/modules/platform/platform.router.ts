import { Router } from 'express';
import { z } from 'zod';
import { NotFoundError } from '../../core/errors/index.js';
import { clientIp, rateLimit } from '../../core/rateLimit/index.js';
import { ApiResponse } from '../../core/response/index.js';
import { runAsTenant } from '../../core/tenancy/context.js';
import { validate } from '../../middleware/validate.js';
import { supportSession } from '../auth/auth.service.js';
import { Role } from '../roles/role.model.js';
import { companyName, resetDemo } from '../setup/setup.service.js';
import { User } from '../users/user.model.js';
import * as Developers from './developers.service.js';
import * as Tenants from './tenants.service.js';

/**
 * The platform dashboard's API (multi-tenant): developers sign in here, see every company, and create, change,
 * suspend, reset, open and delete them. None of it is reachable with a company's sign-in.
 */

const MINUTE = 60_000;
// A company's id is an ObjectId's hex, or "default" for the first company; developers' ids are ObjectIds.
const id = z.strictObject({ id: z.string().regex(/^([0-9a-f]{24}|default)$/, 'Not an id') });
const slug = z.string().trim().toLowerCase().regex(Tenants.SLUG, '2-30 lowercase letters, digits or dashes');
const settings = z.strictObject({
  copyPurpose: z.enum(['demo', 'trial', 'production']).optional(),
  driverPhoneSimulator: z.boolean().optional(),
  trialEnds: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional(),
});
const password = z.string().min(8, 'At least 8 characters').max(128).regex(/[A-Za-z]/, 'Needs a letter').regex(/\d/, 'Needs a digit');
const createBody = z.strictObject({
  slug, name: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().toLowerCase().pipe(z.email()), ownerName: z.string().trim().max(100).optional(), ownerPassword: password.optional(),
  settings: settings.optional(), notes: z.string().max(2000).optional(),
});
const updateBody = z.strictObject({ name: z.string().trim().min(2).max(120).optional(), settings: settings.optional(), notes: z.string().max(2000).nullable().optional() });

const actor = (req: { developer?: { id: string; email: string }; ip?: string }) => ({ developerId: req.developer?.id, developerEmail: req.developer?.email, ip: req.ip });

const router = Router();

router.post('/auth/login',
  rateLimit({ name: 'platform-login-ip', limit: 20, windowMs: MINUTE }),
  validate({ body: z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email()), password: z.string().min(1).max(128) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.login(req.body.email, req.body.password, clientIp(req))));

router.use(Developers.requireDeveloper);

router.get('/me', async (req, res) => ApiResponse.success(res, await Developers.me(req.developer!.id)));
router.post('/me/password', validate({ body: z.strictObject({ current: z.string().min(1).max(128), password: z.string().min(1).max(128) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.changePassword(req.developer!.id, req.body.current, req.body.password)));
router.post('/me/sign-out-everywhere', async (req, res) => { await Developers.signOutEverywhere(req.developer!.id); ApiResponse.success(res, { signedOut: true }); });

router.get('/developers', async (_req, res) => ApiResponse.success(res, await Developers.listDevelopers()));
router.post('/developers', validate({ body: z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email()), name: z.string().trim().min(1).max(100), password: z.string().max(128).optional() }) }),
  async (req, res) => ApiResponse.created(res, await Developers.addDeveloper(req.body, req.developer!)));
router.post('/developers/:id/status', validate({ params: id, body: z.strictObject({ status: z.enum(['active', 'disabled']) }) }),
  async (req, res) => ApiResponse.success(res, await Developers.setDeveloperStatus(String(req.params.id), req.body.status, req.developer!)));

router.get('/tenants', async (_req, res) => ApiResponse.success(res, await Tenants.listTenants()));
router.post('/tenants', validate({ body: createBody }), async (req, res) => ApiResponse.created(res, await Tenants.createTenant(req.body, actor(req))));
router.get('/tenants/:id', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Tenants.describe(await Tenants.tenantById(String(req.params.id)))));
router.patch('/tenants/:id', validate({ params: id, body: updateBody }), async (req, res) => ApiResponse.success(res, await Tenants.updateTenant(String(req.params.id), req.body, actor(req))));
router.post('/tenants/:id/suspend', validate({ params: id, body: z.strictObject({ reason: z.string().trim().max(500).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.setTenantStatus(String(req.params.id), 'suspended', req.body.reason, actor(req))));
router.post('/tenants/:id/resume', validate({ params: id }), async (req, res) => ApiResponse.success(res, await Tenants.setTenantStatus(String(req.params.id), 'active', undefined, actor(req))));
router.post('/tenants/:id/delete', validate({ params: id, body: z.strictObject({ confirm: z.string().max(60) }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.deleteTenant(String(req.params.id), req.body.confirm, actor(req))));

/** Starts every company again: indexes, roles, migrations, default messages. Safe to run any time. */
router.post('/upgrade', async (req, res) => {
  const results = await Tenants.startAllTenants();
  await Tenants.logPlatform(actor(req), 'upgrade', null, `Ran the upgrades on ${results.length} companies: ${results.filter((r) => !r.ok).length} failed`);
  ApiResponse.success(res, results);
});

/** The company's first active Owner. */
async function ownerOf() {
  const role = await Role.findOne({ key: 'owner' }).select('_id').lean();
  const owner = role ? await User.findOne({ roleIds: role._id, status: 'active' }).sort({ createdAt: 1 }).select('_id email name').lean() : null;
  if (!owner) throw new NotFoundError('This company has no active Owner');
  return owner;
}

/** Opens the company as its Owner, for support. Both the platform's log and the company's own log record it. */
router.post('/tenants/:id/support-session', validate({ params: id }), async (req, res) => {
  const tenant = await Tenants.tenantById(String(req.params.id));
  const session = await runAsTenant(tenant, async () => supportSession((await ownerOf())._id, { ip: clientIp(req), userAgent: req.get('user-agent') }, req.developer!.email));
  await Tenants.logPlatform(actor(req), 'support', tenant, `${req.developer!.email} opened ${tenant.name} as its Owner ${session.user.email}`);
  ApiResponse.success(res, { company: tenant.slug, ...session });
});

/** Resets a demonstration company to its made-up data, with a fresh sign-in for each desk. */
router.post('/tenants/:id/reset-demo', validate({ params: id }), async (req, res) => {
  const tenant = await Tenants.tenantById(String(req.params.id));
  const result = await runAsTenant(tenant, async () => resetDemo(await companyName(), { userId: String((await ownerOf())._id) }));
  await Tenants.logPlatform(actor(req), 'reset', tenant, `${req.developer!.email} reset the demonstration ${tenant.name}`);
  ApiResponse.success(res, result);
});

router.get('/log', validate({ query: z.object({ tenant: z.string().max(30).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }) }),
  async (req, res) => ApiResponse.success(res, await Tenants.platformLog(req.query as { tenant?: string; limit?: number })));

export default router;
