import { NotFoundError } from '../../core/errors/index.js';
import type { Plain } from '../../core/masters/types.js';
import { Company } from '../company/company.model.js';
import { Driver } from '../drivers/models/driver.model.js';
import { Vehicle } from '../fleet/models/vehicle.model.js';
import { driverLedger, sumOf } from './ledger.js';
import { Consignment, DriverDocument } from './models/cargo.model.js';
import { presentConsignment } from './consignments.service.js';
import { FundRequest, VehicleState } from './models/funding.model.js';
import { Message, Activity, ThreadRead } from './models/message.model.js';
import { DriverAccount, Expense, Nomination, Settlement } from './models/money.model.js';
import { TO_SETTLE, Trip } from './models/trip.model.js';
import { baseCurrency, present, type OpsContext } from './support.js';
import { perTenant } from '../../core/tenancy/context.js';
import { using } from '../connections/connections.service.js';
import { freightSettings } from '../freight/settings.js';
import { refreshProfit } from '../freight/profit/profit.service.js';
import { presentTrip } from './trips.service.js';
import { threadFilter, type Viewer } from './messages.service.js';

/** Drivers holding company cash (positive balance) or owed by the company (negative). */
async function balances() {
  const drivers = await Driver.find({ status: 'active' }).select('name').lean();
  const rows = await Promise.all(drivers.map(async (d) => ({ driverId: String(d._id), name: String(d.name), balanceMinor: sumOf(await driverLedger(d._id)) })));
  return rows.filter((r) => r.balanceMinor !== 0).sort((a, b) => b.balanceMinor - a.balanceMinor);
}

/** The owner's overview: what needs the owner, the fleet now, trips by state, latest activity. */
export async function ownerDashboard() {
  const [toApprove, trucks, trips, latest, cash, busy] = await Promise.all([
    FundRequest.find({ status: 'owner' }).sort({ createdAt: 1 }).lean(),
    Vehicle.countDocuments({ status: 'active' }),
    Trip.aggregate<{ _id: string; n: number }>([
      { $project: { state: { $switch: { branches: [
        { case: { $ifNull: ['$cancelledAt', false] }, then: 'cancelled' },
        { case: { $ifNull: ['$settlementId', false] }, then: 'settled' },
        { case: { $ifNull: ['$endedAt', false] }, then: 'ended' },
        { case: { $ifNull: ['$dispatchedAt', false] }, then: 'on_road' },
      ], default: 'planned' } } } },
      { $group: { _id: '$state', n: { $sum: 1 } } },
    ]),
    Activity.find().sort({ at: -1, _id: -1 }).limit(12).lean(),
    balances(),
    // Each truck once, however many trips it has: one on the road with its next trip planned is still one truck.
    Trip.distinct('vehicleId', { endedAt: { $exists: false }, cancelledAt: { $exists: false } }),
  ]);
  const byState = Object.fromEntries(trips.map((t) => [t._id, t.n]));
  const onTrip = await Trip.countDocuments({ active: true });
  return {
    currency: await baseCurrency(),
    toApprove: toApprove.map(present),
    fleet: { trucks, onTrip, free: await Vehicle.countDocuments({ status: 'active', _id: { $nin: busy } }) },
    trips: { planned: byState.planned ?? 0, onRoad: byState.on_road ?? 0, ended: byState.ended ?? 0, settled: byState.settled ?? 0, cancelled: byState.cancelled ?? 0 },
    cashWithDriversMinor: cash.filter((c) => c.balanceMinor > 0).reduce((s, c) => s + c.balanceMinor, 0),
    latest: latest.map(present),
  };
}

