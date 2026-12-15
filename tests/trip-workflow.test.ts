// The December sweep of the trip workflow: what was wrong or lost between the order and the closed trip, as a transporter
// would meet it. Issue numbers are in the test names.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Vehicle } from '../src/modules/fleet/models/vehicle.model.js';
import { Party } from '../src/modules/parties/models/party.model.js';
import { Trip as TripModel } from '../src/modules/operations/models/trip.model.js';
import { Consignment } from '../src/modules/operations/models/cargo.model.js';
import { nextNumber } from '../src/modules/operations/support.js';
import { tripSheetPdf } from '../src/modules/operations/printouts.js';
import * as Fmt from '../src/core/format/regional.js';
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
    ['diesel', 'products', 'DIESEL-50'], ['ZMW', 'currencies', 'ZMW'], ['USD', 'currencies', 'USD'], ['pmCash', 'payment-methods', 'CASH'], ['ecRoad', 'expense-categories', 'ROAD'], ['cathode', 'products', 'CU-CATH'],
  ];
  for (const [key, master, search] of lookups) ids[key] = (await find(owner, master, search)).id;
  ok(await as(ops).put(`/vehicle-states/${ids.v1}`, { placeId: ids.depot, fuelL: 600 }));
  ok(await as(ops).put(`/vehicle-states/${ids.v2}`, { placeId: ids.depot, fuelL: 600 }));
});


const feed = async (tripId: string) => ok<Array<{ text: string; at: string }>>(await as(owner).get('/activity', { tripId, limit: 100 })).sort((a, b) => a.at.localeCompare(b.at)).map((a) => a.text);
const tank = async (truck: 1 | 2) => ok<any[]>(await as(ops).get('/vehicle-states')).find((s) => s.vehicleId === ids[`v${truck}`]);
/** Copper for the flatbed work: weighed, so accepted and refused figures are in tonnes. */
const tonnes = (qty: number, extra: Record<string, unknown> = {}) => ({ qty, ...extra });
async function approved(t: Trip, body: Record<string, unknown>) {
  const r = ok(await as(ops).post('/fund-requests', { tripId: t.id, reason: 'For the trip', ...body }), 201);
  let now = r;
  while (now.status === 'pending' || now.status === 'owner') now = ok(await as(owner).post(`/fund-requests/${r.id}/decide`, { approve: true }));
  return now as { id: string; number: string; status: string };
}
const fuelMethod = async () => (await find(owner, 'payment-methods', 'fuel')).id;
const issue = async (id: string, kind: 'fuel' | 'cash') => as(fin).post(`/fund-requests/${id}/issue`, { paymentMethodId: kind === 'cash' ? ids.pmCash : await fuelMethod(), reference: 'REF-1' });
const next = async (driver: 1 | 2 = 1) => ok<Trip>(await as(ops).post('/trips', { customerId: ids.copper, vehicleId: ids.v1, driverId: ids[`d${driver}`], trailerId: ids.t1, routeId: ids.routeDar, plannedStart: '2026-11-20T06:00:00.000Z' }), 201);
const withLoad = () => ({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 38000 }] }] });

