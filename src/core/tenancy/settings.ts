import { env } from '../../config/env.js';
import { currentTenant, type CopyPurpose } from './context.js';

/**
 * What kind of copy a company is, and whether its simulators are on (multi-tenant). The platform sets them for each
 * company; a company it has not set them for (the first one, adopted from MONGODB_URI) keeps the server's own
 * COPY_PURPOSE, TRIAL_ENDS and DRIVER_PHONE_SIMULATOR, as a single-company copy always has.
 */
export const copyPurpose = (): CopyPurpose => currentTenant().settings.copyPurpose ?? (currentTenant().isDefault ? env.COPY_PURPOSE : 'production');

/** The simulated driver phone and the drive simulator, labelled "simulated". Never on a production company. */
export const simulatorOn = (): boolean => {
  const own = currentTenant().settings.driverPhoneSimulator;
  // The first company keeps the server's setting until the platform sets one; any other company has it off unless set.
  if (own === undefined) return currentTenant().isDefault ? env.DRIVER_PHONE_SIMULATOR : false;
  return own && copyPurpose() !== 'production';
};

/** The last day of a trial company, YYYY-MM-DD. */
export const trialEnds = (): string | null => (copyPurpose() === 'trial' ? currentTenant().settings.trialEnds ?? env.TRIAL_ENDS ?? null : null);

/**
 * A link into the app for the current company: the server's address with the company's code, so the sign-in page
 * opens on the right company. `hash` is the app's own place, e.g. "#reset=…".
 */
export const companyLink = (hash = '') => {
  const base = env.APP_URL.replace(/\/$/, '');
  return listed() ? `${base}/?company=${encodeURIComponent(currentTenant().slug)}${hash}` : `${base}${hash ? `/${hash}` : ''}`;
};

/** The address an outside service calls for the current company (webhooks): the API path with the company's code. */
export const companyApiUrl = (path: string) => {
  const base = env.APP_URL.replace(/\/$/, '');
  return listed() ? `${base}/api/v1/t/${encodeURIComponent(currentTenant().slug)}${path}` : `${base}/api/v1${path}`;
};

/** A server with no list of companies (one company, as before) keeps its links as they always were. */
const listed = () => currentTenant().id !== 'default';