/** Finance's queues: to approve, to pay, receipts to check, drivers to settle, cash with drivers. */
export async function financeDashboard() {
  const [requests, toPay, expenses, shortages, receipts, accounts, unsettled, cash] = await Promise.all([
    FundRequest.find({ status: 'pending' }).sort({ createdAt: 1 }).lean(),
    FundRequest.find({ status: 'approved' }).sort({ createdAt: 1 }).lean(),
    Expense.find({ status: 'pending' }).sort({ at: 1 }).lean(),
    Consignment.find({ 'shortage.status': 'pending' }).sort({ updatedAt: 1 }).lean(),
    DriverDocument.find({ status: 'new', kind: { $in: ['expense', 'fuel'] } }).sort({ at: 1 }).lean(),
    DriverAccount.find({ settleRequestedAt: { $exists: true } }).lean(),
    Trip.aggregate<{ _id: unknown; n: number }>([{ $match: { ...TO_SETTLE, driverId: { $exists: true } } }, { $group: { _id: '$driverId', n: { $sum: 1 } } }]),
    balances(),
  ]);
  const requested = new Map(accounts.map((a) => [String(a.driverId), a.settleRequestedAt]));
  const names = new Map((await Driver.find({ _id: { $in: unsettled.map((u) => u._id) } }).select('name').lean()).map((d) => [String(d._id), String(d.name)]));
  return {
    currency: await baseCurrency(),
    toApprove: { requests: requests.map(present), expenses: expenses.map(present), shortages: shortages.map(present) },
    toPay: toPay.map(present),
    receipts: receipts.map(present),
    driversToSettle: unsettled.map((u) => ({ driverId: String(u._id), name: names.get(String(u._id)) ?? '', trips: u.n, requestedAt: requested.get(String(u._id)) ?? null })),
    cashWithDrivers: cash,
  };
}

/** A trip's profit and cost lines go only to people who may see them (#135, the trip-profit area's sensitive switch). */
export function withoutProfit(trip: Plain, can: (resource: string, action: 'sensitive') => boolean) {
  if (can('trip-profit', 'sensitive')) return trip;
  const { profit: _p, costLines: _c, ...rest } = trip;
  return rest;
}

/** Everything the printed trip sheet shows. */
export async function tripSheet(id: string, can: OpsContext['can']) {
  const trip = await Trip.findById(id).lean();
  if (!trip) throw new NotFoundError('Trip not found');
  const [requests, consignments, expenses, documents, company] = await Promise.all([
    FundRequest.find({ tripId: trip._id }).sort({ createdAt: 1 }).lean(),
    Consignment.find({ tripId: trip._id }).sort({ loadedAt: 1 }).lean(),
    Expense.find({ tripId: trip._id }).sort({ at: 1 }).lean(),
    DriverDocument.find({ tripId: trip._id }).select('-file.dataUrl').sort({ at: 1 }).lean(),
    Company.findOne().select('legalName tradingName address phone email').lean(),
  ]);
  return {
    // Prices and profit only for those who may see money (#151): the sheet is open to anyone who reads trips.
    trip: withoutProfit(presentTrip(trip as Plain), can), requests: requests.map(present), consignments: consignments.map((c) => presentConsignment(c as Plain, can)), expenses: expenses.map(present),
    documents: documents.map(present), activity: (await Activity.find({ tripId: trip._id }).sort({ at: 1 }).lean()).map(present),
    company: company ? present(company) : null, currency: await baseCurrency(),
  };
}

/**
 * The working set for the desks in one read: every trip-side record changed since `since`
 * (everything when omitted), plus the caller's read marks. Records are never deleted, so a client
 * merges by id. Only areas the caller may read are included, and only the threads they see.
 */
/** How far back the desks' first load reaches. Older records stay on the server, and can be asked for. */
export const HISTORY_DAYS = 30;

/**
 * What the desks' first load leaves out: trips settled or cancelled before the window starts, with what belongs to
 * them. It's fixed once they're that old, so what's left out can't change while the desks are open.
 */
async function historyScope(from: Date) {
  const oldSettlements = await Settlement.find({ postedAt: { $lt: from } }).select('_id').lean();
  const old: Plain = { $or: [{ settlementId: { $in: oldSettlements.map((s) => s._id) } }, { cancelledAt: { $lt: from } }] };
  return { old, kept: { $nor: [old] } as Plain };
}

/**
 * Each driver's balance from what the first load leaves out, in the same terms as `driverLedger`, so the desks can add
 * it to what they did load and arrive at the same balance. tests/history-window.test.ts holds the two together.
 */
