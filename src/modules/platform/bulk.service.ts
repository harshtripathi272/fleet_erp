import { ValidationError } from '../../core/errors/index.js';
import type { Plain } from '../../core/masters/types.js';
import { runAsPlatform, type Tenant, type TenantLocks } from '../../core/tenancy/context.js';
import { AREA_KEYS, DEFAULT_AREAS } from '../company/areaList.js';
import { Company, FREIGHT_DEFAULTS, MAINTENANCE_DEFAULTS, OPERATIONS_DEFAULTS } from '../company/company.model.js';
import { saveCompanySchema } from '../company/company.schema.js';
import { STAGE_KEYS } from '../company/workspace.js';
import { changesBetween, check, describeChanges, saveCompanySettings, type Change } from './companySettings.service.js';
import { Tenants as TenantRecords, type TenantRecord } from './platform.models.js';
import { logPlatform, tenantById, updateTenant, type Actor, type TenantControls } from './tenants.service.js';

/**
 * One change to several companies at once (multi-tenant): a limit, the plan, the notice, the areas allowed, a lock,
 * or one setting. First a preview says what changes in each company, from what to what; then each company is
 * changed on its own, so one that fails (a wrong value, a company changed meanwhile) says why and the rest go on.
 * Each company's change is in the platform log like a change made on its own page.
 */

export type BulkChange =
  | { kind: 'limits'; limits: TenantControls['limits'] }
  | { kind: 'plan'; plan: string | null }
  | { kind: 'banner'; banner: { text: string; tone: 'info' | 'warning' } | null }
  | { kind: 'allowedAreas'; allowedAreas: string[] | null }
  | { kind: 'locks'; locks: TenantLocks }
  | { kind: 'setting'; path: string; value: unknown };

/** Settings that may be changed on several companies: how they work, never who they are (names, tax ids, logos). */
const GROUPS = ['operations', 'maintenance', 'freight', 'regional', 'watermark'] as const;
const TOP = ['dateFormat', 'fiscalYearStartMonth', 'allowSelfRegistration'] as const;
const DEFAULTS: Record<string, Plain> = { operations: OPERATIONS_DEFAULTS as Plain, maintenance: MAINTENANCE_DEFAULTS as Plain, freight: FREIGHT_DEFAULTS as Plain };

/** The setting's place, checked: "operations.averageSpeedKmh", "stages.funding.off", "areas.tracking" or a top-level one. */
function settingPath(path: string) {
  const parts = path.split('.');
  if (parts.length === 2 && (GROUPS as readonly string[]).includes(parts[0]!)) return { group: parts[0] as (typeof GROUPS)[number], key: parts[1]! };
  if (parts.length === 1 && (TOP as readonly string[]).includes(parts[0]!)) return { top: parts[0]! };
  if (parts.length === 3 && parts[0] === 'stages' && (STAGE_KEYS as string[]).includes(parts[1]!) && parts[2] === 'off') return { stage: parts[1]! };
  if (parts.length === 2 && parts[0] === 'areas' && (AREA_KEYS as readonly string[]).includes(parts[1]!)) return { area: parts[1]! };
  throw new ValidationError(`"${path}" can't be changed on several companies at once: choose a setting of how the company works`, { path: ['Not offered'] });
}

/** The body the company's settings save takes for this one setting, and the value before, as the company has it. */
function settingBody(company: Plain | null, path: string, value: unknown): { body: Plain; before: unknown } {
  const p = settingPath(path);
  if ('group' in p && p.group) {
    const stored = (company?.[p.group] as Plain | undefined) ?? {};
    return { body: { [p.group]: { [p.key]: value } }, before: stored[p.key] ?? DEFAULTS[p.group]?.[p.key] ?? null };
  }
  if ('top' in p && p.top) return { body: { [p.top]: value }, before: company?.[p.top] ?? null };
  if ('stage' in p && p.stage) {
    if (typeof value !== 'boolean') throw new ValidationError('A stage is switched off or on: true or false', { value: ['Not true or false'] });
    const stages = { ...((company?.stages as Plain | undefined) ?? {}) };
    const before = Boolean((stages[p.stage] as Plain | undefined)?.off);
    stages[p.stage] = { ...((stages[p.stage] as Plain | undefined) ?? {}), off: value };
    return { body: { stages }, before };
  }
  if (typeof value !== 'boolean') throw new ValidationError('An area is switched off or on: true or false', { value: ['Not true or false'] });
  const area = (p as { area: string }).area;
  const modules = ((company?.modules as string[] | undefined) ?? DEFAULT_AREAS) as string[];
  const before = modules.includes(area);
  return { body: { modules: value ? [...new Set([...modules, area])] : modules.filter((m) => m !== area) }, before };
}

const recordOf = (id: string) => TenantRecords().findById(id).lean<TenantRecord>();

/** The tenant-record part of a change, as updateTenant takes it. */
function controlsOf(change: BulkChange): TenantControls {
  switch (change.kind) {
    case 'limits': return { limits: change.limits };
    case 'plan': return { plan: change.plan };
    case 'banner': return { banner: change.banner };
    case 'allowedAreas': return { allowedAreas: change.allowedAreas };
    case 'locks': return { locks: change.locks };
    default: return {};
  }
}