describe('a trip planned behind the truck\'s trip on the road', () => {
  test('its fuel is approved now and issued once the truck is back, so neither trip counts it twice (#273)', async () => {
    const first = await trip(withLoad());
    const second = await next();
    const request = await approved(second, { kind: 'fuel', litres: 200 });
    assert.equal(request.status, 'approved');
    refused(await issue(request.id, 'fuel'), /still on the trip before this one\. Issue this fuel once that trip ends/);
    assert.equal((await tank(1)).fuelL, 600, 'the truck on the road still holds what it left with');

    await load((await onTrip(first.id))[0]!);
    await deliver((await onTrip(first.id))[0]!);
    ok(await as(ops).post(`/trips/${first.id}/end`, { closingFuelL: 120 }));
    assert.equal((await tripNow(second.id)).openingFuelL, 120, 'it opens with what the first trip left');
    ok(await issue(request.id, 'fuel'));
    assert.equal((await tank(1)).fuelL, 320);
    const left = ok<Trip>(await as(ops).post(`/trips/${second.id}/dispatch`));
    assert.equal(left.openingFuelL, 120, 'what was in the tank before the fuel issued to it');
  });

  test('is booked with its consignments, which can still be changed while it waits', async () => {
    const first = await trip();
    const second = ok<Trip>(await as(ops).post('/trips', {
      customerId: ids.copper, vehicleId: ids.v1, driverId: ids.d1, trailerId: ids.t1, routeId: ids.routeDar, plannedStart: '2026-11-20T06:00:00.000Z',
      consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 20000 }] }, { customerId: ids.zambezi, lines: [{ productId: ids.diesel, plannedQty: 9000 }] }],
    }), 201);
    const [a] = await onTrip(second.id);
    assert.equal((await onTrip(second.id)).length, 2);
    ok(await as(ops).put(`/consignments/${a!.id}/legs`, { version: a!.version, legs: [{ id: pickupOf(a!).id, kind: 'pickup', placeId: ids.dar }, { kind: 'drop', placeId: ids.ndola }] }));
    const planned = await tripNow(second.id);
    assert.ok(planned.stops.some((s) => s.placeId === ids.ndola));
    ok(await as(ops).patch(`/trips/${second.id}`, { version: planned.version, stops: planned.stops.map(({ placeId, kind }) => ({ placeId, kind })) }), 200);
    ok(await as(ops).post(`/trips/${second.id}/cancel`, { reason: 'Customer postponed' }));
    assert.equal((await tripNow(first.id)).active, true);
    assert.ok((await onTrip(second.id)).every((c) => c.status === 'cancelled'));
  });

  test('leaves from where the truck really is, and says so when its driver went on another trip', async () => {
    const first = await trip();
    const second = await next();
    ok(await as(ops).post(`/trips/${first.id}/driver`, { driverId: ids.d2, reason: 'Taken ill at Nakonde' }));
    const other = ok<Trip>(await as(owner).post('/trips', { customerId: ids.zambezi, vehicleId: ids.v2, driverId: ids.d1, trailerId: ids.t2, routeId: ids.routeDar, plannedStart: '2026-11-12T06:00:00.000Z' }), 201);
    ok(await as(ops).post(`/trips/${first.id}/stop`, { reason: 'Customer cancelled', closingFuelL: 300, placeId: ids.ndola }));
    const now = await tripNow(second.id);
    assert.equal(now.active, true, 'it is the truck\'s trip now, not waiting for ever');
    assert.equal(now.stops[0]!.placeId, ids.ndola);
    assert.ok((now.stops[1] as any).legKm > 0);
    assert.equal(now.driverId, undefined);
    assert.ok((await feed(second.id)).some((x) => x.includes(`is on ${other.number}: choose another before this trip leaves`)));
    ok(await as(ops).patch(`/trips/${second.id}`, { version: now.version, driverId: ids.d2 }));
    ok(await as(ops).post(`/trips/${second.id}/dispatch`));
  });
});

