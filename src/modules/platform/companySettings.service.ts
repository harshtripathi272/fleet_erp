import type { z } from 'zod';
import '../../core/errors/zodMessages.js';
import { ValidationError } from '../../core/errors/index.js';
import { comparable } from '../../core/masters/audit.js';
import { getMaster } from '../../core/masters/registry.js';
import type { Plain } from '../../core/masters/types.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { AREAS, DEFAULT_AREAS, type AreaKey } from '../company/areaList.js';
import { clearAreasCache } from '../company/areas.js';
import { Company, FREIGHT_DEFAULTS, MAINTENANCE_DEFAULTS, OPERATIONS_DEFAULTS } from '../company/company.model.js';
import { saveCompanySchema } from '../company/company.schema.js';
import { saveCompany } from '../company/company.service.js';
import { refreshRegional } from '../company/regional.js';
import { workspace } from '../company/workspace.js';
import { financeSettingsSchema } from '../finance/billing/billing.schema.js';
import { rateFeedSettingsSchema } from '../finance/finance.schema.js';
import { feedStatus, saveFeedSettings } from '../finance/rateFeed.service.js';
import { getSettings, saveSettings } from '../finance/settings.service.js';
import { Role } from '../roles/role.model.js';

/**
 * Every setting of one company, for the platform's settings forms (multi-tenant): what it stored, the defaults
 * that apply where it stored nothing, the lists its choices come from, and saves checked with the same rules as
 * the company's own screens. Each save says exactly which settings changed, from what to what, for the log.
 */

const as = <T>(tenant: Tenant, fn: () => Promise<T>) => runAsPlatform(tenant, fn);

const WATERMARK_DEFAULTS = { mode: 'off', text: null, opacity: 0.08, angle: 35, tripSheet: true, statement: true, invoice: true, screens: false };
const TOP_DEFAULTS = { dateFormat: 'DD/MM/YYYY', fiscalYearStartMonth: 1, allowSelfRegistration: false };

/** A short list of a master's active records, for a setting that picks one of them. */
async function pickList(master: string, fields: string, label: (r: Plain) => string, extra: (r: Plain) => Plain = () => ({})) {
  const def = getMaster(master);
  if (!def) return [];
  const rows = await def.model.find({ status: 'active' }).select(fields).sort({ code: 1, name: 1 }).limit(300).lean<Plain[]>();
  return rows.map((r) => ({ value: String(r._id), label: label(r), ...extra(r) }));
}

export const settingsBundle = (t: Tenant) => as(t, async () => {
  const [record, finance, feed, ws, regional, currencies, countries, consignmentTypes, roles] = await Promise.all([
    Company.findOne().lean<Plain>(),
    getSettings().catch(() => null),
    feedStatus().catch(() => null),
    workspace().catch(() => null),
    refreshRegional().catch(() => null),
    pickList('currencies', 'code name minorUnits', (r) => `${r.code} · ${r.name}`, (r) => ({ code: r.code, minorUnits: r.minorUnits ?? 2 })),
    pickList('countries', 'code name', (r) => String(r.name)),
    pickList('consignment-types', 'code name', (r) => String(r.name)),
    Role.find({ status: 'active' }).select('key name').sort({ name: 1 }).lean<Plain[]>(),
  ]);
  const { NOT_BUILT, NOT_BUILT_VALUES } = await import('../freight/settings.js');
  const company: Plain | null = record ? (() => { const { _id, singleton: _s, ...rest } = comparable(record) as Plain; return { id: String(_id), ...rest }; })() : null;
  const chosen = (company?.modules as AreaKey[] | undefined) ?? null;
  return {
    company,
    defaults: {
      operations: OPERATIONS_DEFAULTS, maintenance: MAINTENANCE_DEFAULTS, freight: FREIGHT_DEFAULTS, watermark: WATERMARK_DEFAULTS, ...TOP_DEFAULTS,
      // Regional settings left empty follow the company's country, else the app's defaults: this is what applies now.
      regional: regional ?? {},
    },
    notBuilt: { freight: NOT_BUILT, freightValues: NOT_BUILT_VALUES },
    finance,
    rateFeed: feed ? { provider: feed.provider, currencyIds: feed.currencyIds, fetchAt: feed.fetchAt, providers: feed.providers, keyConfigured: feed.keyConfigured, lastRun: feed.runs[0] ?? null } : null,
    workspace: ws,
    areas: AREAS.map((a) => ({
      key: a.key, name: a.name, description: a.description, state: a.state, always: 'always' in a && Boolean(a.always), within: 'within' in a ? a.within : null,
      allowed: !t.allowedAreas || t.allowedAreas.includes(a.key), on: Boolean(('always' in a && a.always) || (chosen ?? DEFAULT_AREAS).includes(a.key)),
    })),
    lists: { currencies, countries, consignmentTypes, roles: roles.map((r) => ({ value: String(r.key), label: String(r.name) })) },
  };
});

