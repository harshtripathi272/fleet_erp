import mongoose, { type Connection } from 'mongoose';
import { getMaster } from '../../core/masters/registry.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { companyModels, connectionFor } from '../../core/tenancy/model.js';
import { readiness } from '../meta/readiness.service.js';
import { platformSettings, type PlatformSettingsView } from './settings.service.js';

/**
 * What the platform sees of every company at once (multi-tenant): its people, trucks, trips, files and messages,
 * its last activity, and why it may need help. The figures come from one grouped query per kind of record over the
 * whole shared database (and one per company with a database of its own), so the list stays quick with hundreds
 * of companies. These reads go around the company scope on purpose: they only count, grouped by company.
 */

export interface Figures {
  users: number; usersSignedIn: number; activePeopleThisMonth: number; trucks: number; drivers: number; branches: number;
  customers: number; places: number; products: number; trips: number; tripsOpen: number; tripsThisMonth: number;
  files: number; fileBytes: number; filesThisMonth: number; messagesThisMonth: number; messagesFailed: number;
  lastAuditAt: Date | null; lastSessionAt: Date | null; lastSignInAt: Date | null; firstTripAt: Date | null; lastTripAt: Date | null;
  company: { legalName?: string; tradingName?: string; modules?: string[]; baseCurrencyId?: unknown; timezone?: string; countryId?: unknown } | null;
}

const EMPTY: Figures = {
  users: 0, usersSignedIn: 0, activePeopleThisMonth: 0, trucks: 0, drivers: 0, branches: 0, customers: 0, places: 0, products: 0,
  trips: 0, tripsOpen: 0, tripsThisMonth: 0, files: 0, fileBytes: 0, filesThisMonth: 0, messagesThisMonth: 0, messagesFailed: 0,
  lastAuditAt: null, lastSessionAt: null, lastSignInAt: null, firstTripAt: null, lastTripAt: null, company: null,
};

export const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const DAY = 86_400_000;

/** The collection of a company model or master, by its model name or master key. */
function collectionName(name: string, connection: Connection) {
  const models = companyModels(connection);
  return (models[name] ?? getMaster(name)?.model)?.collection.collectionName;
}

type Group = Record<string, unknown> & { _id: string };

