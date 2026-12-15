// The three findings of the demo walk (December 2026): a refused load stayed in the trip's history as "added", the
// overview counted a truck twice once its next trip was planned, and cash handed back read as money the company owed.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Migration } from '../src/modules/connections/connection.model.js';
import { Activity } from '../src/modules/operations/models/message.model.js';
import { rewordRefusedLoads } from '../src/modules/operations/tidy.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

let owner: Session, ops: Session, fin: Session;
const ids: Record<string, string> = {};
type Stop = { id: string; kind: string; placeId: string; arrivedAt?: string; leftAt?: string };
type Leg = { id: string; kind: 'pickup' | 'drop'; placeId?: string; stopId?: string; status: string; actual?: any[]; times?: Record<string, string>; loading?: Record<string, string> };
type Cn = { id: string; number: string; version: number; status: string; customerId: string; lines: Array<{ id: string }>; legs: Leg[]; [k: string]: any };
type Trip = { id: string; number: string; version: number; status?: string; stops: Stop[]; dispatchedAt?: string; endedAt?: string; [k: string]: any };

const as = (s: { token: string }) => ({
  get: (path: string, query: Record<string, unknown> = {}) => api().get(`/api/v1${path}`).query(query).set(bearer(s)),
  post: (path: string, body: unknown = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body as object),
  put: (path: string, body: unknown) => api().put(`/api/v1${path}`).set(bearer(s)).send(body as object),
  patch: (path: string, body: unknown) => api().patch(`/api/v1${path}`).set(bearer(s)).send(body as object),
});
const ok = <T = any>(res: { status: number; body: any }, status = 200): T => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data as T;
};
const refused = (res: { status: number; body: any }, words: RegExp) => {
  assert.ok(res.status >= 400 && res.status < 500, `expected a refusal, got ${res.status}: ${JSON.stringify(res.body)}`);
  assert.match(res.body.error?.message ?? '', words);
};
const fuel = (qty: number, extra: Record<string, unknown> = {}) => ({ qty, ambientL: qty, tempC: 20, density: 835, ...extra });
const zmw = (major: number) => ({ amountMinor: Math.round(major * 100), currencyId: ids.ZMW });
const tripNow = async (id: string) => ok<Trip>(await as(ops).get(`/trips/${id}`));
const onTrip = async (id: string) => ok<Cn[]>(await as(ops).get('/consignments', { tripId: id, limit: 100 }));
const account = async (driver: string) => ok<{ balanceMinor: number }>(await as(fin).get(`/driver-accounts/${ids[driver]}`));

/** A Dar run for truck 1 (or 2) with the given consignments, made by the owner and dispatched when asked. */
async function trip(body: Record<string, unknown> = {}, dispatch = true, truck: 1 | 2 = 1): Promise<Trip> {
  const made = ok<Trip>(await as(owner).post('/trips', {
    customerId: ids.zambezi, vehicleId: ids[`v${truck}`], driverId: ids[`d${truck}`], trailerId: ids[`t${truck}`], routeId: ids.routeDar, plannedStart: '2026-11-12T06:00:00.000Z', ...body,
  }), 201);
  return dispatch ? ok<Trip>(await as(ops).post(`/trips/${made.id}/dispatch`)) : made;
}
const pickupOf = (c: Cn) => c.legs.find((l) => l.kind === 'pickup')!;
const dropOf = (c: Cn) => c.legs.find((l) => l.kind === 'drop')!;
const record = async (c: Cn, leg: Leg, body: Record<string, unknown>) => ok(await as(ops).post(`/consignments/${c.id}/legs/${leg.id}/record`, body));
const load = (c: Cn, qty = 38000, extra: Record<string, unknown> = {}) => record(c, pickupOf(c), { measures: [{ lineId: c.lines[0]!.id, ...fuel(qty) }], documents: [{ number: `INV-${c.number}` }], ...extra });
const deliver = (c: Cn, qty = 38000, extra: Record<string, unknown> = {}, measure: Record<string, unknown> = {}) => record(c, dropOf(c), { measures: [{ lineId: c.lines[0]!.id, ...fuel(qty), ...measure }], pod: { number: `POD-${c.number}` }, ...extra });
/** A whole Dar run: dispatched, loaded, through the border, delivered and ended. */
async function runToEnd(truck: 1 | 2 = 1, qty = 38000): Promise<Trip> {
  const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: qty }] }] }, true, truck);
  const [c] = await onTrip(t.id);
  await load(c!, qty);
  await deliver((await onTrip(t.id))[0]!, qty);
  return ok<Trip>(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 120 }));
}

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  await loadSample(owner);
  ops = await userWithRole(owner, 'operations', 'Olivia Ops');
  fin = await userWithRole(owner, 'finance', 'Felix Finance');
  const lookups: Array<[string, string, string]> = [
    ['zambezi', 'parties', 'Zambezi'], ['copper', 'parties', 'Copperbelt'], ['v1', 'vehicles', 'ALC 4821'], ['v2', 'vehicles', 'BCA 9034'], ['t1', 'trailers', 'TAC 7821'], ['t2', 'trailers', 'TBL 6206'],
    ['d1', 'drivers', 'Joseph'], ['d2', 'drivers', 'Martha'], ['routeDar', 'routes', 'DAR-LSK'], ['depot', 'places', 'LSK-DEPOT'], ['dar', 'places', 'DAR-PORT'], ['ndola', 'places', 'NDL-YARD'],
    ['diesel', 'products', 'DIESEL-50'], ['ZMW', 'currencies', 'ZMW'], ['USD', 'currencies', 'USD'], ['pmCash', 'payment-methods', 'CASH'], ['ecRoad', 'expense-categories', 'ROAD'],
  ];
  for (const [key, master, search] of lookups) ids[key] = (await find(owner, master, search)).id;
  ok(await as(ops).put(`/vehicle-states/${ids.v1}`, { placeId: ids.depot, fuelL: 600 }));
  ok(await as(ops).put(`/vehicle-states/${ids.v2}`, { placeId: ids.depot, fuelL: 600 }));
});

