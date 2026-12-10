import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { hashPassword } from '../src/core/security/password.js';
import { Developers } from '../src/modules/platform/platform.models.js';
import { clearPlatformSettingsCache } from '../src/modules/platform/settings.service.js';
import { createTenant, startPlatform, tenantBySlug } from '../src/modules/platform/tenants.service.js';

/**
 * The platform's controls over each company: read-only and trials that end, limits, allowed areas, locks, notices,
 * people, roles, jobs, copying a set-up, a database of its own, and what each developer role may do.
 */

const PASSWORD = 'Passw0rd!';
const NEW_PASSWORD = 'N3w-passw0rd!';

async function ownerSession(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  return { company, token: changed.body.data.accessToken as string };
}
const as = (s: { company: string; token: string }) => ({ 'X-Company': s.company, Authorization: `Bearer ${s.token}` });

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post('/api/v1/platform/auth/login').send({ email, password: 'Platform-passw0rd' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}

describe('platform controls', () => {
  let owner: Record<string, string>;
  let viewer: Record<string, string>;
  let support: Record<string, string>;
  let acme: { company: string; token: string };
  let acmeId: string;
  let bravoId: string;
  const p = (path: string) => `/api/v1/platform${path}`;

  before(async () => {
    await startDatabase();
    await startPlatform();
    acmeId = (await createTenant({ slug: 'acme', name: 'Acme Transport', ownerEmail: 'owner@acme.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    bravoId = (await createTenant({ slug: 'bravo', name: 'Bravo Freight', ownerEmail: 'owner@bravo.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    acme = await ownerSession('acme', 'owner@acme.test');
    owner = await developer('owner@platform.test', 'owner');
    viewer = await developer('viewer@platform.test', 'viewer');
    support = await developer('support@platform.test', 'support');
  });
  after(stopDatabase);

  it('a viewer looks but changes nothing; support helps people but runs no company', async () => {
    assert.equal((await api().get(p('/tenants')).set(viewer)).status, 200);
    assert.equal((await api().patch(p(`/tenants/${acmeId}`)).set(viewer).send({ plan: 'pro' })).status, 403);
    assert.equal((await api().patch(p(`/tenants/${acmeId}`)).set(support).send({ plan: 'pro' })).status, 403);
    assert.equal((await api().post(p('/developers')).set(support).send({ email: 'x@platform.test', name: 'X' })).status, 403);
    const users = await api().get(p(`/tenants/${acmeId}/users`)).set(support);
    assert.equal(users.status, 200);
    const signOut = await api().post(p(`/tenants/${acmeId}/users/${users.body.data[0].id}/sign-out`)).set(support).send({});
    assert.equal(signOut.status, 200, JSON.stringify(signOut.body));
    acme = await (async () => {
      const login = await api().post('/api/v1/auth/login').set('X-Company', 'acme').send({ email: 'owner@acme.test', password: NEW_PASSWORD });
      return { company: 'acme', token: login.body.data.accessToken as string };
    })();
  });

  it('read-only: people sign in and look, nothing changes; opening it again lets them work', async () => {
    const set = await api().post(p(`/tenants/${acmeId}/status`)).set(owner).send({ status: 'read-only', reason: 'Unpaid invoice' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.data.status, 'read-only');
    assert.equal((await api().get('/api/v1/vehicle-makes').set(as(acme))).status, 200);
    const refused = await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'RO', name: 'Read only' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /Unpaid invoice/);
    const me = await api().get('/api/v1/auth/me').set(as(acme));
    assert.match(me.body.data.notice.readOnly, /Unpaid invoice/);
    assert.equal((await api().post(p(`/tenants/${acmeId}/status`)).set(owner).send({ status: 'active' })).status, 200);
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'RW', name: 'Read write' })).status, 201);
  });

  it('a trial past its last day turns read-only by itself, and extending it opens it again', async () => {
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ settings: { copyPurpose: 'trial', trialEnds: '2020-01-01' } }).expect(200);
    const refused = await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'TR', name: 'Trial' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /trial ended/);
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ settings: { trialEnds: '2999-01-01' } }).expect(200);
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'TR', name: 'Trial' })).status, 201);
  });

  it('maintenance makes every company read-only with its message', async () => {
    await api().put(p('/settings')).set(owner).send({ maintenance: { on: true, message: 'Upgrading tonight' } }).expect(200);
    const refused = await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'MT', name: 'Maint' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /Upgrading tonight/);
    await api().put(p('/settings')).set(owner).send({ maintenance: { on: false } }).expect(200);
    clearPlatformSettingsCache();
  });

  it('limits: past the number of users the platform allows, no more can be added', async () => {
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ limits: { users: 1 } }).expect(200);
    const roles = await api().get('/api/v1/roles').set(as(acme));
    const refused = await api().post('/api/v1/users').set(as(acme)).send({ name: 'Two', email: 'two@acme.test', password: 'Passw0rd!x', roleIds: [roles.body.data[0].id] });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /may have 1 active users/);
    // The platform itself is not held to it.
    const byPlatform = await api().post(p(`/tenants/${acmeId}/users`)).set(owner).send({ name: 'Two', email: 'two@acme.test', roleIds: [roles.body.data[0].id], password: 'Passw0rd!x' });
    assert.equal(byPlatform.status, 201, JSON.stringify(byPlatform.body));
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ limits: null }).expect(200);
  });

  it('allowed areas and locks hold for the company, not the platform', async () => {
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ allowedAreas: ['masters', 'trips'], locks: { brand: true } }).expect(200);
    const company = (await api().get('/api/v1/company').set(as(acme))).body.data;
    const area = await api().put('/api/v1/company').set(as(acme)).send({ version: company.version, modules: ['trips', 'maintenance'] });
    assert.equal(area.status, 403);
    assert.match(area.body.error.message, /doesn't include/);
    const brand = await api().put('/api/v1/company').set(as(acme)).send({ version: company.version, brand: { productName: 'Mine' } });
    assert.equal(brand.status, 403);
    // Sending the brand unchanged is fine (the settings screen sends everything).
    assert.equal((await api().put('/api/v1/company').set(as(acme)).send({ version: company.version, tradingName: 'Acme T' })).status, 200);
    const settings = (await api().get(p(`/tenants/${acmeId}/settings`)).set(owner)).body.data;
    const byPlatform = await api().put(p(`/tenants/${acmeId}/settings/company`)).set(owner).send({ version: settings.company.version, brand: { productName: 'Acme Fleet' } });
    assert.equal(byPlatform.status, 200, JSON.stringify(byPlatform.body));
    const areas = (await api().get('/api/v1/meta/areas').set(as(acme))).body.data as { key: string; on: boolean }[];
    assert.equal(areas.find((a) => a.key === 'maintenance')?.on ?? false, false);
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ allowedAreas: null, locks: null }).expect(200);
  });

  it('a notice shows on every screen of the company', async () => {
    await api().patch(p(`/tenants/${acmeId}`)).set(owner).send({ banner: { text: 'Invoice due Friday', tone: 'warning' } }).expect(200);
    const me = await api().get('/api/v1/auth/me').set(as(acme));
    assert.deepEqual(me.body.data.notice.banners, [{ text: 'Invoice due Friday', tone: 'warning' }]);
  });

  it('roles, connections, records, activity, sessions and jobs are all reachable', async () => {
    const roles = await api().get(p(`/tenants/${acmeId}/roles`)).set(viewer);
    assert.equal(roles.status, 200);
    assert.ok(roles.body.data.resources.includes('trips'));
    const made = await api().post(p(`/tenants/${acmeId}/roles`)).set(owner).send({ key: 'yard', name: 'Yard', permissions: [{ resource: 'trips', actions: ['read'] }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    for (const path of ['connections', 'records', 'activity', 'sessions', 'settings']) assert.equal((await api().get(p(`/tenants/${acmeId}/${path}`)).set(viewer)).status, 200, path);
    const job = await api().post(p(`/tenants/${acmeId}/jobs/escalations`)).set(support);
    assert.equal(job.status, 200, JSON.stringify(job.body));
    assert.equal((await api().get(p(`/tenants/${acmeId}/export/configuration`)).set(owner)).status, 200);
  });

  it('copies one company\'s set-up onto another without its people', async () => {
    const copy = await api().post(p(`/tenants/${bravoId}/copy`)).set(owner).send({ from: acmeId, parts: ['brand', 'roles'] });
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    const bravoCompany = (await api().get(p(`/tenants/${bravoId}/settings`)).set(owner)).body.data.company;
    assert.equal(bravoCompany.brand?.productName, 'Acme Fleet');
    const bravoRoles = (await api().get(p(`/tenants/${bravoId}/roles`)).set(owner)).body.data.roles as { key: string }[];
    assert.ok(bravoRoles.some((r) => r.key === 'yard'));
    const bravoUsers = (await api().get(p(`/tenants/${bravoId}/users`)).set(owner)).body.data as { email: string }[];
    assert.deepEqual(bravoUsers.map((u) => u.email), ['owner@bravo.test']);
  });

  it('moves a company to a database of its own and back, its records with it', async () => {
    const before = (await api().get(p(`/tenants/${acmeId}/records`)).set(owner)).body.data as { name: string; count: number }[];
    assert.equal((await api().post(p(`/tenants/${acmeId}/database`)).set(support).send({ database: 'acme_own' })).status, 403);
    const moved = await api().post(p(`/tenants/${acmeId}/database`)).set(owner).send({ database: 'acme_own' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.data.tenant.database, 'acme_own');
    assert.equal(await mongoose.connection.db!.collection('vehiclemakes').countDocuments({ tenantId: acmeId }), 0);
    assert.ok(await mongoose.connection.useDb('acme_own').collection('vehiclemakes').countDocuments({ tenantId: acmeId }) > 0);
    // The company works as before, from its own database; sign-ins carried over.
    const login = await api().post('/api/v1/auth/login').set('X-Company', 'acme').send({ email: 'owner@acme.test', password: NEW_PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const own = { company: 'acme', token: login.body.data.accessToken as string };
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(own)).send({ code: 'OWN', name: 'Own db' })).status, 201);
    assert.equal((await api().get('/api/v1/vehicle-makes').query({ search: 'OWN' }).set(as(own))).body.data.length, 1);
    // Another company still sees none of it.
    assert.equal((await tenantBySlug('bravo'))?.database, undefined);
    const after = (await api().get(p(`/tenants/${acmeId}/records`)).set(owner)).body.data as { name: string; count: number }[];
    assert.equal(after.find((r) => r.name === 'VehicleMake')!.count, before.find((r) => r.name === 'VehicleMake')!.count + 1);
    const back = await api().post(p(`/tenants/${acmeId}/database`)).set(owner).send({ database: null });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.data.tenant.database, null);
    assert.ok(await mongoose.connection.db!.collection('vehiclemakes').countDocuments({ tenantId: acmeId }) > 0);
  });

  it('developers: an owner gives roles, and the platform always keeps an owner', async () => {
    const list = (await api().get(p('/developers')).set(owner)).body.data as { id: string; email: string; role: string }[];
    const me = list.find((d) => d.email === 'owner@platform.test')!;
    const others = list.filter((d) => d.role === 'owner' && d.id !== me.id);
    for (const o of others) await api().patch(p(`/developers/${o.id}`)).set(owner).send({ role: 'admin' }).expect(200);
    const last = await api().patch(p(`/developers/${me.id}`)).set(owner).send({ role: 'viewer' });
    assert.equal(last.status, 403);
    const viewerId = list.find((d) => d.email === 'viewer@platform.test')!.id;
    const reset = await api().post(p(`/developers/${viewerId}/password`)).set(owner);
    assert.equal(reset.status, 200);
    assert.ok(reset.body.data.password.length >= 12);
  });
});