/** Every figure for the companies in one database, keyed by company id. */
async function figuresIn(connection: Connection, tenantIds: string[] | null): Promise<Map<string, Figures>> {
  const month = monthStart();
  const week = new Date(Date.now() - 7 * DAY);
  const scope = tenantIds ? { tenantId: { $in: tenantIds } } : {};
  const run = async (name: string, match: Record<string, unknown>, group: Record<string, unknown>): Promise<Group[]> => {
    const collection = collectionName(name, connection);
    if (!collection) return [];
    return connection.collection(collection).aggregate<Group>([{ $match: { ...scope, ...match } }, { $group: { _id: '$tenantId', ...group } }]).toArray().catch(() => []);
  };
  const n = { $sum: 1 };
  const [users, trucks, drivers, branches, customers, places, products, trips, audit, sessions, files, messages, companies] = await Promise.all([
    run('User', {}, {
      users: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
      usersSignedIn: { $sum: { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] } },
      activePeopleThisMonth: { $sum: { $cond: [{ $gte: ['$lastLoginAt', month] }, 1, 0] } },
      lastSignInAt: { $max: '$lastLoginAt' },
    }),
    run('vehicles', {}, { trucks: n }),
    run('drivers', {}, { drivers: n }),
    run('branches', {}, { branches: n }),
    run('parties', { roles: 'customer', status: 'active' }, { customers: n }),
    run('places', { status: 'active' }, { places: n }),
    run('products', { status: 'active' }, { products: n }),
    run('Trip', {}, {
      trips: n,
      tripsOpen: { $sum: { $cond: [{ $and: [{ $eq: [{ $ifNull: ['$endedAt', null] }, null] }, { $eq: [{ $ifNull: ['$cancelledAt', null] }, null] }] }, 1, 0] } },
      tripsThisMonth: { $sum: { $cond: [{ $gte: ['$createdAt', month] }, 1, 0] } },
      firstTripAt: { $min: '$createdAt' }, lastTripAt: { $max: '$createdAt' },
    }),
    run('AuditLog', {}, { lastAuditAt: { $max: '$at' } }),
    run('Session', {}, { lastSessionAt: { $max: '$lastUsedAt' } }),
    run('StoredFile', {}, { files: n, fileBytes: { $sum: '$size' }, filesThisMonth: { $sum: { $cond: [{ $gte: ['$at', month] }, 1, 0] } } }),
    run('OutboundMessage', { at: { $gte: new Date(Math.min(month.getTime(), week.getTime())) } }, {
      messagesThisMonth: { $sum: { $cond: [{ $gte: ['$at', month] }, 1, 0] } },
      messagesFailed: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'failed'] }, { $gte: ['$at', week] }] }, 1, 0] } },
    }),
    (async () => {
      const collection = collectionName('Company', connection);
      if (!collection) return [];
      return connection.collection(collection).find(scope, { projection: { tenantId: 1, legalName: 1, tradingName: 1, modules: 1, baseCurrencyId: 1, timezone: 1, countryId: 1 } }).toArray().catch(() => []);
    })(),
  ]);
  const out = new Map<string, Figures>();
  const at = (id: string) => { if (!out.has(id)) out.set(id, { ...EMPTY }); return out.get(id)!; };
  for (const list of [users, trucks, drivers, branches, customers, places, products, trips, audit, sessions, files, messages]) {
    for (const { _id, ...values } of list) if (_id) Object.assign(at(String(_id)), values);
  }
  for (const c of companies) {
    const { tenantId, _id: _ignored, ...rest } = c as Record<string, unknown>;
    if (tenantId) at(String(tenantId)).company = rest as Figures['company'];
  }
  return out;
}

/** The figures of every company on the list, in one pass per database. */
export async function figuresFor(tenants: Tenant[]): Promise<Map<string, Figures>> {
  const shared = tenants.filter((t) => !t.database);
  const own = tenants.filter((t) => t.database);
  const maps = await Promise.all([
    // One company's page reads only its own records; the whole list is one pass over everything.
    shared.length ? figuresIn(mongoose.connection, shared.length <= 5 ? shared.map((t) => t.id) : null) : Promise.resolve(new Map<string, Figures>()),
    ...own.map((t) => figuresIn(connectionFor(t.database!), [t.id])),
  ]);
  const all = new Map<string, Figures>();
  for (const t of tenants) all.set(t.id, maps.map((m) => m.get(t.id)).find(Boolean) ?? { ...EMPTY });
  return all;
}

export type AttentionKey = 'trial-ending' | 'trial-ended' | 'did-not-start' | 'nobody-signed-in' | 'no-trips' | 'quiet' | 'over-limit' | 'failed-messages';
export interface Attention { key: AttentionKey; text: string }

const daysBetween = (from: Date, to: Date) => Math.floor((to.getTime() - from.getTime()) / DAY);

/**
 * Why a company may need someone to look at it. The thresholds are the platform's settings (Platform settings →
 * Needs attention); a suspended company is left alone, since someone already decided about it.
 */