describe('moving a load to another truck', () => {
  const reason = async () => ok<any[]>(await as(ops).get('/cancellation-reasons', { appliesTo: 'trip', limit: 20 }))[0].id;

  test('a transfer that fails half way changes nothing: one trip on the truck, its fuel, place, requests and next trip as they were (#277)', async () => {
    const t = await trip(withLoad());
    await load((await onTrip(t.id))[0]!);
    const second = await next();
    const request = await approved(t, { kind: 'cash', amount: zmw(100) });
    await Party.updateOne({ _id: ids.zambezi }, { $set: { status: 'archived' } });
    const before = await tank(1);
    refused(await as(ops).post(`/trips/${t.id}/undelivered`, { outcome: 'transfer', reasonId: await reason(), vehicleId: ids.v2, driverId: ids.d2, closingFuelL: 50 }), /customer was not found or is archived/);
    const after = await tripNow(t.id);
    assert.equal(after.active, true);
    assert.equal(after.endedAt, undefined);
    assert.equal((await tripNow(second.id)).active, false, 'the next trip still waits');
    assert.equal(await TripModel.countDocuments({ vehicleId: ids.v1, active: true }), 1);
    assert.deepEqual([(await tank(1)).fuelL, (await tank(1)).placeId], [before.fuelL, before.placeId]);
    assert.equal(ok(await as(ops).get(`/fund-requests/${request.id}`)).status, 'approved');
    assert.equal((await onTrip(t.id)).length, 1);
  });

  test('the same driver goes on with the load, and three consignments keep what they have done', async () => {
    const t = await trip({ consignments: [10000, 8000, 5000].map((plannedQty, i) => ({ customerId: i ? ids.copper : ids.zambezi, lines: [{ productId: ids.diesel, plannedQty }] })) });
    for (const [i, c] of (await onTrip(t.id)).entries()) await load(c, [10000, 8000, 5000][i]);
    const second = await next();
    const moved = ok<Trip>(await as(ops).post(`/trips/${t.id}/undelivered`, { outcome: 'transfer', reasonId: await reason(), vehicleId: ids.v2, driverId: ids.d1, trailerId: ids.t1, closingFuelL: 50 }));
    const carried = await onTrip(moved.id);
    assert.equal(carried.length, 3);
    assert.ok(carried.every((c) => pickupOf(c).status === 'done' && dropOf(c).status === 'planned' && moved.stops.some((s) => s.id === dropOf(c).stopId)));
    const behind = await tripNow(second.id);
    assert.equal(behind.active, true);
    assert.equal(behind.driverId, undefined, 'the driver went on with the load');
    ok(await as(ops).post(`/trips/${moved.id}/dispatch`));
    for (const c of carried) await deliver((await onTrip(moved.id)).find((x) => x.id === c.id)!, Number((c.lines[0] as any).plannedQty));
    ok(await as(ops).post(`/trips/${moved.id}/end`, { closingFuelL: 90 }));
  });
});

