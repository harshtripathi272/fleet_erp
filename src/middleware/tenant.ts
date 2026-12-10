import type { RequestHandler } from 'express';
import { ForbiddenError, NotFoundError } from '../core/errors/index.js';
import { currentTenant, runAsTenant, type Tenant } from '../core/tenancy/context.js';
import { platformSettings } from '../modules/platform/settings.service.js';
import { freshTenants, tenantBySlug } from '../modules/platform/tenants.service.js';

/**
 * Which company a request is for (multi-tenant), before anything reads a database:
 * - a link's path, `/api/v1/t/<code>/…` (webhooks and links sent out of the app, which carry no header), or
 * - the web app's `X-Company: <code>` header, or
 * - neither: the default company, the one in MONGODB_URI's database (a single-company server works as it always has).
 * The rest of the request then reads and writes only that company's database. A sign-in token names its company
 * too, and is refused in any other (see authenticate.ts).
 */
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
// Signing in and out, and one's own password, work in a read-only company: people still need to get in to look.
const ALWAYS_OPEN = ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout', '/api/v1/auth/change-password', '/api/v1/auth/forgot-password', '/api/v1/auth/reset-password'];

/** Why the company can't be changed right now, or nothing when it can. */
export async function readOnlyReason(tenant: Tenant): Promise<string | undefined> {
  const platform = await platformSettings();
  if (platform.maintenance.on) return platform.maintenance.message || 'the server is under maintenance';
  return tenant.status === 'read-only' ? tenant.readOnlyReason ?? 'set by the platform' : undefined;
}

const PREFIX = /^\/api\/v1\/t\/([A-Za-z0-9-]{2,30})(\/[^?]*)?(\?.*)?$/i;

export const tenantContext: RequestHandler = async (req, _res, next) => {
  let code: string | undefined;
  const prefixed = PREFIX.exec(req.url);
  if (prefixed) {
    code = prefixed[1]!.toLowerCase();
    req.url = `/api/v1${prefixed[2] ?? '/'}${prefixed[3] ?? ''}`;
    // Everything after reads the address without the company's part, as if the code had come in the header.
    req.originalUrl = req.url;
  }
  // Express matches routes whatever the letter case, so this does too: /API/v1/… is still a company's request.
  const path = req.url.toLowerCase();
  if (!path.startsWith('/api/') || path.startsWith('/api/v1/platform') || path.startsWith('/api/v1/health')) return next();
  if (!code) {
    const header = req.get('x-company')?.trim().toLowerCase();
    if (header) code = header;
  }
  if (!code) await freshTenants().catch(() => undefined);
  const tenant = code ? await tenantBySlug(code) : currentTenant();
  if (!tenant) throw new NotFoundError(`No company has the code "${code}". Check the code and try again.`);
  if (tenant.status === 'suspended') throw new ForbiddenError(`${tenant.name} is suspended on this server. Contact your administrator.`);
  // Read-only (the platform's choice, a trial that ended, or maintenance): anyone may sign in and look, nobody changes anything.
  const readOnly = await readOnlyReason(tenant);
  if (readOnly && !SAFE.has(req.method) && !ALWAYS_OPEN.some((p) => path.startsWith(p))) throw new ForbiddenError(`${tenant.name} is read-only: ${readOnly}. Nothing can be changed for now.`);
  runAsTenant(tenant, next);
};
