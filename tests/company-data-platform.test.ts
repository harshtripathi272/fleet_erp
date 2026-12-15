import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { hashPassword } from '../src/core/security/password.js';
import { workbook, type SheetCell } from '../src/core/export/xlsx.js';
import { Developers } from '../src/modules/platform/platform.models.js';
import { createTenant, startPlatform } from '../src/modules/platform/tenants.service.js';

/**
 * The platform loads a company's spreadsheets for it: into that company only, past its plan limit (which holds for the
 * company's own people), in both logs, and only by a developer whose role allows it.
 */
const PASSWORD = 'Passw0rd!';
const NEXT = 'N3w-passw0rd!';
const p = (path: string) => `/api/v1/platform${path}`;

async function owner(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD }).expect(200);
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`).send({ currentPassword: PASSWORD, newPassword: NEXT }).expect(200);
  return { 'X-Company': company, Authorization: `Bearer ${changed.body.data.accessToken}` };
}
async function developer(email: string, role: 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: `Dev ${role}`, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post(p('/auth/login')).send({ email, password: 'Platform-passw0rd' }).expect(200);
  return { Authorization: `Bearer ${login.body.data.token}` };
}
const trucks = (...plates: string[]) => workbook([{ name: 'Trucks', rows: [['Reg no', 'Make', 'Type'] as SheetCell[], ...plates.map((x): SheetCell[] => [x, 'Scania', 'Rigid truck'])] }]);

describe('company data from the platform', () => {
  let acme: Record<string, string>; let bravo: Record<string, string>; let acmeId: string;
  let admin: Record<string, string>; let support: Record<string, string>; let viewer: Record<string, string>;
  const settled = async (url: string, headers: Record<string, string>, u: any) => {
    for (let i = 0; i < 200 && ['checking', 'loading', 'undoing'].includes(u.status); i++) { await new Promise((r) => { setTimeout(r, 100); }); u = (await api().get(`${url}/uploads/${u.id}`).set(headers).expect(200)).body.data; }
    return u;
  };
  const send = async (url: string, headers: Record<string, string>, name: string, body: Buffer) => settled(url, headers, (await api().post(`${url}/uploads`).query({ name }).set(headers).set('Content-Type', 'application/octet-stream').send(body).expect(201)).body.data);
  const load = async (url: string, headers: Record<string, string>, id: string) => settled(url, headers, (await api().post(`${url}/uploads/${id}/load`).set(headers).send({ update: false }).expect(200)).body.data);

  before(async () => {
    await startDatabase();
    await startPlatform();
    acmeId = (await createTenant({ slug: 'acme', name: 'Acme Transport', ownerEmail: 'owner@acme.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    await createTenant({ slug: 'bravo', name: 'Bravo Freight', ownerEmail: 'owner@bravo.test', ownerPassword: PASSWORD }, { developerEmail: 'test' });
    acme = await owner('acme', 'owner@acme.test');
    bravo = await owner('bravo', 'owner@bravo.test');
    for (const c of [acme, bravo]) await api().post('/api/v1/meta/starter-lists').set(c).expect(201);
    [admin, support, viewer] = await Promise.all([developer('a@platform.test', 'admin'), developer('s@platform.test', 'support'), developer('v@platform.test', 'viewer')]);
    const me = (await api().get(p(`/tenants/${acmeId}`)).set(admin).expect(200)).body.data;
    assert.ok(me);
    await api().patch(p(`/tenants/${acmeId}`)).set(admin).send({ limits: { vehicles: 2 } }).expect(200);
  });
  after(stopDatabase);

  it('the plan limit holds for the company: rows past it are named before anything is loaded', async () => {
    const url = '/api/v1/meta/company-data';
    const u = await send(url, acme, 'trucks.xlsx', trucks('AAA 1', 'AAA 2', 'AAA 3'));
    assert.deepEqual([u.counts.new, u.counts.problem], [2, 1]);
    const bad = (await api().get(`${url}/uploads/${u.id}/rows`).query({ status: 'problem' }).set(acme).expect(200)).body.data.rows;
    assert.match(bad[0].problems[0].message, /allows 2 trucks/);
    assert.equal((await load(url, acme, u.id)).done.added, 2);
  });

  it('the platform loads the third, into that company only, and both logs say who', async () => {
    const url = p(`/tenants/${acmeId}/company-data`);
    const u = await send(url, support, 'third.xlsx', trucks('AAA 3'));
    assert.equal(u.counts.new, 1);
    await api().post(`${url}/uploads/${u.id}/load`).set(support).send({}).expect(403);
    assert.equal((await load(url, admin, u.id)).done.added, 1);
    const of = async (who: Record<string, string>) => (await api().get('/api/v1/vehicles').set(who).expect(200)).body.data.length;
    assert.deepEqual([await of(acme), await of(bravo)], [3, 0]);
    const own = (await api().get('/api/v1/audit-logs').query({ entity: 'company-data' }).set(acme).expect(200)).body.data;
    assert.match(own[0].summary, /Loaded third\.xlsx: 1 added \(by the platform, Dev admin\)/);
    const log = (await api().get(p('/log')).query({ tenant: 'acme' }).set(admin).expect(200)).body.data as { summary: string }[];
    assert.ok(log.some((l) => /Loaded third\.xlsx \(Acme Transport\)/.test(l.summary)), JSON.stringify(log.slice(0, 3)));
    // The company sees the upload in its own history; another company never does.
    const seen = async (who: Record<string, string>) => (await api().get('/api/v1/meta/company-data').set(who).expect(200)).body.data.uploads.map((x: { name: string }) => x.name);
    assert.deepEqual([await seen(acme), await seen(bravo)], [['third.xlsx', 'trucks.xlsx'], []]);
    await api().get(`/api/v1/meta/company-data/uploads/${u.id}`).set(bravo).expect(404);
  });

  it('a viewer looks, and takes nothing out or in', async () => {
    const url = p(`/tenants/${acmeId}/company-data`);
    await api().get(url).set(viewer).expect(200);
    await api().get(`${url}/workbook`).query({ filled: 'true' }).set(viewer).expect(403);
    await api().post(`${url}/uploads`).query({ name: 'x.xlsx' }).set(viewer).set('Content-Type', 'application/octet-stream').send(trucks('X 1')).expect(403);
    await api().get(url).set(acme).expect(401);
  });
});