describe('what came off the truck', () => {
  const copper = (extra: Record<string, unknown> = {}) => trip({ customerId: ids.copper, consignments: [{ lines: [{ productId: ids.cathode, plannedQty: 13 }] }], ...extra }, true, 2);
  const off = (c: Cn, body: Record<string, unknown>) => as(ops).post(`/consignments/${c.id}/legs/${dropOf(c).id}/record`, { measures: [{ lineId: c.lines[0]!.id, ...body }], pod: { number: 'POD-1' } });
  const on = async (c: Cn, qty: number) => record(c, pickupOf(c), { measures: [{ lineId: c.lines[0]!.id, ...tonnes(qty) }], documents: [{ number: 'INV-1' }] });

  test('accepted can\'t be more than was offloaded, nor offloaded more than was loaded (#208, #301, #217)', async () => {
    const t = await copper();
    await on((await onTrip(t.id))[0]!, 13);
    const c = (await onTrip(t.id))[0]!;
    refused(await off(c, tonnes(13, { accepted: 14 })), /Accepted \(14 t\) can't be more than what came off the truck \(13 t\)/);
    refused(await off(c, tonnes(13, { damaged: 20 })), /Damaged \(20 t\)/);
    refused(await off(c, tonnes(14)), /Delivered 14 t is more than loaded \(13 t\) by over 2%/);
    assert.equal(dropOf((await onTrip(t.id))[0]!).status, 'planned', 'nothing was recorded');
  });

  test('goods the customer refused are one thing to decide, not a shortage as well; every screen says the same figure (#251)', async () => {
    const t = await copper();
    await on((await onTrip(t.id))[0]!, 13);
    ok(await off((await onTrip(t.id))[0]!, tonnes(13, { accepted: 12 })));
    const c = (await onTrip(t.id))[0]!;
    assert.equal(c.delivered.qty, 12);
    assert.equal(c.load.qty, 13);
    assert.equal(c.refusals.length, 1);
    assert.equal(c.refusals[0].qty, 1);
    assert.equal(c.shortage.lossL, 0, 'the refused tonne arrived, so nothing was lost on the road');
    assert.equal(c.shortage.status, 'none');
    const report = ok(await as(owner).get('/consignments/report', { tripId: t.id }));
    assert.deepEqual([report.rows[0].loadedQty, report.rows[0].deliveredQty], [13, 12]);
    assert.deepEqual(report.totals.quantities, [{ unit: 't', qty: 12, loaded: 13, delivered: 12 }]);
  });
});

describe('the whole trip with three consignments', () => {
  test('two customers, a split drop, a refusal and a shortage, from order to settled', async () => {
    const t = await trip({ consignments: [
      { lines: [{ productId: ids.diesel, plannedQty: 16000 }] },
      { customerId: ids.copper, lines: [{ productId: ids.diesel, plannedQty: 12000 }] },
      { customerId: ids.copper, lines: [{ productId: ids.diesel, plannedQty: 10000 }], legs: [{ kind: 'pickup', placeId: ids.dar }, { kind: 'drop', placeId: ids.ndola, planned: [{ line: 0, qty: 4000 }] }, { kind: 'drop', placeId: ids.depot, planned: [{ line: 0, qty: 6000 }] }] },
    ] }, false);
    await approved(t, { kind: 'cash', amount: zmw(900) }).then(async (r) => ok(await issue(r.id, 'cash')));
    ok(await as(ops).post(`/trips/${t.id}/dispatch`));
    for (const c of await onTrip(t.id)) await load(c, Number((c.lines[0] as any).plannedQty));
    const order = (await feed(t.id)).map((x) => x.split(' ')[0]);
    assert.ok(order.indexOf('Reached') < order.indexOf('Loaded'), 'reached, then loaded (#210)');
    const asked = ok<any[]>(await as(owner).get('/messages', { thread: `driver:${ids.d1}`, limit: 200 })).filter((m) => /Send a photo of the loading invoice/.test(m.text));
    assert.equal(asked.length, 0, 'nobody asks for the invoice that was just recorded (#210)');

    const at = async (n: number) => (await onTrip(t.id))[n]!;
    const drop = async (n: number, legIndex: number, qty: number, measure: Record<string, unknown> = {}) => {
      const c = await at(n);
      await record(c, c.legs.filter((l) => l.kind === 'drop')[legIndex]!, { measures: [{ lineId: c.lines[0]!.id, ...fuel(qty), ...measure }], pod: { number: `POD-${n}-${legIndex}` } });
    };
    await drop(2, 0, 4000);
    // A delivery note sent without saying for which consignment is offered for one still to drop, never one that is done.
    ok(await as(ops).post('/driver-documents', { driverId: ids.d1, tripId: t.id, kind: 'delivery', channel: 'operations', note: 'Signed', reading: { docNo: 'POD-9', qty: 6000, ambientL: 6000, tempC: 20, density: 835 } }), 201);
    const offered = ok<any[]>(await as(ops).get('/messages', { thread: 'queue:consignments', limit: 200 })).flatMap((m) => m.buttons ?? []).find((x) => x.label === 'Confirm delivery');
    assert.ok([await at(0), await at(1), await at(2)].some((c) => c.id === offered.action.consignmentId && c.legs.some((l) => l.kind === 'drop' && l.status === 'planned')));
    refused(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 100 }), /Record the delivery of/);
    await drop(0, 0, 15700);
    await drop(1, 0, 12000, { accepted: 11500 });
    await drop(2, 1, 6000);
    const [a, b, c] = [await at(0), await at(1), await at(2)];
    assert.equal(a.shortage.lossL, 300);
    assert.equal(b.shortage.lossL, 0);
    assert.equal(b.refusals[0].qty, 500);
    assert.equal(c.status, 'delivered');
    refused(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 100 }), /Say what happens to what was refused on/);
    ok(await as(ops).post(`/consignments/${b.id}/refusals/${b.refusals[0].id}/decide`, { outcome: 'return' }));
    ok(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 100 }));
    if (a.shortage.status === 'pending') ok(await as(fin).post(`/consignments/${a.id}/shortage-decision`, { charge: true }));
    assert.ok((await tripSheetPdf(t.id, () => true)).body.length > 1000, 'the printed sheet is made with all three on it');

    // An advance handed back is never a cost of the trip (#218).
    const balance = (await account('d1')).balanceMinor;
    const costs = ok(await as(owner).get(`/trips/${t.id}/profit`)).costMinor;
    ok(await as(fin).post('/settlements', { driverId: ids.d1, tripIds: [t.id], cashMinor: balance, paidVia: { paymentMethodId: ids.pmCash, reference: 'RET-1' } }), 201);
    const settled = ok(await as(owner).get(`/trips/${t.id}/profit`));
    assert.equal(settled.costMinor, costs);
    assert.ok(!settled.costs.flatMap((x: any) => x.items).some((i: any) => /advance/i.test(i.label)));
  });
});