/** What the platform record of a company would hold after the change, for the preview. */
function afterControls(r: TenantRecord, change: BulkChange): Plain {
  switch (change.kind) {
    case 'limits': {
      const next: Plain = { ...(r.limits ?? {}) };
      for (const [k, v] of Object.entries(change.limits ?? {})) { if (v === null) delete next[k]; else if (typeof v === 'number') next[k] = v; }
      return { limits: change.limits === null ? {} : next };
    }
    case 'plan': return { plan: change.plan?.trim() || null };
    case 'banner': return { banner: change.banner?.text?.trim() ? { text: change.banner.text.trim(), tone: change.banner.tone } : null };
    case 'allowedAreas': return { allowedAreas: change.allowedAreas };
    case 'locks': return { locks: { ...(r.locks ?? {}), ...change.locks } };
    default: return {};
  }
}
const beforeControls = (r: TenantRecord, change: BulkChange): Plain => ({
  limits: { limits: r.limits ?? {} }, plan: { plan: r.plan ?? null }, banner: { banner: r.banner ?? null }, allowedAreas: { allowedAreas: r.allowedAreas ?? null }, locks: { locks: r.locks ?? {} }, setting: {},
}[change.kind]);

export interface BulkPreviewRow { id: string; slug: string; name: string; changes: Change[]; problem: string | null }

async function previewOne(tenant: Tenant, change: BulkChange): Promise<BulkPreviewRow> {
  const row = { id: tenant.id, slug: tenant.slug, name: tenant.name };
  try {
    if (change.kind === 'setting') {
      const company = await runAsPlatform(tenant, () => Company.findOne().lean<Plain>());
      if (!company) return { ...row, changes: [], problem: 'Its company details were never saved' };
      const { body, before } = settingBody(company, change.path, change.value);
      check(saveCompanySchema, { ...body, version: 0 });
      const area = change.path.startsWith('areas.') ? change.path.slice(6) : null;
      if (area && change.value === true && tenant.allowedAreas && !tenant.allowedAreas.includes(area)) {
        const { AREAS } = await import('../company/areaList.js');
        return { ...row, changes: [], problem: `Its plan doesn't include ${AREAS.find((a) => a.key === area)?.name ?? area}` };
      }
      const same = JSON.stringify(before ?? null) === JSON.stringify(change.value ?? null);
      return { ...row, changes: same ? [] : [{ path: change.path, from: before ?? null, to: change.value ?? null }], problem: null };
    }
    const record = await recordOf(tenant.id);
    if (!record) return { ...row, changes: [], problem: 'No such company' };
    return { ...row, changes: changesBetween(beforeControls(record, change), afterControls(record, change)), problem: null };
  } catch (err) {
    return { ...row, changes: [], problem: (err as Error).message };
  }
}

async function companies(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) throw new ValidationError('Pick at least one company', { ids: ['None picked'] });
  return Promise.all(unique.map((id) => tenantById(id)));
}

/** What the change would do to each company, before anything is changed. */
export async function previewBulk(ids: string[], change: BulkChange) {
  if (change.kind === 'setting') settingPath(change.path);
  const list = await companies(ids);
  return Promise.all(list.map((t) => previewOne(t, change)));
}

export interface BulkResult { id: string; slug: string; name: string; ok: boolean; changed: boolean; changes: Change[]; error?: string }

/** Makes the change on each company in turn. A company that fails is reported with the reason; the others still change. */
export async function applyBulk(ids: string[], change: BulkChange, actor: Actor): Promise<BulkResult[]> {
  if (change.kind === 'setting') settingPath(change.path);
  const list = await companies(ids);
  const results: BulkResult[] = [];
  for (const tenant of list) {
    const row = { id: tenant.id, slug: tenant.slug, name: tenant.name };
    try {
      if (change.kind === 'setting') {
        const company = await runAsPlatform(tenant, () => Company.findOne().lean<Plain>());
        if (!company) throw new Error('Its company details were never saved');
        const { body } = settingBody(company, change.path, change.value);
        const { changes } = await saveCompanySettings(tenant, { ...body, version: company.version });
        if (changes.length) await logPlatform(actor, 'settings', tenant, `Changed ${tenant.name}'s settings, with other companies at once: ${describeChanges(changes)}`, { changes });
        results.push({ ...row, ok: true, changed: changes.length > 0, changes });
      } else {
        const before = await recordOf(tenant.id);
        await updateTenant(tenant.id, controlsOf(change), actor);
        const after = await recordOf(tenant.id);
        const changes = before && after ? changesBetween(beforeControls(before, change), beforeControls(after, change)) : [];
        results.push({ ...row, ok: true, changed: changes.length > 0, changes });
      }
    } catch (err) {
      const e = err as Error & { details?: Record<string, string[]> };
      const detail = e.details ? Object.values(e.details).flat().find((v) => typeof v === 'string') : undefined;
      results.push({ ...row, ok: false, changed: false, changes: [], error: detail && !e.message.includes(detail) ? `${e.message}: ${detail}` : e.message });
    }
  }
  const failed = results.filter((r) => !r.ok);
  const what = change.kind === 'setting' ? `the setting ${change.path}` : { limits: 'limits', plan: 'the plan', banner: 'the notice', allowedAreas: 'the areas allowed', locks: 'what the platform sets' }[change.kind];
  await logPlatform(actor, 'bulk', null, `Changed ${what} on ${results.length} companies: ${results.filter((r) => r.ok && r.changed).length} changed, ${results.filter((r) => r.ok && !r.changed).length} already so, ${failed.length} failed${failed.length ? ` (${failed.map((f) => `${f.slug}: ${f.error}`).join('; ').slice(0, 400)})` : ''}`);
  return results;
}
