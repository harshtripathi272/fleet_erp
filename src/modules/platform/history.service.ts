import { AuditLog } from '../../core/masters/audit.model.js';
import type { Plain } from '../../core/masters/types.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { User } from '../users/user.model.js';
import { changesBetween, type Change } from './companySettings.service.js';
import { PlatformLog, type PlatformLogRecord } from './platform.models.js';

/**
 * The history of a company's settings (multi-tenant), from both sides: what its own people changed (its audit log of
 * the company record) and what developers changed from the platform (the platform log: settings, plan and access,
 * standing, trials, copies, changes to several companies at once). Each entry says when, who, and each setting
 * from what to what.
 */

const PLATFORM_ACTIONS = ['settings', 'update', 'copy', 'model', 'bulk', 'trial', 'live', 'read-only', 'suspend', 'resume', 'create'];
/** A platform save also writes the company's own log, with no person on it: within this, they are the same change. */
const SAME_CHANGE_MS = 60_000;

export interface HistoryEntry { at: Date; who: string; side: 'company' | 'platform'; summary: string; changes: Change[] }

/** The company log's changes, one per setting: "operations" from {…} to {…} becomes "operations.averageSpeedKmh 62 → 55". */
function leaves(changes: { path: string; from: unknown; to: unknown }[]): Change[] {
  return changes.flatMap((c) => {
    const nested = changesBetween(c.from ?? {}, c.to ?? {}, c.path);
    const plain = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
    return plain(c.from) || plain(c.to) ? nested : [{ path: c.path, from: c.from ?? null, to: c.to ?? null }];
  });
}

export async function settingsHistory(tenant: Tenant, limit = 200): Promise<HistoryEntry[]> {
  const [platform, own] = await Promise.all([
    PlatformLog().find({ tenantId: tenant.id, action: { $in: PLATFORM_ACTIONS } }).sort({ at: -1 }).limit(limit).lean<(PlatformLogRecord & { _id: unknown })[]>(),
    runAsPlatform(tenant, async () => {
      const rows = await AuditLog.find({ entity: 'company' }).sort({ at: -1 }).limit(limit).lean<Plain[]>();
      const people = new Map((await User.find({ _id: { $in: rows.map((r) => r.actorId).filter(Boolean) as never[] } }).select('name email').lean<Plain[]>()).map((u) => [String(u._id), u]));
      return rows.map((r): Plain => ({ ...r, person: r.actorId ? people.get(String(r.actorId)) ?? null : null }));
    }),
  ]);
  const platformTimes = platform.filter((p) => ['settings', 'copy', 'bulk', 'create', 'model'].includes(p.action)).map((p) => new Date(p.at).getTime());
  const entries: HistoryEntry[] = platform.map((p) => ({
    at: p.at, who: p.developerEmail ?? 'the server', side: 'platform', summary: p.summary, changes: (p.changes ?? []).map((c) => ({ path: c.path, from: c.from ?? null, to: c.to ?? null })),
  }));
  for (const r of own) {
    const at = new Date(r.at as Date);
    // A change with nobody on it, next to a platform change, is that platform change: shown once, with the developer.
    if (!r.actorId && platformTimes.some((t) => Math.abs(t - at.getTime()) < SAME_CHANGE_MS)) continue;
    const person = r.person as Plain | null;
    entries.push({
      at, side: 'company', who: person ? `${String(person.name)} (${String(person.email)})` : r.actorId ? 'A person no longer in the company' : 'The server',
      summary: String(r.summary ?? (r.action === 'create' ? 'Company details first saved' : 'Changed the company\'s settings')),
      changes: leaves((r.changes as { path: string; from: unknown; to: unknown }[] | undefined) ?? []),
    });
  }
  return entries.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, limit);
}