describe('a load that is refused', () => {
  test('takes no consignment number, however often it is tried (#204, #222)', async () => {
    const t = await trip();
    for (let i = 0; i < 3; i++) refused(await as(ops).post('/consignments', { tripId: t.id, productId: ids.diesel, invoiceNo: 'INV-1', ...fuel(39000) }), /holds 38,000 L/);
    const c = ok(await as(ops).post('/consignments', { tripId: t.id, productId: ids.diesel, invoiceNo: 'INV-1', ...fuel(38000) }), 201);
    assert.match(c.number, /0001$/);
    assert.equal(await Consignment.countDocuments({}), 1);
  });

  test('a trip refused for its consignment takes no trip number', async () => {
    const made = await trip({}, false);
    refused(await as(owner).post('/trips', { customerId: ids.zambezi, vehicleId: ids.v2, driverId: ids.d2, trailerId: ids.t2, routeId: ids.routeDar, plannedStart: '2026-11-12T06:00:00.000Z', consignments: [{ lines: [{ productId: ids.v1, plannedQty: 1 }] }] }), /product/);
    const after = await trip({}, false, 2);
    const seq = (n: string) => Number(n.split('/').at(-1));
    assert.equal(seq(after.number), seq(made.number) + 1);
  });
});

describe('numbers, readings and the report', () => {
  test('a document made on New Year\'s night belongs to the company\'s own year (#221)', async () => {
    const was = Fmt.regional();
    Fmt.setRegional({ ...was, timeZone: 'Africa/Lusaka' });
    try {
      assert.match(await nextNumber('test-docs', 'TST', new Date('2026-12-31T22:30:00.000Z')), /^TST\/27\/0001$/);
      assert.match(await nextNumber('test-docs', 'TST', new Date('2026-12-31T21:30:00.000Z')), /^TST\/26\/0001$/);
      Fmt.setRegional({ ...was, timeZone: 'America/New_York' });
      assert.match(await nextNumber('test-docs', 'TST', new Date('2027-01-01T00:00:00.000Z')), /^TST\/27\/0002$/, 'an invoice dated 1 January is a day, not a moment');
    } finally { Fmt.setRegional(was); }
  });

  test('a reading taken on the road isn\'t added to again when the trip ends (#236)', async () => {
    await Vehicle.updateOne({ _id: ids.v1 }, { $set: { odometerKm: 1000 } });
    const t = await trip(withLoad());
    await load((await onTrip(t.id))[0]!);
    await Vehicle.updateOne({ _id: ids.v1 }, { $set: { odometerKm: 1500 } });
    await deliver((await onTrip(t.id))[0]!);
    const ended = ok<Trip>(await as(ops).post(`/trips/${t.id}/end`, { closingFuelL: 100 }));
    assert.equal((await Vehicle.findById(ids.v1).lean() as any).odometerKm, 1000 + Math.round(ended.totalKm));
  });

  test('every consignment counts in the totals and is in the download, and "until" includes that day (#278)', async () => {
    const t = await trip(withLoad());
    const [c] = await onTrip(t.id);
    const { _id, ...copy } = (await Consignment.findById(c!.id).lean()) as any;
    void _id;
    const bookedAt = new Date('2026-12-05T15:00:00.000Z');
    await Consignment.insertMany(Array.from({ length: 520 }, (_, i) => ({ ...copy, number: `OLD/${i}`, bookedAt, leadKm: 2 })));
    const day = { dateField: 'booked', from: '2026-12-05', to: '2026-12-05' };
    const report = ok(await as(owner).get('/consignments/report', day));
    assert.equal(report.rows.length, 500);
    assert.equal(report.totals.count, 520);
    assert.equal(report.totals.km, 1040);
    assert.equal(report.totals.quantities[0].qty, 520 * 38000);
    const file = await api().get('/api/v1/consignments/report.csv').query(day).set(bearer(owner)).buffer(true).parse((res, done) => { const parts: Buffer[] = []; res.on('data', (b: Buffer) => parts.push(b)); res.on('end', () => done(null, Buffer.concat(parts))); });
    assert.equal((file.body as Buffer).toString('utf8').trim().split('\n').length, 521);
    assert.equal(ok<any[]>(await as(owner).get('/consignments', { ...day, limit: 5 })).length, 5);
  });

  test('a nomination is cancelled with the reason, and the customer told when asked (#371)', async () => {
    const n = ok(await as(ops).post('/nominations', { customerId: ids.copper, loadingPlaceId: ids.dar, requiredDate: '2026-12-20', trucks: [{ vehicleId: ids.v1 }] }), 201);
    ok(await as(ops).post(`/nominations/${n.id}/send`));
    ok(await as(ops).post(`/nominations/${n.id}/cancel`, { reason: 'No trucks free that day', tellCustomer: true }));
    const thread = ok<any[]>(await as(ops).get('/messages', { thread: `customer:${ids.copper}`, limit: 20 }));
    assert.ok(thread.some((m) => /cancelled/.test(m.title ?? '') && m.text === 'No trucks free that day.'));
  });
});