export function attentionFor(
  t: Pick<Tenant, 'settings' | 'limits' | 'status'> & { createdAt?: Date | null; lastStartError?: string | null },
  f: Figures, rules: PlatformSettingsView['attention'], now = new Date(),
): Attention[] {
  const out: Attention[] = [];
  if (t.lastStartError) out.push({ key: 'did-not-start', text: 'Did not start after the last upgrade' });
  if (t.status === 'suspended') return out;
  const today = now.toISOString().slice(0, 10);
  const ends = t.settings.copyPurpose === 'trial' ? t.settings.trialEnds : undefined;
  if (ends && ends < today) out.push({ key: 'trial-ended', text: `Trial ended on ${ends}` });
  else if (ends && daysBetween(new Date(`${today}T00:00:00Z`), new Date(`${ends}T00:00:00Z`)) <= rules.trialEndingDays) {
    const left = daysBetween(new Date(`${today}T00:00:00Z`), new Date(`${ends}T00:00:00Z`));
    out.push({ key: 'trial-ending', text: left === 0 ? 'Trial ends today' : `Trial ends in ${left} day${left === 1 ? '' : 's'}` });
  }
  const age = t.createdAt ? daysBetween(new Date(t.createdAt), now) : Infinity;
  if (!f.usersSignedIn && age >= rules.signInWithinDays) out.push({ key: 'nobody-signed-in', text: 'Nobody has signed in' });
  else if (!f.trips && age >= rules.firstTripWithinDays && t.settings.copyPurpose !== 'demo') out.push({ key: 'no-trips', text: 'No trips yet' });
  const last = [f.lastAuditAt, f.lastSessionAt].filter(Boolean).map((d) => new Date(d!).getTime());
  if (f.usersSignedIn && last.length && daysBetween(new Date(Math.max(...last)), now) >= rules.quietDays) out.push({ key: 'quiet', text: `Nothing done for ${daysBetween(new Date(Math.max(...last)), now)} days` });
  const used: Record<string, number> = { users: f.users, vehicles: f.trucks, drivers: f.drivers, branches: f.branches };
  const words: Record<string, string> = { users: 'active users', vehicles: 'trucks', drivers: 'drivers', branches: 'branches' };
  const over = Object.entries(t.limits ?? {}).filter(([k, limit]) => typeof limit === 'number' && used[k]! > limit);
  if (over.length) out.push({ key: 'over-limit', text: `Over its limit: ${over.map(([k, limit]) => `${used[k]} of ${limit} ${words[k]}`).join(', ')}` });
  if (f.messagesFailed) out.push({ key: 'failed-messages', text: `${f.messagesFailed} message${f.messagesFailed === 1 ? '' : 's'} failed this week` });
  return out;
}

export async function attentionRules() {
  return (await platformSettings()).attention;
}

/**
 * Where a company is in getting started, worked out from its records: the set-up checklist its own "Set up the
 * company" page shows, plus its people, its first trip and its last activity; and what it used this month.
 */
export async function onboarding(t: Tenant) {
  const [figures, ready] = await Promise.all([
    figuresFor([t]).then((m) => m.get(t.id)!),
    runAsPlatform(t, () => readiness()).catch(() => null),
  ]);
  const f = figures;
  const lastActivityAt = [f.lastAuditAt, f.lastSessionAt].filter(Boolean).map((d) => new Date(d!).getTime());
  const steps = [
    ...(ready?.checks ?? []).map((c) => ({ key: c.key, label: c.label, why: c.why, required: c.required, count: c.count, min: c.min, done: c.done })),
    { key: 'signed-in', label: 'Someone signed in', why: 'The Owner or a colleague has opened the app.', required: true, count: f.usersSignedIn, min: 1, done: f.usersSignedIn > 0 },
    { key: 'first-trip', label: 'First trip', why: 'The company has run its first trip.', required: true, count: f.trips, min: 1, done: f.trips > 0 },
  ];
  return {
    steps,
    done: steps.filter((s) => s.done).length,
    total: steps.length,
    firstTripAt: f.firstTripAt,
    lastActivityAt: lastActivityAt.length ? new Date(Math.max(...lastActivityAt)) : null,
    month: {
      from: monthStart(),
      trips: f.tripsThisMonth, activePeople: f.activePeopleThisMonth, files: f.filesThisMonth, filesTotal: f.files, fileMb: +(f.fileBytes / 1048576).toFixed(1),
      messages: f.messagesThisMonth, messagesFailed: f.messagesFailed,
    },
  };
}