async function carriedBalances(keptTripIds: unknown[], from: Date) {
  const totals = new Map<string, number>();
  const add = (driverId: unknown, minor: number) => { if (driverId && minor) totals.set(String(driverId), (totals.get(String(driverId)) ?? 0) + minor); };
  const [advances, shortages, writeOffs, expenses, settlements] = await Promise.all([
    FundRequest.aggregate<{ _id: unknown; sum: number }>([{ $match: { kind: 'cash', status: 'issued', tripId: { $nin: keptTripIds } } }, { $group: { _id: '$tripId', sum: { $sum: { $ifNull: ['$baseAmountMinor', 0] } } } }]),
    Consignment.aggregate<{ _id: unknown; sum: number }>([{ $match: { 'shortage.status': 'charged', tripId: { $nin: keptTripIds } } }, { $group: { _id: '$tripId', sum: { $sum: '$shortage.baseAmountMinor' } } }]),
    Consignment.aggregate<{ _id: unknown; sum: number }>([{ $match: { 'outcome.writeOff.status': 'approved', 'outcome.writeOff.carrier': 'driver', tripId: { $nin: keptTripIds } } }, { $group: { _id: '$tripId', sum: { $sum: '$outcome.writeOff.baseAmountMinor' } } }]),
    Expense.aggregate<{ _id: unknown; sum: number }>([{ $match: { status: 'approved', $nor: [{ tripId: { $in: keptTripIds } }, { tripId: null, at: { $gte: from } }] } }, { $group: { _id: '$driverId', sum: { $sum: '$baseAmountMinor' } } }]),
    Settlement.aggregate<{ _id: unknown; sum: number }>([{ $match: { postedAt: { $lt: from }, cashMinor: { $ne: 0 } } }, { $group: { _id: '$driverId', sum: { $sum: '$cashMinor' } } }]),
  ]);
  const byTrip = [...advances, ...shortages, ...writeOffs];
  const drivers = new Map((await Trip.find({ _id: { $in: byTrip.map((r) => r._id) } }).select('driverId').lean()).map((t) => [String(t._id), t.driverId]));
  for (const r of byTrip) add(drivers.get(String(r._id)), Number(r.sum));
  for (const r of expenses) add(r._id, -Number(r.sum));
  for (const r of settlements) add(r._id, -Number(r.sum));
  return Object.fromEntries(totals);
}

/** One pass at a time per company. */
const working = perTenant<boolean>(() => false);

/**
 * Brings the profit kept on trips up to date for the trips list (Company → Freight, "Revenue and profit on the trips
 * list"): a trip whose money or consignments changed after its figures were worked out gets them again. It runs after
 * the answer has gone, so the desks never wait for it; each trip it changes comes with the next sync.
 */
async function freshenProfits(trips: Plain[], records: Plain[]) {
  if (working.get()) return;
  const changed = new Map<string, number>();
  for (const r of records) if (r.tripId) changed.set(String(r.tripId), Math.max(changed.get(String(r.tripId)) ?? 0, new Date(r.updatedAt as string).getTime()));
  const loaded = new Map(trips.map((t) => [String(t._id), t]));
  const missing = [...changed.keys()].filter((k) => !loaded.has(k));
  if (missing.length) for (const t of await Trip.find({ _id: { $in: missing } }).select('profit').lean<Plain[]>()) loaded.set(String(t._id), t);
  const stale = [...loaded.values()].filter((t) => {
    const at = (t.profit as Plain | undefined)?.at as Date | undefined;
    return !t.cancelledAt && (!at || at.getTime() < (changed.get(String(t._id)) ?? 0));
  });
  if (!stale.length) return;
  working.set(true);
  try {
    for (const t of stale) await refreshProfit(String(t._id));
  } finally {
    working.set(false);
  }
}

/** How far each sync looks back past the last one, for writes that were still saving when it read. */
const SYNC_OVERLAP_MS = 10_000;