describe('what the desks work out for themselves', () => {
  const at = '2026-12-01T06:00:00.000Z';
  const stop = (id: string, kind: string, placeId: string, arrivedAt?: string) => ({ id, kind, placeId, legKm: 100, legHours: 2, arrivedAt });
  const leg = (id: string, kind: string, stopId: string | null, status: string, qty?: number) => ({ id, kind, stopId, placeId: 'p', status, sequence: 1, recordedAt: status === 'done' ? at : undefined, actual: qty === undefined ? undefined : [{ lineId: 'l', qty, unit: 't' }] });
  const base = () => ({
    baseCurrency: { code: 'ZMW', minorUnits: 2 }, currencies: [{ id: 'zmw', code: 'ZMW', minorUnits: 2 }], rates: [], routes: [], trucks: [{ id: 'a', plate: 'A' }], drivers: [{ id: 'd', name: 'Bwalya Chileshe' }],
    places: ['dar', 'ndola', 'lsk'].map((id) => ({ id, name: id, kind: 'depot', lat: 1, lng: 1 })), settings: { shortageAllowancePct: 1, fx: {}, stages: [], words: {} },
    products: [{ id: 'cu', name: 'Copper', kind: 'general', unit: 't', decimals: 2, shortagePricePerL: 10 }, { id: 'cem', name: 'Cement', kind: 'general', unit: 't', decimals: 2, shortagePct: 0.5, groupId: 'g' }],
    requests: [], docs: [], expenses: [], settlements: [], nominations: [], consignments: [], messages: [], categories: [],
    trips: [{ id: 't', no: 'TRIP/1', truckId: 'a', driverId: 'd', createdAt: at, dispatchedAt: at, stops: [stop('s0', 'start', 'lsk', at), stop('s1', 'load', 'dar', at), stop('s2', 'offload', 'ndola', at), stop('s3', 'offload', 'lsk'), stop('s4', 'end', 'lsk')] }],
    cns: [{ id: 'c', number: 'CN/1', tripId: 't', status: 'delivering', lines: [{ id: 'l', productId: 'cu', unit: 't' }], documents: [], legs: [leg('u', 'pickup', 's1', 'done', 10), leg('x', 'drop', 's2', 'done', 4), leg('y', 'drop', 's3', 'planned')] }],
  });

  test('after the first drop of a split delivery the truck can be marked on to the next (#282), and the stages don\'t finish early', async () => {
    const turn = await import('../web/src/domain/turn.js' as string) as { holdingStop: (d: any, t: any) => number; nextStep: (d: any, t: any) => any; stageTimes: (d: any, t: any) => any };
    const data = base();
    const t = data.trips[0];
    assert.equal(turn.holdingStop(data, t), 3, 'the next drop holds it, not the first offloading point');
    assert.equal(turn.nextStep(data, t).stage, 'transit');
    assert.deepEqual([turn.stageTimes(data, t).loading, turn.stageTimes(data, t).transit, turn.stageTimes(data, t).offloading], [at, undefined, undefined]);
    data.cns[0]!.legs[2] = leg('y', 'drop', 's3', 'done', 6);
    assert.equal(turn.holdingStop(data, t), -1);
    assert.equal(turn.nextStep(data, t).move, 'end');
  });

  test('the shortage shown while typing is the one recorded: policy, then goods, then the company\'s default (#280)', async () => {
    const { shortageOf, validateStops } = await import('../web/src/domain/calc.js' as string) as { shortageOf: (...a: any[]) => any; validateStops: (s: any, o?: any) => string | null };
    const data = base();
    assert.deepEqual([shortageOf(data, 'cu', 100, 98).allowancePct, shortageOf(data, 'cu', 100, 98).netShortL, shortageOf(data, 'cu', 100, 98).amountBase], [1, 1, 10]);
    assert.equal(shortageOf(data, 'cem', 100, 98).allowancePct, 0.5);
    const policy = { productGroupId: 'g', allowanceKind: 'absolute', allowanceValue: 1.5, bearer: 'shared', driverSharePercent: 50, pricePerUnit: { amountMinor: 2000, currencyId: 'zmw' } };
    const shared = shortageOf(data, 'cem', 100, 98, [policy]);
    assert.deepEqual([shared.netShortL, shared.amountBase], [0.5, 5]);
    // A drop still to be confirmed leaves the trip without an offloading point, as the server allows.
    assert.equal(validateStops([{ kind: 'start', placeId: 'a' }, { kind: 'load', placeId: 'b' }, { kind: 'end', placeId: 'b' }]), null);
  });

  test('a date is typed and read in the company\'s own format (#253)', async () => {
    const { setRegional } = await import('../web/src/ui/format.js' as string) as { setRegional: (r: any) => void };
    const { readDate } = await import('../web/src/ui/DateInput.js' as string) as { readDate: (t: string) => string | undefined };
    setRegional({ dateFormat: 'DD/MM/YYYY' });
    assert.equal(readDate('02/12/2026'), '2026-12-02');
    assert.equal(readDate('31/02/2026'), undefined);
    setRegional({ dateFormat: 'MM/DD/YYYY' });
    assert.equal(readDate('02/12/26'), '2026-02-12');
    setRegional(undefined);
  });
});

describe('what the desks are sent', () => {
  test('whether WhatsApp is real (#201), and each trip\'s profit kept up to date for the list when the company shows it (#296)', async () => {
    const sync = async (since?: string) => ok(await as(owner).get('/operations/sync', since ? { since } : {}));
    const company = ok(await as(owner).get('/company'));
    ok(await as(owner).put('/company', { version: company.version, freight: { showProfitOnTripList: true } }));
    const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 38000 }], rate: { basis: 'per_consignment', price: zmw(5000) } }] });
    const first = await sync();
    assert.equal(first.channels.whatsapp, 'simulated');
    let shown: any;
    for (let i = 0; i < 40 && shown?.revenueMinor !== 5000_00; i++) {
      await new Promise((r) => setTimeout(r, 100));
      shown = (await sync(first.serverTime)).trips.find((x: any) => x.id === t.id)?.profit ?? shown;
    }
    assert.equal(shown.revenueMinor, 5000_00);
    assert.equal(ok(await as(ops).get('/operations/sync')).trips.find((x: any) => x.id === t.id).profit, undefined, 'never to someone who may not see profit');
  });
});
