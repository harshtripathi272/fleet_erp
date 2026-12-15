import mongoose from 'mongoose';
import { PlatformSettings, type PlatformSettingsRecord } from './platform.models.js';

/**
 * The platform's own settings (multi-tenant): maintenance (every company read-only), a notice on every company's
 * screens, what a new company starts with, and what happens when a trial ends. Read often, so kept for a few
 * seconds; a save here clears it at once (another server catches up within those seconds).
 */

export type PlatformSettingsView = Omit<PlatformSettingsRecord, '_id'>;

const DEFAULTS: PlatformSettingsView = {
  maintenance: { on: false },
  banner: null,
  newCompany: { trialDays: 30, copyPurpose: 'trial' },
  trialEndAction: 'read-only',
  attention: { trialEndingDays: 7, signInWithinDays: 2, firstTripWithinDays: 7, quietDays: 14 },
};

const TTL_MS = 10_000;
let cached: { at: number; value: PlatformSettingsView } | null = null;

export async function platformSettings(): Promise<PlatformSettingsView> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  // With no database (yet), the last settings read, or the defaults: a request is never held up waiting for one.
  if (mongoose.connection.readyState !== 1) return cached?.value ?? DEFAULTS;
  const record = await PlatformSettings().findById('platform').lean<PlatformSettingsRecord>();
  const value: PlatformSettingsView = {
    ...DEFAULTS,
    ...(record ?? {}),
    maintenance: { ...DEFAULTS.maintenance, ...(record?.maintenance ?? {}) },
    newCompany: { ...DEFAULTS.newCompany, ...(record?.newCompany ?? {}) },
    attention: { ...DEFAULTS.attention, ...Object.fromEntries(Object.entries(record?.attention ?? {}).filter(([, v]) => typeof v === 'number')) },
  };
  delete (value as Partial<PlatformSettingsRecord>)._id;
  cached = { at: Date.now(), value };
  return value;
}

/** The settings as last read, for code that can't wait (the request filter reads them through platformSettings first). */
export const cachedPlatformSettings = (): PlatformSettingsView => cached?.value ?? DEFAULTS;

export async function savePlatformSettings(changes: Partial<PlatformSettingsView>, by: string) {
  const current = await platformSettings();
  const next = {
    ...current,
    ...changes,
    maintenance: { ...current.maintenance, ...(changes.maintenance ?? {}) },
    newCompany: changes.newCompany ? { ...current.newCompany, ...changes.newCompany } : current.newCompany,
    attention: { ...current.attention, ...(changes.attention ?? {}) },
    updatedBy: by,
  };
  await PlatformSettings().updateOne({ _id: 'platform' }, { $set: next }, { upsert: true });
  cached = null;
  return platformSettings();
}

export function clearPlatformSettingsCache() {
  cached = null;
}
