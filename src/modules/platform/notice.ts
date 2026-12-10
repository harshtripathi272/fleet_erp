import { currentTenant } from '../../core/tenancy/context.js';
import { readOnlyReason } from '../../middleware/tenant.js';
import { platformSettings } from './settings.service.js';

/** What every screen of the company shows at the top: the platform's notices, and why nothing can be changed. */
export async function companyNotice() {
  const tenant = currentTenant();
  const platform = await platformSettings();
  const banners = [tenant.banner, platform.banner].filter((b): b is { text: string; tone: 'info' | 'warning' } => Boolean(b?.text));
  const readOnly = await readOnlyReason(tenant);
  return { banners, readOnly: readOnly ?? null };
}
