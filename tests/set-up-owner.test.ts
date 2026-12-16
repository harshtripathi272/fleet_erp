// A transporter's owner sets their company up alone: the platform made it with a name and an owner's account, and
// nobody is there to help. What they're asked, what they're told, and what goes in.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { env } from '../src/config/env.js';
import { runAsTenant } from '../src/core/tenancy/context.js';
import { getMaster } from '../src/core/masters/registry.js';
import { createTenant, startPlatform, tenantBySlug, updateTenant } from '../src/modules/platform/tenants.service.js';
import { api, startDatabase, stopDatabase } from './helpers.js';

env.FILE_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'fleet-files-'));

const PASSWORD = 'Passw0rd!';
const NEW_PASSWORD = 'N3w-passw0rd!';
let made = 0;

describe('An owner sets up a company the platform made', () => {
  let slug: string;
  let id: string;
  let auth: Record<string, string>;
  before(async () => { await startDatabase(); await startPlatform(); });
  after(stopDatabase);
  beforeEach(async () => {
    slug = `mbeya-${made += 1}`;
    id = (await createTenant({ slug, name: 'Mbeya Haulage', ownerEmail: `owner@${slug}.test`, ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    const login = await api().post('/api/v1/auth/login').set('X-Company', slug).send({ email: `owner@${slug}.test`, password: PASSWORD });
    const changed = await api().post('/api/v1/auth/change-password').set('X-Company', slug).set('Authorization', `Bearer ${login.body.data.accessToken}`).send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    auth = { 'X-Company': slug, Authorization: `Bearer ${changed.body.data.accessToken}` };
  });

  const get = async (path: string) => (await api().get(`/api/v1${path}`).set(auth).expect(200)).body.data;
  const answers = (over: Record<string, unknown> = {}) => ({
    format: 1, purpose: 'real', company: { key: slug, legalName: 'Mbeya Haulage Limited' },
    regional: { country: 'TZ', baseCurrency: 'TZS', timezone: 'Africa/Dar_es_Salaam' },
    brand: { files: {} }, owner: { email: `owner@${slug}.test` }, staff: [], connections: [], roles: [], selfSignUp: false,
    data: { sample: 'starter', files: [] }, deploy: { target: 'compose' }, ...over,
  });
  async function setUp(file: Record<string, unknown>) {
    const res = await api().post('/api/v1/setup-kit/apply').set(auth).send({ file }).buffer(true)
      .parse((r, done) => { let text = ''; r.setEncoding('utf8'); r.on('data', (c: string) => { text += c; }); r.on('end', () => done(null, text)); });
    assert.equal(res.status, 200, String(res.body));
    return String(res.body).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  }
  const failed = (lines: Record<string, any>[]) => lines.filter((l) => l.outcome === 'failed' || l.error);
  const inCompany = async <T>(fn: () => Promise<T>) => runAsTenant((await tenantBySlug(slug))!, fn);
  const count = (master: string, filter: Record<string, unknown> = {}) => inCompany(() => getMaster(master)!.model.countDocuments(filter));
  const problems = async (file: Record<string, unknown>) => (await api().post('/api/v1/setup-kit/check').set(auth).send({ file, finish: 'here' }).expect(200)).body.data.problems.map((p: { path: string }) => p.path).sort();

  test('it opens by itself until somebody starts it or finishes it', async () => {
    assert.equal((await get('/setup-kit/status')).untouched, true);
    await api().put('/api/v1/setup-kit/draft').set(auth).send({ file: answers(), step: 'company' }).expect(200);
    const started = await get('/setup-kit/status');
    assert.deepEqual([started.untouched, started.started, started.finished], [false, true, false]);
    assert.equal((await get('/setup-kit/draft')).draft.step, 'company', 'it comes back where it was left');
  });

  test('it is asked only what is its own to choose', async () => {
    const kit = await get('/setup-kit');
    assert.equal(kit.packages, false, 'nothing to deploy');
    assert.equal(kit.canClear, kit.purpose === 'demo');
    assert.deepEqual(kit.locked, []);
    assert.equal(kit.secretPrefix, `MBEYA_${made}_`);
    await updateTenant(id, { locks: { brand: true, regional: true }, allowedAreas: ['trips'] }, { developerEmail: 'test' });
    const held = await get('/setup-kit');
    assert.deepEqual([...held.locked].sort(), ['brand', 'regional']);
    assert.deepEqual(held.allowedAreas, ['trips']);
  });

  test('a name, a country and a currency are enough; the readiness list says the same before and after', async () => {
    const before = await get('/meta/readiness');
    assert.equal(before.needsSetUp, true);
    const step = (r: any, key: string) => r.checks.find((c: { key: string }) => c.key === key);
    assert.deepEqual(['currencies', 'company', 'payment-methods', 'products', 'vehicle-types'].map((k) => step(before, k).setUp), [true, true, true, true, true], 'the set-up brings these');
    assert.ok(!step(before, 'drivers').setUp, 'and the company its own records');

    const lines = await setUp(answers());
    assert.deepEqual(failed(lines), []);
    const after = await get('/meta/readiness');
    assert.equal(after.needsSetUp, false);
    assert.deepEqual(after.missing, ['Places', 'Customers', 'Trucks', 'Drivers']);
    assert.ok(after.checks.every((c: { setUp?: boolean }) => !c.setUp));
    assert.equal((await get('/setup-kit/status')).finished, true);
  });

  test('a company that skips the whole set-up can still add records, and is still told to set up', async () => {
    const made = await api().post('/api/v1/parties').set(auth).send({ code: 'COPPER', name: 'Copper Co', roles: ['customer'] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const ready = await get('/meta/readiness');
    assert.equal(ready.needsSetUp, true);
    assert.ok(!ready.missing.includes('Customers'));
  });

  test('what the platform keeps is left alone, said so, and stops nothing else; the currency is still asked for', async () => {
    await updateTenant(id, { locks: { brand: true, regional: true, areas: true, workspace: true } }, { developerEmail: 'test' });
    assert.deepEqual(await problems(answers({ regional: {} })), ['regional.baseCurrency']);
    const lines = await setUp(answers({ regional: { baseCurrency: 'USD', dateFormat: 'YYYY-MM-DD' }, brand: { accent: '#14406b', files: {} }, areas: ['masters', 'trips'] }));
    assert.deepEqual(failed(lines), []);
    assert.deepEqual(lines.filter((l) => l.outcome === 'skipped').map((l) => l.step).sort(), ['Areas', 'Brand', 'Region']);
    const company = await get('/company');
    assert.ok(company.baseCurrencyId);
    assert.notEqual(company.brand?.accent, '#14406b');
    const ready = await get('/meta/readiness');
    assert.ok(!ready.missing.includes('Company details'), "the region isn't the company's to fill in");
  });

  test("areas its plan doesn't include are left out, and the rest go in", async () => {
    await updateTenant(id, { allowedAreas: ['trips'] }, { developerEmail: 'test' });
    const lines = await setUp(answers({ areas: ['masters', 'trips', 'billing'] }));
    assert.deepEqual(failed(lines), []);
    assert.deepEqual((await get('/company')).modules.filter((m: string) => m === 'trips' || m === 'billing'), ['trips']);
  });

  test("a service's key names become the company's own, the only ones the server reads for it", async () => {
    const lines = await setUp(answers({ connections: [{ kind: 'email', provider: 'resend', name: 'Our mail', code: 'mail', settings: { from: 'hello@mbeya.test' }, secrets: { apiKey: 'CONNECTION_MAIL_API_KEY' }, enabled: true }] }));
    assert.deepEqual(failed(lines), []);
    const saved = await inCompany(() => getMaster('connections')!.model.findOne({ kind: 'email' }).select('+secrets').lean<Record<string, any>>());
    assert.deepEqual(Object.values(saved!.secrets), [`CONNECTION_MBEYA_${made}_MAIL_API_KEY`]);
  });

  const sheet = async (name: string, text: string | Buffer) => { await api().put('/api/v1/setup-kit/draft/file').set(auth).send({ path: `data/${name}`, data: Buffer.from(text).toString('base64') }).expect(200); };
  const look = (master: string, name: string) => api().post('/api/v1/setup-kit/check-sheet').set(auth).send({ master, path: `data/${name}` });

  test('a truck list that names a usual make is good before the lists are in, and goes in after them', async () => {
    const trucks = 'Code,Registration number,Make,Vehicle type,Colour of seats\nT1,T 123 ABC,Scania,Rigid truck,red\n';
    const file = answers({ data: { sample: 'starter', files: [{ master: 'vehicles', file: 'data/trucks.csv' }] } });
    await api().put('/api/v1/setup-kit/draft').set(auth).send({ file, step: 'data' }).expect(200);
    await sheet('trucks.csv', trucks);
    const seen = (await look('vehicles', 'trucks.csv')).body.data;
    assert.deepEqual([seen.rows, seen.ready, seen.problems], [1, 1, []]);
    assert.match(seen.warnings.join(), /Colour of seats/, "a column that isn't read is named");
    assert.deepEqual(failed(await setUp(file)), []);
    assert.equal(await count('vehicles'), 1);
    assert.equal((await look('vehicles', 'trucks.csv')).body.data.exists, 1, 'the same sheet again says they are there');
  });

  test('an Excel file chosen for a CSV is refused in words', async () => {
    await api().put('/api/v1/setup-kit/draft').set(auth).send({ file: answers(), step: 'data' }).expect(200);
    await sheet('trucks.csv', Buffer.from([0x50, 0x4b, 3, 4, 0, 0]));
    const res = await look('vehicles', 'trucks.csv');
    assert.equal(res.status, 422);
    assert.match(res.body.message ?? res.body.error?.message, /Excel file/);
  });

  test('a row that was refused is tried again after it is put right, and what went in is not doubled', async () => {
    const data = { sample: 'starter', files: [{ master: 'vehicles', file: 'data/trucks.csv' }] };
    await api().put('/api/v1/setup-kit/draft').set(auth).send({ file: answers({ data }), step: 'data' }).expect(200);
    await sheet('trucks.csv', 'Code,Registration number,Make,Vehicle type\nT1,T 1,Scania,Rigid truck\nT2,T 2,Nobody,Rigid truck\n');
    const first = await setUp(answers({ data }));
    assert.equal(failed(first).length, 1, JSON.stringify(first));
    const held = await count('vehicles');
    // The make it was missing is added by hand, and the same answers are set up again.
    const added = await api().post(`/api/v1/vehicle-makes`).set(auth).send({ code: 'NOBODY', name: 'Nobody' });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual(failed(await setUp(answers({ data }))), []);
    assert.equal(await count('vehicles'), 2, `from ${held}`);
  });
});
