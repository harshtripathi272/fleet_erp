import type { RequestHandler } from 'express';
import { runAsPlatform } from '../../core/tenancy/context.js';
import { companyDataRouter } from '../meta/companyData/router.js';
import * as Developers from './developers.service.js';
import * as Tenants from './tenants.service.js';

/**
 * Loading a company's spreadsheets for it, from the platform: the same workbook, check, load and history its own people
 * have (/meta/company-data), for any company, past its plan limits and locks. Any developer may look; checking a file
 * needs support; taking all the company's records out, loading and taking back need an admin.
 */
const needsAdmin: RequestHandler = (req, res, next) => (/\/(load|undo)$/.test(req.path) || req.query.filled === 'true' ? Developers.requireRole('admin')(req, res, next) : next());

const router = companyDataRouter(async (req) => {
  const tenant = await Tenants.tenantById(String(req.params.id));
  const developer = req.developer!;
  return {
    who: { name: developer.name || developer.email, requestId: req.requestId, viaPlatform: true, can: () => true },
    run: (fn) => runAsPlatform(tenant, fn),
    done: (summary) => Tenants.logPlatform({ developerId: developer.id, developerEmail: developer.email, ip: req.ip }, 'data', tenant, `${summary} (${tenant.name})`),
  };
});
export default [needsAdmin, router];
