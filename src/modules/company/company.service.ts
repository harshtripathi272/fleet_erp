import mongoose from 'mongoose';
import { clearAreasCache } from './areas.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../core/errors/index.js';
import { currentTenant, type TenantLocks } from '../../core/tenancy/context.js';
import { assertUnlocked } from '../../core/tenancy/controls.js';
import { AREAS } from './areaList.js';
import { audit, comparable, diff } from '../../core/masters/audit.js';
import { getRefTarget } from '../../core/masters/registry.js';
import { ValidationError } from '../../core/errors/index.js';
import type { Plain } from '../../core/masters/types.js';
import { Company } from './company.model.js';
import { refreshRegional } from './regional.js';
import { companyModel, companyModelNames } from '../../core/tenancy/model.js';

const presentDoc = (doc: Plain) => { const { _id, singleton, ...rest } = comparable(doc) as Plain; return { id: _id, ...rest }; };
/** The record as saved, and the regional settings in effect (the company's, else its country's, else the defaults). */
/**
 * The company, with what applies now beside what it stored: regional formats, and Company → Freight with every
 * default filled in and the settings a later phase acts on (#135), so the settings page can say "Not built yet".
 */
const present = async (doc: Plain) => {
  const { freightSettings, NOT_BUILT, NOT_BUILT_VALUES } = await import('../freight/settings.js');
  return { ...presentDoc(doc), effectiveRegional: await refreshRegional(), effectiveFreight: await freightSettings(), freightNotBuilt: NOT_BUILT, freightNotBuiltValues: NOT_BUILT_VALUES };
};
/** Audit-friendly copy without the internal singleton marker. */
const auditable = (doc: Plain) => { const { singleton, ...rest } = doc; return rest; };

async function assertRef(key: string, target: string, value: unknown) {
  if (!value) return;
  const t = getRefTarget(target);
  if (!t || !(await t.model.exists({ _id: value, status: 'active' }))) throw new ValidationError(`No active ${target.replace(/s$/, '')} with this id`, { [key]: ['Not found or inactive'] });
}

export async function getCompany() {
  const doc = await Company.findOne().lean();
  if (!doc) throw new NotFoundError('Company details have not been saved yet');
  return present(doc as Plain);
}

/**
 * Amounts are kept in the base currency as well as their own, so with money on record, changing it would turn 50,000
 * cedis into 50,000 dollars on every balance and report. Before any money moves it's only a setting.
 */
async function assertBaseCurrencyFree(current: unknown, next: unknown) {
  if (next === undefined || !current || String(current) === String(next)) return;
  const names = ['FundRequest', 'Expense', 'Settlement', 'Invoice', 'CustomerPayment'];
  const used = await Promise.all(names.map((name) => (companyModelNames().includes(name) ? companyModel(name).exists({}) : null)));
  if (used.some(Boolean)) throw new ConflictError('The base currency can\'t change once money has been recorded: every amount and balance is kept in it.');
}

export async function saveCompany(input: Plain, actorId?: string, requestId?: string) {
  await assertRef('countryId', 'countries', input.countryId);
  await assertRef('baseCurrencyId', 'currencies', input.baseCurrencyId);
  const { version, ...changes } = input;
  const existing = await Company.findOne();
  assertCompanyControls(changes, (existing?.toObject() ?? {}) as Plain);
  if (!existing) {
    if (!changes.legalName) throw new ValidationError('Legal name is required', { legalName: ['Required'] });
    const created = await Company.create({ ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== null)), updatedBy: actorId });
    clearAreasCache();
    await audit({ entity: 'company', entityId: created._id, action: 'create', actorId, requestId, changes: diff({}, auditable(created.toObject() as Plain)) });
    return present(created.toObject() as Plain);
  }
  if (version === undefined) throw new ValidationError('Send the version you edited', { version: ['Required when updating'] });
  await assertBaseCurrencyFree(existing.get('baseCurrencyId'), changes.baseCurrencyId);
  if (version !== existing.version) throw new ConflictError('Company details were changed by someone else. Reload and try again.', { currentVersion: existing.version });
  const before = existing.toObject() as Plain;
  for (const [key, value] of Object.entries(changes)) {
    // Operations and Maintenance settings merge, so saving one setting doesn't reset the others.
    if ((key === 'operations' || key === 'maintenance') && value) existing.set(key, { ...((before[key] as Plain | undefined) ?? {}), ...(value as Plain) });
    // Freight settings merge, and a null puts one back to its default (#135).
    else if (key === 'freight' && value) {
      const merged: Plain = { ...((before.freight as Plain | undefined) ?? {}) };
      for (const [k, v] of Object.entries(value as Plain)) { if (v === null) delete merged[k]; else merged[k] = v; }
      existing.set(key, merged);
    }
    else if (key === 'regional' && value) {
      const merged = { ...((before.regional as Plain | undefined) ?? {}), ...(value as Plain) };
      existing.set(key, Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null && v !== undefined)));
    }
    // Brand and watermark merge the same way; a null clears that one setting (a logo removed, say).
    else if ((key === 'brand' || key === 'watermark') && value) {
      const merged: Plain = { ...((before[key] as Plain | undefined) ?? {}) };
      for (const [k, v] of Object.entries(value as Plain)) { if (v === null) delete merged[k]; else merged[k] = v; }
      existing.set(key, merged);
    }
    else existing.set(key, value === null ? undefined : value);
  }
  if (!existing.isModified()) return present(before);
  existing.set('updatedBy', actorId);
  await existing.save();
  clearAreasCache();
  await audit({ entity: 'company', entityId: existing._id, action: 'update', actorId, requestId, changes: diff(auditable(before), auditable(existing.toObject() as Plain)) });
  return present(existing.toObject() as Plain);
}

/**
 * What the platform holds the company's own people to (multi-tenant): parts it locked, and areas it does not allow.
 * A part sent unchanged is fine (the settings screen sends the whole record).
 */
function assertCompanyControls(changes: Plain, before: Plain) {
  const tenant = currentTenant();
  if (tenant.allowedAreas && Array.isArray(changes.modules)) {
    const refused = (changes.modules as string[]).filter((m) => !tenant.allowedAreas!.includes(m) && !AREAS.some((a) => a.key === m && 'always' in a && a.always));
    if (refused.length) throw new ForbiddenError(`This company's plan doesn't include ${refused.map((k) => AREAS.find((a) => a.key === k)?.name ?? k).join(', ')}. Ask the platform to allow it.`);
  }
  if (tenant.viaPlatform || !tenant.locks) return;
  const MERGED = new Set(['brand', 'watermark', 'regional']);
  const after = (k: string) => (MERGED.has(k) && changes[k] ? { ...((before[k] as Plain | undefined) ?? {}), ...(changes[k] as Plain) } : changes[k]);
  const same = (k: string) => JSON.stringify(comparable(after(k)) ?? null) === JSON.stringify(comparable(before[k]) ?? null);
  const parts: [keyof TenantLocks, string[]][] = [
    ['areas', ['modules']], ['brand', ['brand', 'watermark', 'logoUrl']], ['regional', ['regional', 'countryId', 'timezone', 'dateFormat', 'fiscalYearStartMonth']], ['workspace', ['vocabulary', 'stages', 'desks']],
  ];
  for (const [lock, keys] of parts) {
    if (!tenant.locks[lock]) continue;
    const changed = keys.filter((k) => k in changes && !same(k));
    if (changed.length) assertUnlocked(lock);
  }
}