const calc = '../web/src/domain/calc.js';
const feed = async (tripId: string) => ok<Array<{ text: string }>>(await as(owner).get('/activity', { tripId, limit: 100 })).map((a) => a.text);

describe('a load refused at the pickup', () => {
  test('leaves no consignment, no "added" line and no stop behind; the one accepted is the only one', async () => {
    const t = await trip();
    const before = await tripNow(t.id);
    const loading = (qty: number) => as(ops).post('/consignments', { tripId: t.id, productId: ids.diesel, invoiceNo: 'INV-1', ...fuel(qty) });
    for (let i = 0; i < 3; i++) refused(await loading(39000), /holds 38,000 L; this would put 39,000 L on board/);
    assert.deepEqual(await onTrip(t.id), []);
    assert.deepEqual((await feed(t.id)).filter((x) => / added: /.test(x)), [], 'nothing was added');
    assert.deepEqual((await tripNow(t.id)).stops.map((s) => s.placeId), before.stops.map((s) => s.placeId));

    ok(await loading(38000), 201);
    const kept = await onTrip(t.id);
    assert.equal(kept.length, 1);
    const added = (await feed(t.id)).filter((x) => / added: /.test(x));
    assert.equal(added.length, 1);
    assert.ok(added[0]!.startsWith(`${kept[0]!.number} added: `));
  });

  test('lines left by older versions are reworded once, and real ones are kept', async () => {
    const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 38000 }] }] });
    const [c] = await onTrip(t.id);
    await Activity.create({ at: new Date(), tripId: t.id, desk: 'operations', text: 'CN/26/9999 added: 38,000 L Diesel for Zambezi' });
    await Migration.deleteMany({});
    assert.equal((await rewordRefusedLoads()).changed, 1);
    assert.equal((await rewordRefusedLoads()).changed, 0);
    const texts = await feed(t.id);
    assert.ok(texts.includes('CN/26/9999 not loaded, the load was refused: 38,000 L Diesel for Zambezi'));
    assert.ok(texts.some((x) => x.startsWith(`${c!.number} added: `)));
  });
});

describe('free trucks', () => {
  test('a truck on the road with its next trip planned is one busy truck', async () => {
    const trucks = ok<any[]>(await as(owner).get('/vehicles', { status: 'active', limit: 100 })).length;
    assert.equal(ok(await as(owner).get('/dashboards/owner')).fleet.free, trucks);
    await trip();
    ok(await as(ops).post('/trips', { customerId: ids.copper, vehicleId: ids.v1, driverId: ids.d1, trailerId: ids.t1, routeId: ids.routeDar, plannedStart: '2026-11-20T06:00:00.000Z' }), 201);
    await trip({}, false, 2);
    assert.equal(ok(await as(owner).get('/dashboards/owner')).fleet.free, trucks - 2);
  });

  test('the overview puts each truck in one list, so the counts add up to the fleet', async () => {
    const { fleetNow } = await import(calc) as { fleetNow: (data: any, held?: Map<string, string>) => Record<'moving' | 'waiting' | 'workshop' | 'free', Array<{ id: string }>> };
    const at = '2026-12-01T06:00:00.000Z';
    const data = {
      trucks: ['a', 'b', 'c', 'd'].map((id) => ({ id })),
      trips: [
        { id: '1', truckId: 'a', dispatchedAt: at }, { id: '2', truckId: 'a', startsAfterTripId: '1' }, { id: '3', truckId: 'b', dispatchedAt: at }, { id: '4', truckId: 'b' },
        { id: '5', truckId: 'c', dispatchedAt: at, endedAt: at }, { id: '6', truckId: 'd', cancelledAt: at }, { id: '7', truckId: 'sold', dispatchedAt: at },
      ],
    };
    const names = (f: Record<string, Array<{ id: string }>>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.map((t) => t.id).join('')]));
    assert.deepEqual(names(fleetNow(data)), { moving: 'ab', waiting: '', workshop: '', free: 'cd' });
    assert.deepEqual(names(fleetNow(data, new Map([['d', 'WO-1'], ['a', 'WO-2']]))), { moving: 'ab', waiting: '', workshop: 'd', free: 'c' });
  });
});

