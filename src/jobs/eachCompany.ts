import { logger } from '../core/logger/index.js';
import { forEachCompany } from '../core/tenancy/context.js';
import { refreshRegional } from '../modules/company/regional.js';
import { loadTenants } from '../modules/platform/tenants.service.js';

/**
 * A scheduled job's work, once for each active company on the server (multi-tenant), each kept to its own records
 * and with its own formats. Returns true when it failed for any company; the others still ran.
 */
export async function eachCompany(label: string, work: () => Promise<void>): Promise<boolean> {
  await loadTenants().catch((err) => logger.warn({ err }, 'The list of companies could not be read: running for the default company only'));
  let failed = false;
  await forEachCompany(async () => {
    await refreshRegional();
    await work();
  }, (err, tenant) => {
    failed = true;
    logger.error({ err, company: tenant.slug }, `${label} crashed`);
  });
  return failed;
}