export interface Change { path: string; from: unknown; to: unknown }

/** Every leaf that differs between two settings objects, as "operations.averageSpeedKmh: 62 → 70". */
export function changesBetween(before: unknown, after: unknown, prefix = ''): Change[] {
  const plain = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
  if (plain(before) || plain(after)) {
    const a = (plain(before) ? before : {}) as Plain;
    const b = (plain(after) ? after : {}) as Plain;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((k) => !['version', 'updatedAt', 'createdAt', 'updatedBy', 'createdBy', 'id', '_id', 'tenantId', 'singleton', 'defaults', 'pivotCurrencyCode'].includes(k))
      .flatMap((k) => changesBetween(a[k], b[k], prefix ? `${prefix}.${k}` : k));
  }
  const same = JSON.stringify(comparable(before) ?? null) === JSON.stringify(comparable(after) ?? null);
  return same ? [] : [{ path: prefix, from: before ?? null, to: after ?? null }];
}

/** Checks a body against a schema, naming the setting at fault ("operations.averageSpeedKmh"), not only its group. */
export function check<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const fields: Record<string, string[]> = {};
  const plain = (issue: z.core.$ZodIssue) => {
    const limit = (issue as { maximum?: number | bigint; minimum?: number | bigint }).maximum ?? (issue as { minimum?: number | bigint }).minimum;
    if (issue.code === 'too_big' && typeof limit === 'number' && (issue as { origin?: string }).origin === 'number') return `At most ${limit}`;
    if (issue.code === 'too_small' && typeof limit === 'number' && (issue as { origin?: string }).origin === 'number') return `At least ${limit}`;
    if (issue.code === 'unrecognized_keys') return `No such setting: ${issue.keys.join(', ')}`;
    return issue.message;
  };
  for (const issue of result.error.issues) (fields[issue.path.join('.') || 'settings'] ??= []).push(plain(issue));
  const count = Object.keys(fields).length;
  throw new ValidationError(count === 1 ? `Check the marked setting: ${Object.values(fields)[0]![0]}` : `Check the ${count} marked settings`, fields);
}

export const saveCompanySettings = (t: Tenant, input: unknown) => as(t, async () => {
  const body = check(saveCompanySchema, input);
  const before = await Company.findOne().lean<Plain>();
  await saveCompany(body as Plain);
  clearAreasCache();
  await refreshRegional();
  const after = await Company.findOne().lean<Plain>();
  return { changes: changesBetween(before ?? {}, after ?? {}), bundle: await settingsBundle(t) };
});

export const saveFinanceSettings = (t: Tenant, input: unknown) => as(t, async () => {
  const body = check(financeSettingsSchema, input);
  const before = await getSettings();
  const after = await saveSettings(body as never);
  return { changes: changesBetween({ money: before.money, billing: before.billing }, { money: after.money, billing: after.billing }), bundle: await settingsBundle(t) };
});

export const saveRateFeed = (t: Tenant, input: unknown) => as(t, async () => {
  const body = check(rateFeedSettingsSchema, input);
  const before = await feedStatus();
  const after = await saveFeedSettings(body);
  const pick = (f: typeof before) => ({ rateFeed: { provider: f.provider, currencyIds: f.currencyIds, fetchAt: f.fetchAt } });
  return { changes: changesBetween(pick(before), pick(after)), bundle: await settingsBundle(t) };
});

/** "operations.averageSpeedKmh 62 → 70; brand.accent cleared", short enough for one log line. */
export function describeChanges(changes: Change[]) {
  const show = (v: unknown) => (v === null || v === undefined || v === '' ? 'default' : Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : typeof v === 'object' ? 'changed' : String(v).slice(0, 40));
  if (!changes.length) return 'nothing changed';
  const head = changes.slice(0, 6).map((c) => `${c.path} ${show(c.from)} → ${show(c.to)}`).join('; ');
  return changes.length > 6 ? `${head}; and ${changes.length - 6} more` : head;
}
