import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { hashPassword } from '../src/core/security/password.js';
import { Developers, PlatformLog, SupportAccess } from '../src/modules/platform/platform.models.js';
import { createTenant, startPlatform } from '../src/modules/platform/tenants.service.js';

/**
 * Support access as it happens after a call ("the trip screen shows the wrong rate"): a support developer opens the
 * company to look, with a reason. The company's own log and the platform's say who, as whom and why; every screen
 * shows a bar; and the server refuses every change made with that session, however it is sent. Then the history of
 * the company's settings: who changed what, from what to what, from the company and from the platform.
 */

const PASSWORD = 'Passw0rd!';
const NEW_PASSWORD = 'Better-passw0rd';
const p = (path: string) => `/api/v1/platform${path}`;

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post(p('/auth/login')).send({ email, password: 'Platform-passw0rd' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}

async function owner(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD });
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const again = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: NEW_PASSWORD });
  return { 'X-Company': company, Authorization: `Bearer ${again.body.data.accessToken}` };
}

describe('support access', () => {
  let admin: Record<string, string>;
  let support: Record<string, string>;
  let viewer: Record<string, string>;
  let acmeId: string;
  let acme: Record<string, string>;

  before(async () => {
    await startDatabase();
    await startPlatform();
    acmeId = (await createTenant({ slug: 'acme', name: 'Acme Haulage', ownerEmail: 'owner@acme.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'trial' } }, { developerEmail: 'test' })).tenant.id;
    acme = await owner('acme', 'owner@acme.test');
    admin = await developer('admin@platform.test', 'admin');
    support = await developer('support@platform.test', 'support');
    viewer = await developer('viewer@platform.test', 'viewer');
  });
  after(stopDatabase);

  const open = (who: Record<string, string>, body: object) => api().post(p(`/tenants/${acmeId}/support-session`)).set(who).send(body);

  it('asks for a reason; a viewer can\'t open it, and changes allowed need an admin', async () => {
    assert.equal((await open(support, {})).status, 422);
    assert.equal((await open(support, { reason: 'hm' })).status, 422);
    assert.equal((await open(viewer, { reason: 'Rate looks wrong on trip 12' })).status, 403);
    assert.equal((await open(support, { reason: 'Rate looks wrong on trip 12', readOnly: false })).status, 403);
  });

  describe('a read-only view', () => {
    let tokens: { accessToken: string; refreshToken: string };
    let as: Record<string, string>;

    before(async () => {
      const res = await open(support, { reason: 'Rate looks wrong on trip 12' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.readOnly, true);
      tokens = res.body.data;
      as = { 'X-Company': 'acme', Authorization: `Bearer ${tokens.accessToken}` };
    });

    it('sees everything', async () => {
      assert.equal((await api().get('/api/v1/vehicle-makes').set(as)).status, 200);
      assert.equal((await api().head('/api/v1/vehicle-makes').set(as)).status, 200);
    });

    it('every screen shows a bar with who and why', async () => {
      const me = await api().get('/api/v1/auth/me').set(as);
      assert.equal(me.status, 200, JSON.stringify(me.body));
      assert.match(me.body.data.notice.readOnly, /platform support view by support@platform\.test .*Rate looks wrong on trip 12/);
      assert.equal(me.body.data.notice.support.readOnly, true);
      // The Owner's own session shows nothing of it.
      assert.equal((await api().get('/api/v1/auth/me').set(acme)).body.data.notice.readOnly, null);
    });

    it('the server refuses every change, however it is sent', async () => {
      const refused = async (res: { status: number; body: { error?: { message?: string } } }, what: string) => {
        assert.equal(res.status, 403, `${what}: ${JSON.stringify(res.body)}`);
        assert.match(res.body.error?.message ?? '', /read-only support view/, what);
      };
      await refused(await api().post('/api/v1/vehicle-makes').set(as).send({ code: 'MAN', name: 'MAN' }), 'create');
      const make = await api().post('/api/v1/vehicle-makes').set(acme).send({ code: 'VOLVO', name: 'Volvo' });
      assert.equal(make.status, 201, JSON.stringify(make.body));
      await refused(await api().patch(`/api/v1/vehicle-makes/${make.body.data.id}`).set(as).send({ name: 'Volvo trucks', version: make.body.data.version }), 'update');
      await refused(await api().put(`/api/v1/vehicle-makes/${make.body.data.id}`).set(as).send({ name: 'Volvo trucks', version: make.body.data.version }), 'put');
      await refused(await api().delete(`/api/v1/vehicle-makes/${make.body.data.id}`).set(as), 'delete');
      // The company named in the address instead of the header; the path in capitals; a method override header.
      await refused(await api().post('/api/v1/t/acme/vehicle-makes').set({ Authorization: as.Authorization! }).send({ code: 'MAN', name: 'MAN' }), 'prefixed');
      await refused(await api().post('/API/V1/vehicle-makes').set(as).send({ code: 'MAN', name: 'MAN' }), 'capitals');
      await refused(await api().post('/api/v1/vehicle-makes').set(as).set('X-HTTP-Method-Override', 'GET').send({ code: 'MAN', name: 'MAN' }), 'override');
      // Their own account: no new password, no signing the Owner out everywhere, no profile change.
      await refused(await api().post('/api/v1/auth/change-password').set(as).send({ currentPassword: NEW_PASSWORD, newPassword: 'Another-passw0rd' }), 'password');
      await refused(await api().post('/api/v1/auth/logout-all').set(as), 'logout-all');
      await refused(await api().patch('/api/v1/auth/me').set(as).send({ name: 'Support' }), 'profile');
      const after = await api().get(`/api/v1/vehicle-makes/${make.body.data.id}`).set(acme);
      assert.equal(after.body.data.name, 'Volvo');
    });

    it('a refreshed session is still read-only', async () => {
      const refreshed = await api().post('/api/v1/auth/refresh').set('X-Company', 'acme').send({ refreshToken: tokens.refreshToken });
      assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
      tokens = refreshed.body.data;
      as = { 'X-Company': 'acme', Authorization: `Bearer ${tokens.accessToken}` };
      assert.equal((await api().post('/api/v1/vehicle-makes').set(as).send({ code: 'MAN', name: 'MAN' })).status, 403);
      assert.equal((await api().get('/api/v1/vehicle-makes').set(as)).status, 200);
    });

    it('the reason is in the company\'s own log and the platform\'s', async () => {
      const logs = (await api().get('/api/v1/audit-logs').set(acme)).body.data as { summary?: string }[];
      assert.ok(logs.some((l) => /platform developer support@platform\.test, read-only, because: Rate looks wrong on trip 12/.test(l.summary ?? '')), JSON.stringify(logs.slice(0, 3)));
      const entry = await PlatformLog().findOne({ action: 'support', tenantId: acmeId }).sort({ at: -1 }).lean();
      assert.equal(entry?.reason, 'Rate looks wrong on trip 12');
      assert.equal(entry?.developerEmail, 'support@platform.test');
      const list = (await api().get(p(`/tenants/${acmeId}/support`)).set(viewer)).body.data as { reason: string; open: boolean; readOnly: boolean }[];
      assert.deepEqual([list[0]!.reason, list[0]!.open, list[0]!.readOnly], ['Rate looks wrong on trip 12', true, true]);
    });

    it('signing out works, and ending it from the platform closes it', async () => {
      const second = (await open(support, { reason: 'Check the settlement' })).body.data;
      const list = (await api().get(p(`/tenants/${acmeId}/support`)).set(support)).body.data as { id: string; reason: string }[];
      const id = list.find((x) => x.reason === 'Check the settlement')!.id;
      assert.equal((await api().post(p(`/tenants/${acmeId}/support/${id}/end`)).set(viewer)).status, 403);
      assert.equal((await api().post(p(`/tenants/${acmeId}/support/${id}/end`)).set(support)).status, 200);
      assert.equal((await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'acme', Authorization: `Bearer ${second.accessToken}` })).status, 401);
      assert.equal((await api().post('/api/v1/auth/logout').set(as)).status, 204);
    });

    it('after its hours it opens nothing, and never turns into a full session', async () => {
      const third = (await open(support, { reason: 'Look at the trip board' })).body.data;
      await SupportAccess().updateOne({ reason: 'Look at the trip board' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'acme', Authorization: `Bearer ${third.accessToken}` });
      assert.equal(res.status, 401);
      assert.match(res.body.error.message, /support access has ended/);
    });
  });

  it('an admin may open it with changes allowed: the bar says so, and changes go through', async () => {
    const res = await open(admin, { reason: 'Owner asked us to fix the depot name', readOnly: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const as = { 'X-Company': 'acme', Authorization: `Bearer ${res.body.data.accessToken}` };
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as).send({ code: 'DAF', name: 'DAF' })).status, 201);
    const me = (await api().get('/api/v1/auth/me').set(as)).body.data;
    assert.equal(me.notice.readOnly, null);
    assert.match(me.notice.banners[0].text, /Platform support \(admin@platform\.test\) is signed in as this person, with changes allowed/);
  });

  it('opening as one person works the same way', async () => {
    const people = (await api().get(p(`/tenants/${acmeId}/users`)).set(support)).body.data as { id: string }[];
    assert.equal((await api().post(p(`/tenants/${acmeId}/users/${people[0]!.id}/open`)).set(support).send({})).status, 422);
    const res = await api().post(p(`/tenants/${acmeId}/users/${people[0]!.id}/open`)).set(support).send({ reason: 'Cannot see her trips' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await api().post('/api/v1/vehicle-makes').set({ 'X-Company': 'acme', Authorization: `Bearer ${res.body.data.accessToken}` }).send({ code: 'MAN', name: 'MAN' })).status, 403);
    // Someone who hasn't chosen their own password yet: the developer sees their screens, never the password form.
    const roles = (await api().get(p(`/tenants/${acmeId}/roles`)).set(support)).body.data.roles as { id: string; key: string }[];
    const added = await api().post(p(`/tenants/${acmeId}/users`)).set(admin).send({ name: 'Mary Dispatch', email: 'mary@acme.test', roleIds: [roles.find((r) => r.key === 'operations')!.id], password: 'First-passw0rd' });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const maryId = ((await api().get(p(`/tenants/${acmeId}/users`)).set(support)).body.data as { id: string; email: string }[]).find((u) => u.email === 'mary@acme.test')!.id;
    const mary = await api().post(p(`/tenants/${acmeId}/users/${maryId}/open`)).set(support).send({ reason: 'Her trip list is empty' });
    assert.equal(mary.status, 200, JSON.stringify(mary.body));
    const asMary = { 'X-Company': 'acme', Authorization: `Bearer ${mary.body.data.accessToken}` };
    assert.equal((await api().get('/api/v1/vehicle-makes').set(asMary)).status, 200);
    assert.equal((await api().get('/api/v1/auth/me').set(asMary)).body.data.notice.support.readOnly, true);
  });

  it('the history of its settings: who changed what, from what to what, from the company and from the platform, each once', async () => {
    const company = (await api().get(p(`/tenants/${acmeId}/settings`)).set(admin)).body.data.company;
    assert.equal((await api().put(p(`/tenants/${acmeId}/settings/company`)).set(admin).send({ version: company.version, operations: { averageSpeedKmh: 55 } })).status, 200);
    const own = (await api().get('/api/v1/company').set(acme)).body.data;
    const saved = await api().put('/api/v1/company').set(acme).send({ version: own.version, operations: { averageSpeedKmh: 58 } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await api().patch(p(`/tenants/${acmeId}`)).set(admin).send({ plan: 'Basic' })).status, 200);
    const history = (await api().get(p(`/tenants/${acmeId}/history`)).set(viewer)).body.data as { who: string; side: string; changes: { path: string; from: unknown; to: unknown }[] }[];
    const speed = history.filter((h) => h.changes.some((c) => c.path === 'operations.averageSpeedKmh'));
    assert.deepEqual(speed.map((h) => [h.side, h.who, h.changes.find((c) => c.path === 'operations.averageSpeedKmh')!.to]), [
      ['company', 'owner (owner@acme.test)', 58],
      ['platform', 'admin@platform.test', 55],
    ]);
    assert.equal(speed[1]!.changes.find((c) => c.path === 'operations.averageSpeedKmh')!.from, 62);
    assert.ok(history.some((h) => h.side === 'platform' && h.changes.some((c) => c.path === 'plan' && c.to === 'Basic')));
  });
});
