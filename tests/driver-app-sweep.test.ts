// The driver's app on a truck carrying several loads, and a driver with a next trip already planned:
// which trip the phone shows (#232), which paper an unnamed photo is (#269), and which load a question is about (#270).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Consignment } from '../src/modules/operations/models/cargo.model.js';
import { openConsignmentOf } from '../src/modules/operations/placements.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

let owner: Session, ops: Session;
const ids: Record<string, string> = {};
type Stop = { id: string; kind: string };
type Trip = { id: string; version: number; stops: Stop[] };

const as = (s: { token: string }) => ({
  get: (path: string, query: Record<string, unknown> = {}) => api().get(`/api/v1${path}`).query(query).set(bearer(s)),
  post: (path: string, body: unknown = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body as object),
  put: (path: string, body: unknown) => api().put(`/api/v1${path}`).set(bearer(s)).send(body as object),
});
const ok = <T = any>(res: { status: number; body: any }, status = 200): T => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data as T;
};
const onTrip = async (id: string) => ok<Array<{ id: string; number: string; legs: Array<{ id: string; kind: string }> }>>(await as(ops).get('/consignments', { tripId: id, limit: 100 }));

async function trip(body: Record<string, unknown> = {}, dispatch = true, vehicle = 'v1', trailer = 't1') {
  if (dispatch) ok(await as(ops).put(`/vehicle-states/${ids[vehicle]}`, { placeId: ids.depot, fuelL: 600 }));
  const made = ok<Trip>(await as(owner).post('/trips', {
    customerId: ids.zambezi, vehicleId: ids[vehicle], driverId: ids.d1, trailerId: ids[trailer], routeId: ids.routeDar, plannedStart: '2026-11-03T06:00:00.000Z', ...body,
  }), 201);
  return dispatch ? ok<Trip>(await as(ops).post(`/trips/${made.id}/dispatch`)) : made;
}

async function driverSignsIn() {
  ok(await as(owner).put(`/users/driver-access/${ids.d1}`, { phone: '+260971234567', password: 'Truck2026' }));
  return { token: ok<{ accessToken: string }>(await api().post('/api/v1/auth/login').send({ phone: '+260971234567', password: 'Truck2026' })).accessToken };
}

/** Makes a paper one the driver is asked for, as a company would in Masters. */
async function askFor(code: string) {
  const type = await find(owner, 'consignment-document-types', code);
  const full = ok(await as(owner).get(`/consignment-document-types/${type.id}`));
  ok(await api().patch(`/api/v1/consignment-document-types/${type.id}`).set(bearer(owner)).send({ version: full.version, requiredBy: 'to_invoice' }));
  return type.id as string;
}

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  await loadSample(owner);
  ops = await userWithRole(owner, 'operations', 'Olivia Ops');
  const lookups: Array<[string, string, string]> = [
    ['zambezi', 'parties', 'Zambezi'], ['v1', 'vehicles', 'ALC 4821'], ['v2', 'vehicles', 'BCA 9034'], ['t1', 'trailers', 'TAC 7821'], ['t2', 'trailers', 'TBL 6206'],
    ['d1', 'drivers', 'Joseph'], ['routeDar', 'routes', 'DAR-LSK'], ['depot', 'places', 'LSK-DEPOT'], ['diesel', 'products', 'DIESEL-50'],
    ['invoice', 'consignment-document-types', 'LOADING_INVOICE'],
  ];
  for (const [key, master, search] of lookups) ids[key] = (await find(owner, master, search)).id;
});

describe('the trip the phone shows (#232)', () => {
  test('the trip on the road, not a later one the office has already planned for the same driver', async () => {
    const driving = await trip();
    // The next trip for the same truck and driver waits behind this one, not active until it ends; a second truck's
    // trip for a driver on the road is refused, so a driver never has two active trips.
    const planned = await trip({ plannedStart: '2026-11-10T06:00:00.000Z' }, false);
    assert.equal((await as(owner).post('/trips', { customerId: ids.zambezi, vehicleId: ids.v2, driverId: ids.d1, trailerId: ids.t2, routeId: ids.routeDar, plannedStart: '2026-11-12T06:00:00.000Z' })).status, 409);
    const driver = await driverSignsIn();
    const home = ok(await as(driver).get('/driver-app/home'));
    assert.equal(home.trip.id, driving.id, 'the one being driven');
    assert.notEqual(home.trip.id, planned.id);
    // A note sent from the phone goes on the same trip the phone shows.
    const sent = ok(await as(driver).post('/driver-app/send', { kind: 'other', note: 'Tyre pressure low' }), 201);
    assert.equal(sent.tripId, driving.id);
    // "I've arrived" is for a stop on that trip too.
    const load = driving.stops.find((s) => s.kind === 'load')!;
    ok(await as(driver).post(`/driver-app/stops/${load.id}/arrive`));
  });
});

