import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { create } from '../src/core/masters/service.js';
import { getMaster } from '../src/core/masters/registry.js';
import type { Plain } from '../src/core/masters/types.js';
import { hashPassword } from '../src/core/security/password.js';
import { runAsTenant } from '../src/core/tenancy/context.js';
import { Role } from '../src/modules/roles/role.model.js';
import { User } from '../src/modules/users/user.model.js';
import { Developers, PlatformLog } from '../src/modules/platform/platform.models.js';
import { createTenant, startPlatform, tenantById } from '../src/modules/platform/tenants.service.js';

/**
 * Model companies and changes to several companies at once, as Lakshya hands out trials: a fuel tanker company is
 * set up once (areas, no settlement stage, its own words, a dispatcher role, approval policies, document types, its
 * own message wording, own fields) and marked as the model; each new tanker trial starts from it with none of its
 * trucks, trips or people. Then a plan change, a limit and one setting go to many trials at once, with a preview,
 * and a company that can't take the change says why while the others change.
 */

const PASSWORD = 'Passw0rd!';
const p = (path: string) => `/api/v1/platform${path}`;

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post(p('/auth/login')).send({ email, password: 'Platform-passw0rd' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}

const make = (master: string, input: Plain) => create(getMaster(master)!, input, {});

describe('model companies', () => {
  let admin: Record<string, string>;
  let viewer: Record<string, string>;
  let support: Record<string, string>;
  let modelId: string;

  before(async () => {
    await startDatabase();
    await startPlatform();
    admin = await developer('admin@platform.test', 'admin');
    viewer = await developer('viewer@platform.test', 'viewer');
    support = await developer('support@platform.test', 'support');
    const model = await createTenant({ slug: 'tanker-model', name: 'Tanker model', ownerEmail: 'owner@model.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'demo' } }, { developerEmail: 'test' });
    modelId = model.tenant.id;
    const tenant = await tenantById(modelId);
    await runAsTenant(tenant, async () => {
      const zmw = await make('currencies', { code: 'ZMW', name: 'Zambian kwacha', minorUnits: 2 });
      const dispatcher = await make('roles', { key: 'dispatcher', name: 'Dispatcher', permissions: [{ resource: 'trips', actions: ['read', 'update'] }] });
      const finance = await Role.findOne({ key: 'finance' }).lean();
      const owner = await User.findOne({ email: 'owner@model.test' }).lean();
      await make('approval-policies', { code: 'FUEL', name: 'Fuel above budget', subject: 'fuel_request', currencyId: zmw.id, levels: [{ level: 1, minAmountMinor: 0, approverRoleId: String(finance!._id) }, { level: 2, minAmountMinor: 500_000, approverRoleId: dispatcher.id }] });
      // Approved by a named person: people are never copied, so this one can't travel.
      await make('approval-policies', { code: 'CASH', name: 'Cash by the Owner', subject: 'cash_advance', currencyId: zmw.id, levels: [{ level: 1, minAmountMinor: 0, approverUserId: String(owner!._id) }] });
      await make('document-types', { code: 'HAZMAT', name: 'Hazardous goods permit', appliesTo: 'vehicle', hasExpiryDate: true, verifiedByRoleId: dispatcher.id });
      await make('vehicle-makes', { code: 'SCANIA', name: 'Scania' });
    });
    // The model's own way of working: no settlement, a load is a "tanker run", fewer areas.
    const settings = (await api().get(p(`/tenants/${modelId}/settings`)).set(admin)).body.data.company;
    const saved = await api().put(p(`/tenants/${modelId}/settings/company`)).set(admin).send({
      version: settings.version, stages: { settle: { off: true } }, vocabulary: { trip: { singular: 'Tanker run', plural: 'Tanker runs' } },
      modules: ['trips', 'finance', 'tracking'], operations: { averageSpeedKmh: 50 },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  });
  after(stopDatabase);

  it('only an admin marks a company as a model, with a line on what it suits, and it shows in the list', async () => {
    assert.equal((await api().put(p(`/tenants/${modelId}/model`)).set(viewer).send({ description: 'Fuel tankers' })).status, 403);
    assert.equal((await api().put(p(`/tenants/${modelId}/model`)).set(support).send({ description: 'Fuel tankers' })).status, 403);
    assert.equal((await api().put(p(`/tenants/${modelId}/model`)).set(admin).send({ description: '' })).status, 422);
    const res = await api().put(p(`/tenants/${modelId}/model`)).set(admin).send({ description: 'Fuel tankers, Lusaka to Dar, no driver settlement' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const list = (await api().get(p('/tenants')).set(viewer)).body.data as { id: string; model: { description: string } | null }[];
    assert.equal(list.find((c) => c.id === modelId)?.model?.description, 'Fuel tankers, Lusaka to Dar, no driver settlement');
    const entry = await PlatformLog().findOne({ action: 'model', tenantId: modelId }).lean();
    assert.equal(entry?.developerEmail, 'admin@platform.test');
  });

  it('shows what starting from the model would copy, and what never travels', async () => {
    const res = await api().get(p(`/tenants/${modelId}/model`)).set(viewer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const parts = Object.fromEntries((res.body.data.parts as { key: string; items: string[]; onByDefault: boolean }[]).map((x) => [x.key, x]));
    assert.deepEqual(parts.areas!.items, ['Trips and nominations', 'Money', 'Tracking']);
    assert.ok(parts.workflow!.items.includes('Settlement stage off'), JSON.stringify(parts.workflow));
    assert.ok(parts.workflow!.items.some((i) => /Trip is called Tanker run/.test(i)), JSON.stringify(parts.workflow));
    assert.ok(parts.roles!.items.includes('Dispatcher'));
    assert.deepEqual(parts.approvals!.items, ['Cash by the Owner', 'Fuel above budget']);
    assert.ok(parts.documents!.items.includes('Hazardous goods permit'));
    assert.equal(parts.brand!.onByDefault, false);
    assert.ok((res.body.data.never as string[]).some((n) => /People/.test(n)));
  });

  it('a new trial starts from the model: its set-up, never its records or people; what could not travel says why', async () => {
    const res = await api().post(p('/tenants')).set(admin).send({ slug: 'tanker-two', name: 'Second Tanker Ltd', ownerEmail: 'owner@two.test', ownerPassword: PASSWORD, templateFrom: modelId });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const copied = res.body.data.copied as { step: string; outcome: string; detail?: string }[];
    const approvals = copied.find((c) => c.step === 'Approval policies');
    assert.match(approvals?.detail ?? '', /1 added/);
    assert.match(approvals?.detail ?? '', /Cash by the Owner \(it names a person/);
    const id = res.body.data.tenant.id;
    const tenant = await tenantById(id);
    await runAsTenant(tenant, async () => {
      const policy = await getMaster('approval-policies')!.model.findOne({ code: 'FUEL' }).lean<Plain>();
      assert.ok(policy, 'the fuel policy travelled');
      const dispatcher = await Role.findOne({ key: 'dispatcher' }).lean();
      const finance = await Role.findOne({ key: 'finance' }).lean();
      const levels = policy!.levels as { approverRoleId: unknown }[];
      // Its links point at the new company's own roles and currency, never the model's.
      assert.equal(String(levels[0]!.approverRoleId), String(finance!._id));
      assert.equal(String(levels[1]!.approverRoleId), String(dispatcher!._id));
      const zmw = await getMaster('currencies')!.model.findOne({ code: 'ZMW' }).lean<Plain>();
      assert.equal(String(policy!.currencyId), String(zmw!._id));
      assert.equal(String(policy!.tenantId), id);
      const doc = await getMaster('document-types')!.model.findOne({ code: 'HAZMAT' }).lean<Plain>();
      assert.equal(String(doc!.verifiedByRoleId), String(dispatcher!._id));
      // Records and people stay with the model.
      assert.equal(await getMaster('vehicle-makes')!.model.countDocuments({ code: 'SCANIA' }), 0);
      assert.deepEqual((await User.find().select('email').lean()).map((u) => u.email), ['owner@two.test']);
      assert.equal(await getMaster('approval-policies')!.model.countDocuments({ code: 'CASH' }), 0);
    });
    const settings = (await api().get(p(`/tenants/${id}/settings`)).set(admin)).body.data;
    assert.deepEqual(settings.company.modules, ['trips', 'finance', 'tracking']);
    assert.equal(settings.company.operations.averageSpeedKmh, 50);
    assert.equal(settings.company.vocabulary.trip.singular, 'Tanker run');
    assert.equal(settings.company.stages.settle.off, true);
    // Its own name, not the model's; the model's brand only when asked for.
    assert.equal(settings.company.legalName, 'Second Tanker Ltd');
  });

  it('copying again brings records in line instead of doubling them', async () => {
    const second = (await api().get(p('/tenants')).set(admin)).body.data.find((c: { slug: string }) => c.slug === 'tanker-two');
    const res = await api().post(p(`/tenants/${second.id}/copy`)).set(admin).send({ from: modelId, parts: ['approvals', 'documents'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await runAsTenant(await tenantById(second.id), async () => {
      assert.equal(await getMaster('approval-policies')!.model.countDocuments({ code: 'FUEL' }), 1);
      assert.equal(await getMaster('document-types')!.model.countDocuments({ code: 'HAZMAT' }), 1);
    });
  });
});

describe('changes to several companies at once', () => {
  let admin: Record<string, string>;
  let support: Record<string, string>;
  const ids: Record<string, string> = {};

  before(async () => {
    await startDatabase();
    await startPlatform();
    admin = await developer('admin@platform.test', 'admin');
    support = await developer('support@platform.test', 'support');
    for (const slug of ['alpha', 'bravo', 'charlie']) {
      ids[slug] = (await createTenant({ slug, name: `${slug[0]!.toUpperCase()}${slug.slice(1)} Transport`, ownerEmail: `owner@${slug}.test`, ownerPassword: PASSWORD, settings: { copyPurpose: 'trial' } }, { developerEmail: 'test' })).tenant.id;
    }
    // Charlie's plan doesn't include tracking.
    await api().patch(p(`/tenants/${ids.charlie}`)).set(admin).send({ allowedAreas: ['trips', 'finance'] }).expect(200);
    await api().patch(p(`/tenants/${ids.alpha}`)).set(admin).send({ limits: { vehicles: 5 } }).expect(200);
  });
  after(stopDatabase);

  it('needs an admin', async () => {
    const body = { ids: [ids.alpha], change: { kind: 'plan', plan: 'Basic' } };
    assert.equal((await api().post(p('/bulk/preview')).set(support).send(body)).status, 403);
    assert.equal((await api().post(p('/bulk/apply')).set(support).send(body)).status, 403);
  });

  it('a limit: the preview says what changes in each, and nothing is changed until applied', async () => {
    const body = { ids: [ids.alpha, ids.bravo], change: { kind: 'limits', limits: { vehicles: 10 } } };
    const preview = await api().post(p('/bulk/preview')).set(admin).send(body);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const rows = Object.fromEntries((preview.body.data as { slug: string; changes: { path: string; from: unknown; to: unknown }[] }[]).map((r) => [r.slug, r.changes]));
    assert.deepEqual(rows.alpha, [{ path: 'limits.vehicles', from: 5, to: 10 }]);
    assert.deepEqual(rows.bravo, [{ path: 'limits.vehicles', from: null, to: 10 }]);
    assert.equal((await tenantById(ids.alpha!)).limits?.vehicles, 5);
    const applied = await api().post(p('/bulk/apply')).set(admin).send(body);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.ok((applied.body.data as { ok: boolean }[]).every((r) => r.ok));
    assert.equal((await tenantById(ids.alpha!)).limits?.vehicles, 10);
    assert.equal((await tenantById(ids.bravo!)).limits?.vehicles, 10);
    const logged = await PlatformLog().find({ action: 'update', developerEmail: 'admin@platform.test', tenantId: ids.bravo }).lean();
    assert.ok(logged.some((l) => l.changes?.some((c) => c.path === 'limits.vehicles' && c.to === 10)), JSON.stringify(logged));
  });

  it('one setting on every trial: a company that can\'t take it says why, the others change', async () => {
    const body = { ids: [ids.alpha, ids.bravo, ids.charlie], change: { kind: 'setting', path: 'areas.tracking', value: true } };
    const preview = (await api().post(p('/bulk/preview')).set(admin).send(body)).body.data as { slug: string; problem: string | null }[];
    assert.match(preview.find((r) => r.slug === 'charlie')!.problem ?? '', /doesn't include Tracking/);
    // Switch tracking off first on Alpha and Bravo, then back on everywhere.
    await api().post(p('/bulk/apply')).set(admin).send({ ...body, ids: [ids.alpha, ids.bravo], change: { ...body.change, value: false } }).expect(200);
    const applied = (await api().post(p('/bulk/apply')).set(admin).send(body)).body.data as { slug: string; ok: boolean; changed: boolean; error?: string }[];
    const by = Object.fromEntries(applied.map((r) => [r.slug, r]));
    assert.equal(by.alpha!.ok && by.alpha!.changed, true);
    assert.equal(by.bravo!.ok && by.bravo!.changed, true);
    assert.equal(by.charlie!.ok, false);
    assert.match(by.charlie!.error ?? '', /doesn't include Tracking/);
    const summary = await PlatformLog().findOne({ action: 'bulk' }).sort({ at: -1 }).lean();
    assert.match(summary?.summary ?? '', /2 changed, 0 already so, 1 failed \(charlie/);
  });

  it('a wrong value or a setting that is the company\'s own is refused before anything changes', async () => {
    const wrong = (await api().post(p('/bulk/preview')).set(admin).send({ ids: [ids.alpha], change: { kind: 'setting', path: 'operations.averageSpeedKmh', value: 400 } })).body.data;
    assert.match(wrong[0].problem, /At most 120/);
    const own = await api().post(p('/bulk/preview')).set(admin).send({ ids: [ids.alpha], change: { kind: 'setting', path: 'legalName', value: 'Same Name Ltd' } });
    assert.equal(own.status, 422);
    const speed = (await api().post(p('/bulk/apply')).set(admin).send({ ids: [ids.alpha, ids.bravo], change: { kind: 'setting', path: 'operations.averageSpeedKmh', value: 55 } })).body.data as { ok: boolean; changes: { from: unknown; to: unknown }[] }[];
    assert.deepEqual(speed.map((r) => [r.ok, r.changes[0]?.to]), [[true, 55], [true, 55]]);
  });
});
