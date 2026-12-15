import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { hashPassword } from '../src/core/security/password.js';
import { runAsTenant } from '../src/core/tenancy/context.js';
import { companyModels } from '../src/core/tenancy/model.js';
import { Developers, PlatformLog, Tenants } from '../src/modules/platform/platform.models.js';
import { createTenant, loadTenants, startPlatform, tenantBySlug } from '../src/modules/platform/tenants.service.js';

/**
 * The platform dashboard as the people running trials use it: every setting of a company changed with a form (the
 * setting at fault named, each change logged with who, when, before and after), the companies list that says which
 * company needs help and stays quick with 200 companies, and the onboarding page with "extend trial" and "make live".
 */

const PASSWORD = 'Passw0rd!';

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post('/api/v1/platform/auth/login').send({ email, password: 'Platform-passw0rd' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}

const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const p = (path: string) => `/api/v1/platform${path}`;

describe('platform dashboard', () => {
  let admin: Record<string, string>;
  let support: Record<string, string>;
  let viewer: Record<string, string>;
  let tankerId: string;
  let flatbedId: string;

  before(async () => {
    await startDatabase();
    await startPlatform();
    // Two trials, as handed out after a sales call: a fuel tanker company and a flatbed company.
    tankerId = (await createTenant({ slug: 'tanker', name: 'Tanker Haulage', ownerEmail: 'owner@tanker.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'trial', trialEnds: days(3) } }, { developerEmail: 'test' })).tenant.id;
    flatbedId = (await createTenant({ slug: 'flatbed', name: 'Flatbed Freight', ownerEmail: 'owner@flatbed.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'trial', trialEnds: days(40) } }, { developerEmail: 'test' })).tenant.id;
    admin = await developer('admin@platform.test', 'admin');
    support = await developer('support@platform.test', 'support');
    viewer = await developer('viewer@platform.test', 'viewer');
  });
  after(stopDatabase);

  it('the settings form gets every setting with its default, and the lists its choices come from', async () => {
    const res = await api().get(p(`/tenants/${tankerId}/settings`)).set(viewer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const s = res.body.data;
    assert.equal(s.defaults.operations.averageSpeedKmh, 62);
    assert.equal(s.defaults.maintenance.dueSoonKm, 1000);
    assert.ok('consignmentBy' in s.defaults.freight);
    assert.ok(s.finance.defaults.billing.paymentTermsDays >= 0);
    assert.ok(Array.isArray(s.workspace.stages));
    assert.ok(s.lists.roles.some((r: { value: string }) => r.value === 'owner'));
    assert.ok(s.areas.some((a: { key: string }) => a.key === 'trips'));
  });

  it('a wrong value names the setting at fault, and nothing is saved', async () => {
    const before = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    const res = await api().put(p(`/tenants/${tankerId}/settings/company`)).set(admin).send({ version: before.version, operations: { averageSpeedKmh: 400 } });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.ok(res.body.error.details['operations.averageSpeedKmh'], JSON.stringify(res.body.error.details));
    const after = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    assert.equal(after.version, before.version);
  });

  it('a tanker company drives slower and settles weekly: the change is saved and logged with who, before and after', async () => {
    const company = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    const res = await api().put(p(`/tenants/${tankerId}/settings/company`)).set(admin).send({ version: company.version, operations: { averageSpeedKmh: 55, settlementPeriod: 'weekly' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.settings.company.operations.averageSpeedKmh, 55);
    const paths = res.body.data.changes.map((c: { path: string }) => c.path).sort();
    assert.deepEqual(paths, ['operations.averageSpeedKmh', 'operations.settlementPeriod']);
    const entry = await PlatformLog().findOne({ tenantId: tankerId, action: 'settings' }).sort({ at: -1 }).lean();
    assert.equal(entry?.developerEmail, 'admin@platform.test');
    assert.deepEqual(entry?.changes?.find((c) => c.path === 'operations.averageSpeedKmh'), { path: 'operations.averageSpeedKmh', from: 62, to: 55 });
    // The other company is untouched.
    const flatbed = (await api().get(p(`/tenants/${flatbedId}/settings`)).set(admin)).body.data.company;
    assert.notEqual(flatbed.operations?.averageSpeedKmh, 55);
  });

  it('reset to default: a freight setting sent as null goes back to its default', async () => {
    let company = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    await api().put(p(`/tenants/${tankerId}/settings/company`)).set(admin).send({ version: company.version, freight: { maxConsignmentsPerTrip: 1 } }).expect(200);
    company = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    assert.equal(company.freight.maxConsignmentsPerTrip, 1);
    await api().put(p(`/tenants/${tankerId}/settings/company`)).set(admin).send({ version: company.version, freight: { maxConsignmentsPerTrip: null } }).expect(200);
    company = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.company;
    assert.equal(company.freight?.maxConsignmentsPerTrip, undefined);
  });

  it('money settings: payment terms changed from the dashboard, and logged', async () => {
    const finance = (await api().get(p(`/tenants/${tankerId}/settings`)).set(admin)).body.data.finance;
    const res = await api().put(p(`/tenants/${tankerId}/settings/finance`)).set(admin).send({ version: finance.version, billing: { paymentTermsDays: 45 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.settings.finance.billing.paymentTermsDays, 45);
    assert.deepEqual(res.body.data.changes.map((c: { path: string }) => c.path), ['billing.paymentTermsDays']);
  });

  it('a viewer and support see the settings but change none of them', async () => {
    const company = (await api().get(p(`/tenants/${tankerId}/settings`)).set(viewer)).body.data.company;
    for (const who of [viewer, support]) {
      assert.equal((await api().put(p(`/tenants/${tankerId}/settings/company`)).set(who).send({ version: company.version, tradingName: 'X' })).status, 403);
      assert.equal((await api().put(p(`/tenants/${tankerId}/settings/finance`)).set(who).send({ billing: { paymentTermsDays: 10 } })).status, 403);
      assert.equal((await api().post(p(`/tenants/${tankerId}/trial`)).set(who).send({ days: 14 })).status, 403);
      assert.equal((await api().post(p(`/tenants/${tankerId}/make-live`)).set(who).send({})).status, 403);
    }
  });

  it('the list says why each company needs help: a trial ending, nobody signed in, over its limit, failed messages', async () => {
    // The tanker trial was made a few days ago, nobody has signed in, and a WhatsApp message failed this week.
    await Tenants().collection.updateOne({ _id: tankerId as never }, { $set: { createdAt: new Date(Date.now() - 5 * 86_400_000), limits: { users: 0 } } });
    const tanker = (await tenantBySlug('tanker'))!;
    await runAsTenant(tanker, async () => {
      const outbox = companyModels().OutboundMessage!.collection;
      await outbox.insertOne({ tenantId: tankerId, status: 'failed', channel: 'whatsapp', at: new Date() });
    });
    const list = await api().get(p('/tenants')).set(viewer);
    assert.equal(list.status, 200);
    const row = list.body.data.find((c: { slug: string }) => c.slug === 'tanker');
    const keys = row.attention.map((a: { key: string }) => a.key).sort();
    assert.deepEqual(keys, ['failed-messages', 'nobody-signed-in', 'over-limit', 'trial-ending']);
    assert.match(row.attention.find((a: { key: string }) => a.key === 'trial-ending').text, /Trial ends in 3 days/);
    // The flatbed trial was only just made: nothing to worry about yet.
    assert.deepEqual(list.body.data.find((c: { slug: string }) => c.slug === 'flatbed').attention, []);
    await Tenants().updateOne({ _id: tankerId }, { $unset: { limits: 1 } });
  });

  it('the onboarding checklist comes from the company\'s records, with this month\'s use', async () => {
    const res = await api().get(p(`/tenants/${flatbedId}/onboarding`)).set(viewer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const steps = Object.fromEntries(res.body.data.steps.map((s: { key: string; done: boolean }) => [s.key, s.done]));
    assert.equal(steps['first-trip'], false);
    assert.equal(steps['signed-in'], false);
    assert.equal(steps.company, false);
    // The Owner signs in: the checklist moves on, and so does this month's use.
    const login = await api().post('/api/v1/auth/login').set('X-Company', 'flatbed').send({ email: 'owner@flatbed.test', password: PASSWORD });
    assert.equal(login.status, 200);
    const again = (await api().get(p(`/tenants/${flatbedId}/onboarding`)).set(viewer)).body.data;
    assert.equal(again.steps.find((s: { key: string }) => s.key === 'signed-in').done, true);
    assert.equal(again.month.activePeople, 1);
    assert.ok(again.lastActivityAt);
  });

  it('extend the trial by two weeks from its end, then make it live: both logged', async () => {
    const extended = await api().post(p(`/tenants/${flatbedId}/trial`)).set(admin).send({ days: 14 });
    assert.equal(extended.status, 200, JSON.stringify(extended.body));
    assert.equal(extended.body.data.settings.trialEnds, days(54));
    // A trial already past its end is extended from today, and opens again.
    await Tenants().updateOne({ _id: tankerId }, { $set: { 'settings.trialEnds': '2020-01-01' } });
    await loadTenants();
    const reopened = await api().post(p(`/tenants/${tankerId}/trial`)).set(admin).send({ days: 7 });
    assert.equal(reopened.body.data.settings.trialEnds, days(7));
    assert.equal(reopened.body.data.status, 'active');
    const live = await api().post(p(`/tenants/${flatbedId}/make-live`)).set(admin).send({});
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.data.settings.copyPurpose, 'production');
    assert.equal(live.body.data.settings.trialEnds, null);
    assert.equal((await api().post(p(`/tenants/${flatbedId}/trial`)).set(admin).send({ days: 7 })).status, 409);
    const log = await PlatformLog().find({ tenantId: flatbedId, action: { $in: ['trial', 'live'] } }).lean();
    assert.deepEqual(log.map((l) => l.action).sort(), ['live', 'trial']);
  });

  it('200 companies: the list keeps its figures right and stays quick', async () => {
    const tenants = Array.from({ length: 200 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId().toHexString(), slug: `bulk-${i}`, name: `Bulk ${i}`, status: 'active', isDefault: false,
      settings: { copyPurpose: 'trial', trialEnds: days(30) }, createdAt: new Date(), updatedAt: new Date(),
    }));
    await Tenants().collection.insertMany(tenants as never[]);
    // Each bulk company has as many trucks as its number, modulo 5.
    const vehicles = companyModels().Vehicle ? companyModels().Vehicle!.collection : mongoose.connection.collection('vehicles');
    await vehicles.insertMany(tenants.flatMap((t, i) => Array.from({ length: i % 5 }, (_, j) => ({ tenantId: t._id, code: `T${i}-${j}`, registrationKey: `T${i}-${j}`, status: 'active' }))));
    const started = Date.now();
    const list = await api().get(p('/tenants')).set(viewer);
    const took = Date.now() - started;
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 203);
    assert.equal(list.body.data.find((c: { slug: string }) => c.slug === 'bulk-13').counts.trucks, 3);
    assert.equal(list.body.data.find((c: { slug: string }) => c.slug === 'bulk-15').counts.trucks, 0);
    assert.ok(took < 3000, `took ${took} ms`);
  });
});