describe('an unnamed photo is filed as the paper it is (#269)', () => {
  test('a weighbridge ticket is the weighbridge paper, not the first paper due; two papers of a kind are left to the office', async () => {
    const weighbridge = await askFor('WEIGHBRIDGE');
    const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 4000 }] }] });
    const load = t.stops.find((s) => s.kind === 'load')!;
    ok(await as(ops).post(`/trips/${t.id}/stops/${load.id}/arrive`));
    const driver = await driverSignsIn();
    const [c] = await onTrip(t.id);

    // The loading invoice is due first; the ticket is still filed as the ticket.
    const ticket = ok(await as(driver).post('/driver-app/send', { kind: 'weighbridge', note: 'Ticket' }), 201);
    assert.equal(ticket.consignmentId, c!.id);
    assert.equal(ticket.documentTypeId, weighbridge);
    const invoice = ok(await as(driver).post('/driver-app/send', { kind: 'loading', note: 'Invoice' }), 201);
    assert.equal(invoice.documentTypeId, ids.invoice);
  });

  test('with two loading papers due, a loading photo goes on the consignment and the office says which paper', async () => {
    await askFor('LOADING_CERT');
    const t = await trip({ consignments: [{ lines: [{ productId: ids.diesel, plannedQty: 4000 }] }] });
    const load = t.stops.find((s) => s.kind === 'load')!;
    ok(await as(ops).post(`/trips/${t.id}/stops/${load.id}/arrive`));
    const driver = await driverSignsIn();
    const [c] = await onTrip(t.id);
    const photo = ok(await as(driver).post('/driver-app/send', { kind: 'loading', note: 'A paper' }), 201);
    assert.equal(photo.consignmentId, c!.id);
    assert.equal(photo.documentTypeId, undefined, 'not guessed');
    // The phone still asks for both, since neither is known to be with the office.
    const due = ok(await as(driver).get('/driver-app/home')).trip.next as Array<{ label: string }>;
    assert.equal(due.length, 2);
  });
});

describe('a question about the load is answered on that load (#270)', () => {
  test('the question names its consignment, and the answer lands on it, on a truck carrying two', async () => {
    ok(await as(owner).post('/field-definitions', { entity: 'consignments', placement: 'delivery', key: 'sealNo', label: 'Seal number', type: 'text', askedOf: 'driver' }), 201);
    const cn = (n: number) => ({ lines: [{ productId: ids.diesel, plannedQty: 4000 }], consignee: { name: `Depot ${n}` } });
    const t = await trip({ consignments: [cn(1), cn(2)] });
    const [first, second] = await onTrip(t.id);
    // The second was booked earlier (a booking moved onto this truck): it is the one asked about, in storage order or not.
    await Consignment.collection.updateOne({ _id: new (await import('mongoose')).Types.ObjectId(first!.id) }, { $set: { status: 'loaded', bookedAt: new Date('2026-11-02T10:00:00Z') } });
    await Consignment.collection.updateOne({ _id: new (await import('mongoose')).Types.ObjectId(second!.id) }, { $set: { status: 'loaded', bookedAt: new Date('2026-11-01T10:00:00Z') } });
    const driver = await driverSignsIn();
    const asked = (ok(await as(driver).get('/driver-app/home')).questions as Array<{ key: string; consignmentId?: string; consignmentNumber?: string }>).find((q) => q.key === 'sealNo')!;
    assert.equal(asked.consignmentId, second!.id);
    assert.equal(asked.consignmentNumber, second!.number);
    ok(await as(driver).post('/driver-app/fields', { values: { sealNo: 'S-22' } }));
    assert.equal(ok(await as(ops).get(`/consignments/${second!.id}`)).custom?.sealNo, 'S-22');
    assert.equal(ok(await as(ops).get(`/consignments/${first!.id}`)).custom?.sealNo, undefined);
    // Now the first is asked about; the phone says which, and the answer it sends names it.
    const next = (ok(await as(driver).get('/driver-app/home')).questions as Array<{ key: string; consignmentId?: string }>).find((q) => q.key === 'sealNo')!;
    assert.equal(next.consignmentId, first!.id);
    ok(await as(driver).post('/driver-app/fields', { values: { sealNo: 'S-11' }, consignmentId: first!.id }));
    assert.equal(ok(await as(ops).get(`/consignments/${first!.id}`)).custom?.sealNo, 'S-11');
    assert.equal(ok(await as(ops).get(`/consignments/${second!.id}`)).custom?.sealNo, 'S-22', 'unchanged');
  });

  test('one rule picks the consignment: the earliest booked still on the truck', () => {
    const list = [
      { _id: 'a', status: 'loaded', bookedAt: new Date('2026-11-02') },
      { _id: 'b', status: 'delivered', bookedAt: new Date('2026-10-01') },
      { _id: 'c', status: 'in_transit', bookedAt: new Date('2026-11-01') },
      { _id: 'd', status: 'planned', bookedAt: new Date('2026-09-01') },
    ];
    assert.equal(openConsignmentOf(list)?._id, 'c');
    assert.equal(openConsignmentOf([]), undefined);
    // Once the first has its answers, the next load on the truck is asked.
    const answered = list.map((c) => (c._id === 'c' ? { ...c, custom: { sealNo: 'S-1' } } : c));
    assert.equal(openConsignmentOf(answered, ['sealNo'])?._id, 'a');
    assert.equal(openConsignmentOf(answered.map((c) => ({ ...c, custom: { sealNo: 'x' } })), ['sealNo'])?._id, 'c', 'all answered: the first on the truck');
  });
});
