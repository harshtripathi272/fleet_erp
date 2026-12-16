// The December sweep's shared pieces: times typed on the company's clock, records no longer in use still found, one
// account per phone number, a hidden field never required, own records in pages, and dates in the audit log.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { RecordLayout } from '../src/core/masters/layout.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

const FORMAT = '../web/src/ui/format.js', CALC = '../web/src/domain/calc.js';
const put = (s: Session, path: string, body: object) => api().put(`/api/v1${path}`).set(bearer(s)).send(body);
const post = (s: Session, path: string, body: object = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body);
const get = (s: Session, path: string, query: object = {}) => api().get(`/api/v1${path}`).query(query).set(bearer(s));

describe('times on the company\'s clock', () => {
  test('a time typed is the time shown, in any zone, around a clock change too', async () => {
    const f = await import(FORMAT) as { setRegional: (r: object) => void; localInput: (v: string) => string; fromLocalInput: (v: string) => string; localDate: (v: string) => string; calendarDate: (v: string) => string; fullDate: (v: string) => string };
    for (const [zone, typed, stored] of [
      ['Africa/Lusaka', '2026-12-16T08:00', '2026-12-16T06:00:00.000Z'],
      ['Asia/Kolkata', '2026-12-16T01:15', '2026-12-15T19:45:00.000Z'],
      ['America/New_York', '2026-03-08T01:30', '2026-03-08T06:30:00.000Z'],
      ['America/New_York', '2026-03-08T03:30', '2026-03-08T07:30:00.000Z'],
      ['UTC', '2026-01-01T00:00', '2026-01-01T00:00:00.000Z'],
    ] as const) {
      f.setRegional({ timeZone: zone });
      assert.equal(f.fromLocalInput(typed), stored, `${typed} in ${zone}`);
      assert.equal(f.localInput(stored), typed, `${stored} in ${zone}`);
    }
    f.setRegional({ timeZone: 'Africa/Lusaka' });
    assert.equal(f.localDate('2026-12-15T22:30:00.000Z'), '2026-12-16', 'the day has already turned there');
    f.setRegional({ timeZone: 'America/New_York' });
    assert.equal(f.calendarDate('2026-12-16T00:00:00.000Z'), '16/12/2026', 'a calendar day is that day everywhere');
    f.setRegional({ timeZone: 'Not/AZone' });
    assert.equal(f.fullDate('2026-12-16T00:00:00.000Z'), '16/12/2026');
    f.setRegional({});
  });
});

describe('records no longer in use', () => {
  test('are found by id, and are never in the list to pick from', async () => {
    const { byId, withRetired } = await import(CALC) as { byId: (l: object[], id?: string) => { id: string } | undefined; withRetired: (l: object[], r: object[]) => object[] };
    for (const size of [2, 200]) {
      const list = withRetired(Array.from({ length: size }, (_, i) => ({ id: `t${String(i)}` })), [{ id: 'sold' }]);
      assert.equal(byId(list, 'sold')?.id, 'sold');
      assert.equal(byId(list, 't1')?.id, 't1');
      assert.equal(byId(list, 'never'), undefined);
      assert.equal(list.length, size);
    }
  });
});