export async function sync(since: Date | undefined, viewer: Viewer, fromInput?: Date) {
  const { userId, can } = viewer;
  const serverTime = new Date();
  const from = fromInput ?? new Date(serverTime.getTime() - HISTORY_DAYS * 86400000);
  // A write stamped just before the last answer's time can land after that answer read the database: looking back a
  // few seconds catches it (#102: a filed photo and an arrival stayed stale until a reload). Rows already sent are
  // sent again and replace themselves on the desks, by id.
  const changed: Plain = since ? { updatedAt: { $gt: new Date(since.getTime() - SYNC_OVERLAP_MS) } } : {};
  const read = async (resource: string, run: () => Promise<unknown[]>) => (can(resource, 'read') ? run() : []);
  const { old, kept } = await historyScope(from);
  // On the first load, which trips are in. After that the desks hold them, so only what changed comes, within the window.
  const keptTrips = await Trip.find({ ...kept, ...changed }).lean();
  const keptIds = since ? (await Trip.find(kept).select('_id').lean()).map((t) => t._id) : keptTrips.map((t) => t._id);
  const ofKept: Plain = { ...changed, tripId: { $in: keptIds } };
  const orRecent = (field: string): Plain => ({ ...changed, $or: [{ tripId: { $in: keptIds } }, { tripId: null, [field]: { $gte: from } }] });
  const [trips, requests, documents, consignments, expenses, settlements, nominations, vehicleStates, driverAccounts, messages, activity] = await Promise.all([
    read('trips', async () => keptTrips.map((t) => withoutProfit(presentTrip(t as Plain), can))),
    read('fund-requests', async () => (await FundRequest.find(ofKept).lean()).map(present)),
    read('driver-documents', async () => (await DriverDocument.find(orRecent('createdAt')).lean()).map(present)),
    read('consignments', async () => (await Consignment.find(ofKept).lean()).map((c) => presentConsignment(c as Plain, can))),
    read('expenses', async () => (await Expense.find(orRecent('at')).lean()).map(present)),
    read('settlements', async () => (await Settlement.find({ ...changed, postedAt: { $gte: from } }).lean()).map(present)),
    read('nominations', async () => (await Nomination.find({ ...changed, $or: [{ status: { $in: ['draft', 'sent', 'accepted'] } }, { updatedAt: { $gte: from } }] }).lean()).map(present)),
    read('vehicle-states', async () => (await VehicleState.find(changed).lean()).map(present)),
    read('settlements', async () => (await DriverAccount.find(changed).lean()).map(present)),
    // The newest messages, oldest first for the threads: past the limit the old ones drop off, never the new (#287).
    read('messages', async () => (await Message.find({ ...changed, ...threadFilter(viewer) }).sort({ at: -1, _id: -1 }).limit(since ? 2000 : 1000).lean()).reverse().map(present)),
    read('activity', async () => (await Activity.find(changed).sort({ at: -1 }).limit(since ? 2000 : 500).lean()).map(present)),
  ]);
  if (can('trip-profit', 'sensitive') && (await freightSettings()).showProfitOnTripList) {
    void freshenProfits(keptTrips as Plain[], [...requests, ...consignments, ...expenses] as Plain[]).catch(() => undefined);
  }
  // Only on the first load: what's left out doesn't change once it's that old.
  const history = since ? undefined : { from: from.toISOString(), older: Boolean(await Trip.exists(old)), carried: can('settlements', 'read') ? await carriedBalances(keptIds, from) : {} };
  const reads = (await ThreadRead.find({ userId }).lean()).map((r) => ({ thread: r.thread, at: r.at }));
  // Whether a WhatsApp message really goes out, so the screens don't say someone was told when nothing was sent (#201).
  const whatsapp = since ? undefined : await using('whatsapp');
  const channels = whatsapp && { whatsapp: whatsapp.via === 'simulated' || whatsapp.provider.simulated ? 'simulated' : 'live' };
  return { serverTime, since: since ?? null, ...(history ? { history } : {}), ...(channels ? { channels } : {}), currency: await baseCurrency().catch(() => null), trips, requests, documents, consignments, expenses, settlements, nominations, vehicleStates, driverAccounts, messages, activity, reads };
}
