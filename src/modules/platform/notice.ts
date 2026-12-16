import { currentTenant } from '../../core/tenancy/context.js';
import { readOnlyReason } from '../../middleware/tenant.js';
import { platformSettings } from './settings.service.js';
import { supportContext } from './support.service.js';

/**
 * What every screen of the company shows at the top: the platform's notices, why nothing can be changed, and, for a
 * developer's support access, a bar that says so (read-only, or changes allowed) with the reason and until when.
 */
export async function companyNotice() {
  const tenant = currentTenant();
  const platform = await platformSettings();
  const support = supportContext.getStore();
  const banners = [tenant.banner, platform.banner].filter((b): b is { text: string; tone: 'info' | 'warning' } => Boolean(b?.text));
  const until = support ? support.expiresAt.toISOString().slice(11, 16) : '';
  if (support && !support.readOnly) banners.unshift({ tone: 'warning', text: `Platform support (${support.developerEmail}) is signed in as this person, with changes allowed, until ${until} UTC. Reason: ${support.reason}` });
  const readOnly = support?.readOnly ? `platform support view by ${support.developerEmail} until ${until} UTC (reason: ${support.reason})` : await readOnlyReason(tenant);
  return {
    banners, readOnly: readOnly ?? null,
    support: support ? { developerEmail: support.developerEmail, reason: support.reason, readOnly: support.readOnly, expiresAt: support.expiresAt } : null,
  };
}