describe('masters', () => {
  let owner: Session;
  before(startDatabase);
  after(stopDatabase);
  beforeEach(async () => { await resetDatabase(); owner = await signUp('Owner'); });

  test('a phone number signs in one account: a second is refused with a name', async () => {
    const roles = (await get(owner, '/roles', { limit: 50 })).body.data as Array<{ id: string; key: string }>;
    const roleIds = [roles.find((r) => r.key === 'operations')!.id];
    assert.equal((await post(owner, '/users', { name: 'Grace', email: 'grace@example.test', password: 'Passw0rd!', phone: '+260971000001', roleIds })).status, 201);
    const second = await post(owner, '/users', { name: 'Peter', email: 'peter@example.test', password: 'Passw0rd!', phone: '+260971000001', roleIds });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.match(second.body.error.message, /Grace already signs in with this phone number/);
    const peter = await post(owner, '/users', { name: 'Peter', email: 'peter@example.test', password: 'Passw0rd!', phone: '+260971000002', roleIds });
    assert.equal(peter.status, 201);
    const user = peter.body.data.user;
    const change = await api().patch(`/api/v1/users/${user.id}`).set(bearer(owner)).send({ phone: '+260971000001', version: user.version });
    assert.equal(change.status, 409);
    // Saving their own number again is fine.
    assert.equal((await api().patch(`/api/v1/users/${user.id}`).set(bearer(owner)).send({ name: 'Peter Banda', phone: '+260971000002', version: user.version })).status, 200);
    const ops = await userWithRole(owner, 'operations');
    assert.equal((await api().patch('/api/v1/auth/me').set(bearer(ops)).send({ phone: '+260971000001' })).status, 409);
  });

  test('a hidden field can\'t be required, and one saved so before doesn\'t block records', async () => {
    const layout = { master: {}, sections: [], choices: [], fields: [{ path: 'description', hidden: true, required: true }] };
    const refused = await put(owner, '/meta/layouts/vehicle-types', layout);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /hidden field can't be required/);
    assert.equal((await put(owner, '/meta/layouts/vehicle-types', { ...layout, fields: [{ path: 'description', hidden: true }] })).status, 200);
    await RecordLayout.updateOne({ entity: 'vehicle-types' }, { $set: { 'fields.0.required': true } });
    const made = await post(owner, '/vehicle-types', { code: 'TIP', name: 'Tipper', category: 'tipper' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
  });

  test('a company\'s own records come in pages and can be searched', async () => {
    const master = await post(owner, '/custom-masters', { code: 'CARDS', name: 'Health cards', titleField: 'holder', fields: [{ key: 'holder', label: 'Holder', type: 'text', required: true }] });
    assert.equal(master.status, 201, JSON.stringify(master.body));
    const path = `/custom-masters/${String(master.body.data.id)}/records`;
    for (let i = 0; i < 30; i++) assert.equal((await post(owner, path, { data: { holder: `Person ${String(i).padStart(2, '0')}` } })).status, 201);
    const second = await get(owner, path, { page: 2, limit: 25, sort: 'title' });
    assert.equal(second.body.data.length, 5);
    assert.equal(second.body.meta.total, 30);
    assert.equal((await get(owner, path, { search: 'Person 29' })).body.data.length, 1);
  });

  test('the audit log names a pairing by its day, not by a computer\'s date', async () => {
    await loadSample(owner);
    await find(owner, 'vehicles', 'ALC 4821');
    const rows = (await get(owner, '/audit-logs', { entity: 'pairings', limit: 10 })).body.data as Array<{ title?: string }>;
    assert.ok(rows.length, 'the sample pairs trucks and trailers');
    for (const r of rows) assert.doesNotMatch(String(r.title), /GMT|Coordinated/);
  });
});

describe('a place with no point on the map (#322)', () => {
  test('gives no distance and no line, and a truck on that leg stays at the last place that has one', async () => {
    const { leg, legShape, positionAt } = await import(CALC) as { leg: (d: object, a: string, b: string) => { km: number }; legShape: (d: object, a: string, b: string) => unknown[]; positionAt: (d: object, t: object, km: number) => { lat: number; lng: number } };
    const data = { places: [{ id: 'lsk', lat: -15.4, lng: 28.3 }, { id: 'ndl', lat: -12.97, lng: 28.63 }, { id: 'new', lat: 0, lng: 0 }], routes: [], settings: {} };
    assert.ok(leg(data, 'lsk', 'ndl').km > 300);
    assert.equal(leg(data, 'lsk', 'new').km, 0, 'not the thousands of km to the sea');
    assert.deepEqual(legShape(data, 'lsk', 'new'), []);
    const trip = { stops: [{ placeId: 'lsk', legKm: 0 }, { placeId: 'new', legKm: 200 }, { placeId: 'ndl', legKm: 100 }] };
    assert.deepEqual([positionAt(data, trip, 50).lat, positionAt(data, trip, 50).lng], [-15.4, 28.3]);
  });
});