describe('cash after a settlement', () => {
  const advance = async (t: Trip, major: number) => {
    const r = ok(await as(ops).post('/fund-requests', { tripId: t.id, kind: 'cash', amount: zmw(major), reason: 'Road cash' }), 201);
    let now = r;
    if (now.status === 'pending') now = ok(await as(fin).post(`/fund-requests/${r.id}/decide`, { approve: true }));
    if (now.status === 'owner') now = ok(await as(owner).post(`/fund-requests/${r.id}/decide`, { approve: true }));
    ok(await as(fin).post(`/fund-requests/${r.id}/issue`, { paymentMethodId: ids.pmCash, reference: 'CASH-1' }));
  };

  test('handed back in full: the trip carried nothing in, and the company owes nothing', async () => {
    const base = (await account('d1')).balanceMinor;
    const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 38000 }] }] }, false);
    await advance(t, 900);
    ok(await as(ops).post(`/trips/${t.id}/dispatch`));
    const [c] = await onTrip(t.id);
    await load(c!);
    await deliver((await onTrip(t.id))[0]!);
    ok(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 120 }));
    const s = ok(await as(fin).post('/settlements', { driverId: ids.d1, tripIds: [t.id], cashMinor: base + 900_00, paidVia: { paymentMethodId: ids.pmCash, reference: 'RET-1' } }), 201);
    assert.equal(s.closingMinor, 0);
    const { cash } = ok(await as(ops).get(`/trips/${t.id}/funding`));
    assert.equal(cash.holdsMinor, base, 'what the statement brought forward, not minus what was handed back');
    assert.equal(cash.issuedMinor, 900_00);
    assert.equal((await account('d1')).balanceMinor, 0);
  });

  test('the trip screens read the statement: paid, returned and carried forward, with other trips and typed lines', async () => {
    const { funding, settledCash } = await import(calc) as { funding: (d: any, t: any) => any; settledCash: (d: any, t: any) => any };
    const at = '2026-12-01T06:00:00.000Z', later = '2026-12-03T06:00:00.000Z';
    const money = (tripId: string, amount: number, issuedAt = at) => ({ id: `r-${tripId}`, no: 'ADV', tripId, kind: 'cash', status: 'issued', amount, currency: 'ZMW', issuedAt });
    const trips = [
      { id: '1', truckId: 'a', driverId: 'd', dispatchedAt: at, endedAt: at, settlementId: 's1', stops: [], cashBudgetBase: 900, fuelBudgetL: 0, openingFuelL: 0 },
      { id: '2', truckId: 'a', driverId: 'd', dispatchedAt: at, endedAt: at, settlementId: 's2', stops: [], cashBudgetBase: 500, fuelBudgetL: 0, openingFuelL: 0 },
      { id: '3', truckId: 'a', driverId: 'd', dispatchedAt: at, endedAt: at, settlementId: 's2', stops: [], cashBudgetBase: 300, fuelBudgetL: 0, openingFuelL: 0 },
      { id: '4', truckId: 'a', driverId: 'd', dispatchedAt: later, stops: [], cashBudgetBase: 400, fuelBudgetL: 0, openingFuelL: 0 },
    ];
    const data = {
      baseCurrency: { code: 'ZMW', minorUnits: 2 }, rates: [], settings: {}, trucks: [{ id: 'a', plate: 'A' }], drivers: [{ id: 'd', name: 'Bwalya Chileshe' }], trips,
      requests: [money('1', 900), money('2', 500), money('3', 300), money('4', 100, later)], expenses: [], consignments: [], cns: [], categories: [],
      settlements: [
        { id: 's1', no: 'SET/1', driverId: 'd', tripIds: ['1'], openingBase: 0, cashBase: 900, closingBase: 0, postedAt: at },
        { id: 's2', no: 'SET/2', driverId: 'd', tripIds: ['2', '3'], openingBase: 0, cashBase: 600, closingBase: 150, postedAt: '2026-12-02T06:00:00.000Z', lines: [{ kind: 'allowance', label: 'Food', amountBase: 50, toDriver: true }] },
      ],
    };
    assert.equal(funding(data, trips[0]).cash.holds, 0);
    const first = settledCash(data, trips[0]);
    assert.deepEqual([first.paid, first.returned, first.closing, first.otherTrips, first.typed], [900, 900, 0, 0, 0]);
    const second = settledCash(data, trips[1]);
    assert.deepEqual([second.paid, second.otherTrips, second.typed, second.returned, second.closing], [500, 300, -50, 600, 150]);
    assert.equal(funding(data, trips[3]).cash.holds, 150, 'what was left after both statements goes into the next trip');
    assert.equal(settledCash(data, trips[3]), undefined);
  });
});
