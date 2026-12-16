import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { date, regional, setRegional } from '../src/core/format/regional.js';
import { hashPassword } from '../src/core/security/password.js';
import { currentTenant, runAsTenant } from '../src/core/tenancy/context.js';
import { companyModels } from '../src/core/tenancy/model.js';
import { companyLink } from '../src/core/tenancy/settings.js';
import { mayReadSecret, secretEnvName } from '../src/core/connections/registry.js';
import { Developers, Tenants } from '../src/modules/platform/platform.models.js';
import { createTenant, loadTenants, startPlatform, tenantBySlug } from '../src/modules/platform/tenants.service.js';

/**
 * Multi-tenant: one server and one database, many companies, every record marked with its company. A company never
 * sees another's records; a sign-in opens only its own company; developers run every company from the platform
 * dashboard; the records that were there before become the first company's.
 */

const PASSWORD = 'Passw0rd!';
const NEW_PASSWORD = 'N3w-passw0rd!';

/** Signs in to a company as its Owner and replaces the first password, as the app asks. */
async function ownerSession(company: string, email: string, password = PASSWORD) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ currentPassword: password, newPassword: NEW_PASSWORD });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  return { company, token: changed.body.data.accessToken as string };
}
const as = (s: { company: string; token: string }) => ({ 'X-Company': s.company, Authorization: `Bearer ${s.token}` });

describe('multi-tenant: many companies on one server', () => {
  let acme: { company: string; token: string };
  let bravo: { company: string; token: string };
  let developer: string;

  before(async () => {
    await startDatabase();
    // The database that was there before already holds a company: it must come through as the first company.
    await mongoose.connection.db!.collection('companies').insertOne({ legalName: 'Old Haulage Ltd', tradingName: 'Old Haulage', createdAt: new Date(), updatedAt: new Date(), version: 0 });
    await startPlatform();
    await createTenant({ slug: 'acme', name: 'Acme Transport', ownerEmail: 'owner@acme.test', ownerPassword: PASSWORD }, { developerEmail: 'test' });
    await createTenant({ slug: 'bravo', name: 'Bravo Freight', ownerEmail: 'owner@bravo.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'demo', driverPhoneSimulator: true } }, { developerEmail: 'test' });
    acme = await ownerSession('acme', 'owner@acme.test');
    bravo = await ownerSession('bravo', 'owner@bravo.test');
    await Developers().create({ email: 'dev@platform.test', name: 'Dev', passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
    const login = await api().post('/api/v1/platform/auth/login').send({ email: 'dev@platform.test', password: 'Platform-passw0rd' });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    developer = login.body.data.token;
  });
  after(stopDatabase);

  it('the records that were there become the first company\'s, and requests that name no company go to it', async () => {
    const first = (await Tenants().findOne({ isDefault: true }).lean())!;
    assert.equal(first.slug, 'old-haulage');
    assert.equal(first._id, 'default');
    assert.equal((await mongoose.connection.db!.collection('companies').findOne({ legalName: 'Old Haulage Ltd' }))?.tenantId, 'default');
    const brand = await api().get('/api/v1/auth/options');
    assert.equal(brand.status, 200);
    assert.equal(brand.body.data.company, 'Old Haulage');
  });

  it('each company sees only its own records, and every record says whose it is', async () => {
    const acmeT = (await tenantBySlug('acme'))!;

    const made = await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'ACMEMAKE', name: 'Acme Make' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const inAcme = await api().get('/api/v1/vehicle-makes').query({ search: 'ACMEMAKE' }).set(as(acme));
    assert.equal(inAcme.body.data.length, 1);
    const inBravo = await api().get('/api/v1/vehicle-makes').query({ search: 'ACMEMAKE' }).set(as(bravo));
    assert.equal(inBravo.status, 200);
    assert.equal(inBravo.body.data.length, 0);
    // And not by its id either.
    const byId = await api().get(`/api/v1/vehicle-makes/${made.body.data.id}`).set(as(bravo));
    assert.equal(byId.status, 404);
    // Nor by changing it, archiving it or naming another company in the body.
    assert.equal((await api().patch(`/api/v1/vehicle-makes/${made.body.data.id}`).set(as(bravo)).send({ name: 'Taken', version: made.body.data.version })).status, 404);
    // On disk: one record, marked as Acme's.
    const onDisk = await mongoose.connection.db!.collection('vehiclemakes').find({ code: 'ACMEMAKE' }).toArray();
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0]!.tenantId, acmeT.id);
    assert.equal(onDisk[0]!.name, 'Acme Make');
  });

  it('"unique" is within a company: two companies can use the same code, one company can\'t twice', async () => {
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'SAME', name: 'Acme same' })).status, 201);
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(bravo)).send({ code: 'SAME', name: 'Bravo same' })).status, 201);
    assert.equal((await api().post('/api/v1/vehicle-makes').set(as(acme)).send({ code: 'SAME', name: 'Acme again' })).status, 409);
    // Every unique index of every company model is led by the company, except expiring ones, which are one field.
    for (const [name, m] of Object.entries(companyModels())) {
      for (const [fields, options] of m.schema.indexes()) {
        if (options?.expireAfterSeconds !== undefined) continue;
        assert.equal(Object.keys(fields)[0], 'tenantId', `${name} index ${JSON.stringify(fields)}`);
      }
    }
  });

  it('the scope can\'t be stepped around: a given tenantId, a bulk write, an un-run query', async () => {
    const acmeT = (await tenantBySlug('acme'))!;
    const bravoT = (await tenantBySlug('bravo'))!;
    const Make = companyModels().VehicleMake!;
    const planted = await runAsTenant(acmeT, () => Make.create({ code: 'PLANT', name: 'Planted', tenantId: bravoT.id }));
    assert.equal(planted.tenantId, acmeT.id);
    assert.equal(await runAsTenant(bravoT, () => Make.countDocuments({ code: 'PLANT' })), 0);
    await assert.rejects(runAsTenant(bravoT, () => Make.bulkWrite([{ updateOne: { filter: { code: 'PLANT' }, update: { $set: { name: 'x' } } } }])), /not limited to one company/);
    assert.equal((await runAsTenant(acmeT, () => Make.find({ code: 'PLANT' }))).length, 1);
    // The API never shows the scope.
    const listed = await api().get('/api/v1/vehicle-makes').query({ search: 'PLANT' }).set(as(acme));
    assert.equal(listed.body.data[0].tenantId, undefined);
  });

  it('records named by a word (settings, numbering series, data moves) are kept apart per company', async () => {
    const acmeT = (await tenantBySlug('acme'))!;
    const ids = (await mongoose.connection.db!.collection('migrations').find({}).toArray()).map((d) => String(d._id));
    assert.ok(ids.some((id) => !id.includes('|')), 'the first company keeps the plain word');
    assert.ok(ids.some((id) => id.startsWith(`${acmeT.id}|`)), 'another company has the word after its id');
  });

  it('the same e-mail can be a person in two companies, each with their own password', async () => {
    const viewer = async (s: { company: string; token: string }) => (await api().get('/api/v1/roles').query({ search: 'viewer' }).set(as(s))).body.data.find((r: { key: string }) => r.key === 'viewer').id;
    const a = await api().post('/api/v1/users').set(as(acme)).send({ name: 'Sam', email: 'sam@shared.test', password: 'Acme-passw0rd', roleIds: [await viewer(acme)] });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const b = await api().post('/api/v1/users').set(as(bravo)).send({ name: 'Sam', email: 'sam@shared.test', password: 'Bravo-passw0rd', roleIds: [await viewer(bravo)] });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal((await api().post('/api/v1/auth/login').set('X-Company', 'acme').send({ email: 'sam@shared.test', password: 'Bravo-passw0rd' })).status, 401);
    assert.equal((await api().post('/api/v1/auth/login').set('X-Company', 'bravo').send({ email: 'sam@shared.test', password: 'Bravo-passw0rd' })).status, 200);
  });

  it('a sign-in opens only its own company', async () => {
    const crossed = await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'bravo', Authorization: `Bearer ${acme.token}` });
    assert.equal(crossed.status, 401);
    // Nor in the first company, by leaving the company out.
    const noCompany = await api().get('/api/v1/vehicle-makes').set({ Authorization: `Bearer ${acme.token}` });
    assert.equal(noCompany.status, 401);
  });

  it('a link can name the company in its path, for webhooks and links sent out of the app', async () => {
    const res = await api().get('/api/v1/t/acme/vehicle-makes').query({ search: 'ACMEMAKE' }).set({ Authorization: `Bearer ${acme.token}` });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 1);
    await runAsTenant((await tenantBySlug('acme'))!, async () => {
      assert.match(companyLink('#reset=x'), /\?company=acme#reset=x$/);
    });
  });

  it('a company reads only server secrets named for it, never the server\'s own or another company\'s', async () => {
    const acmeT = (await tenantBySlug('acme'))!;
    runAsTenant(acmeT, () => {
      assert.match(secretEnvName('WA', 'accessToken'), /^CONNECTION_ACME_WA_ACCESS_TOKEN$/);
      assert.equal(mayReadSecret('CONNECTION_ACME_WA_ACCESS_TOKEN'), true);
      for (const name of ['SMTP_PASS', 'RATE_FEED_API_KEY', 'MESSAGING_TWILIO', 'CONNECTION_BRAVO_WA_ACCESS_TOKEN', 'CONNECTION_WA_ACCESS_TOKEN', 'JWT_SECRET']) assert.equal(mayReadSecret(name), false, name);
    });
    // The first company keeps the names it always had.
    assert.equal(mayReadSecret('SMTP_PASS'), true);
    assert.equal(secretEnvName('WA', 'accessToken'), 'CONNECTION_WA_ACCESS_TOKEN');
  });

  it('the company code is read whatever the letter case of the address', async () => {
    const res = await api().get('/API/V1/T/ACME/vehicle-makes').query({ search: 'ACMEMAKE' }).set({ Authorization: `Bearer ${acme.token}` });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 1);
    assert.equal((await api().get('/API/v1/vehicle-makes').set({ Authorization: `Bearer ${acme.token}` })).status, 401);
  });

  it('an unknown company code is refused plainly', async () => {
    const res = await api().post('/api/v1/auth/login').set('X-Company', 'nobody').send({ email: 'owner@acme.test', password: NEW_PASSWORD });
    assert.equal(res.status, 404);
    assert.match(res.body.error.message, /No company has the code "nobody"/);
  });

  it('each company keeps its own settings: kind of copy, simulator and regional formats', async () => {
    const acmeT = (await tenantBySlug('acme'))!;
    const bravoT = (await tenantBySlug('bravo'))!;
    const meA = await api().get('/api/v1/auth/me').set(as(acme));
    const meB = await api().get('/api/v1/auth/me').set(as(bravo));
    assert.equal(meA.body.data.simulators, false);
    assert.equal(meB.body.data.simulators, true);
    runAsTenant(acmeT, () => setRegional({ dateFormat: 'YYYY-MM-DD' }));
    runAsTenant(bravoT, () => setRegional({ dateFormat: 'DD/MM/YYYY' }));
    const day = new Date('2026-12-10T10:00:00Z');
    assert.equal(runAsTenant(acmeT, () => date(day)), '2026-12-10');
    assert.equal(runAsTenant(bravoT, () => date(day)), '10/12/2026');
    assert.equal(runAsTenant(acmeT, () => regional().dateFormat), 'YYYY-MM-DD');
  });

  it('the platform dashboard sees every company, and is closed to company sign-ins', async () => {
    const list = await api().get('/api/v1/platform/tenants').set('Authorization', `Bearer ${developer}`);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const slugs = list.body.data.map((t: { slug: string }) => t.slug).sort();
    assert.deepEqual(slugs, ['acme', 'bravo', 'old-haulage']);
    const acmeRow = list.body.data.find((t: { slug: string }) => t.slug === 'acme');
    assert.ok(acmeRow.counts.users >= 2);
    assert.equal(acmeRow.settings.copyPurpose, 'trial');
    // A company's Owner can't use the platform, and a developer's token opens no company.
    assert.equal((await api().get('/api/v1/platform/tenants').set('Authorization', `Bearer ${acme.token}`)).status, 401);
    assert.equal((await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'acme', Authorization: `Bearer ${developer}` })).status, 401);
  });

  it('a developer makes a company with its Owner, who must choose a password at first sign-in', async () => {
    const res = await api().post('/api/v1/platform/tenants').set('Authorization', `Bearer ${developer}`)
      .send({ slug: 'charlie', name: 'Charlie Logistics', ownerEmail: 'owner@charlie.test' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body.data.owner.password, 'a first password is made and shown once');
    const login = await api().post('/api/v1/auth/login').set('X-Company', 'charlie').send({ email: 'owner@charlie.test', password: res.body.data.owner.password });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.user.mustChangePassword, true);
    // The web app sends the code in the path; the first password is replaced there too.
    const changed = await api().post('/api/v1/t/charlie/auth/change-password').set('Authorization', `Bearer ${login.body.data.accessToken}`)
      .send({ currentPassword: res.body.data.owner.password, newPassword: NEW_PASSWORD });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await api().get('/api/v1/t/charlie/vehicle-makes').set('Authorization', `Bearer ${changed.body.data.accessToken}`)).status, 200);
    // The same code twice is refused, and so are codes kept for the app.
    assert.equal((await api().post('/api/v1/platform/tenants').set('Authorization', `Bearer ${developer}`).send({ slug: 'charlie', name: 'Again', ownerEmail: 'x@y.test' })).status, 409);
    assert.equal((await api().post('/api/v1/platform/tenants').set('Authorization', `Bearer ${developer}`).send({ slug: 'platform', name: 'No', ownerEmail: 'x@y.test' })).status, 422);
    // The simulator is never on a live company.
    const live = await api().post('/api/v1/platform/tenants').set('Authorization', `Bearer ${developer}`)
      .send({ slug: 'delta', name: 'Delta', ownerEmail: 'o@delta.test', settings: { copyPurpose: 'production', driverPhoneSimulator: true } });
    assert.equal(live.status, 422);
  });

  it('a suspended company is closed, and opens again when resumed', async () => {
    const id = (await tenantBySlug('acme'))!.id;
    const suspend = await api().post(`/api/v1/platform/tenants/${id}/suspend`).set('Authorization', `Bearer ${developer}`).send({ reason: 'Unpaid' });
    assert.equal(suspend.status, 200);
    const closed = await api().get('/api/v1/vehicle-makes').set(as(acme));
    assert.equal(closed.status, 403);
    assert.match(closed.body.error.message, /suspended/);
    await api().post(`/api/v1/platform/tenants/${id}/resume`).set('Authorization', `Bearer ${developer}`).send({});
    assert.equal((await api().get('/api/v1/vehicle-makes').set(as(acme))).status, 200);
  });

  it('a developer can open a company as its Owner for support, and the company\'s own log says so', async () => {
    const id = (await tenantBySlug('bravo'))!.id;
    const res = await api().post(`/api/v1/platform/tenants/${id}/support-session`).set('Authorization', `Bearer ${developer}`).send({ reason: 'Checking the trucks list' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.company, 'bravo');
    const token = res.body.data.accessToken;
    assert.equal((await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'bravo', Authorization: `Bearer ${token}` })).status, 200);
    assert.equal((await api().get('/api/v1/vehicle-makes').set({ 'X-Company': 'acme', Authorization: `Bearer ${token}` })).status, 401);
    const logs = await api().get('/api/v1/audit-logs').set(as(bravo));
    assert.ok(logs.body.data.some((l: { summary?: string }) => /platform developer dev@platform\.test/.test(l.summary ?? '')), JSON.stringify(logs.body.data.slice(0, 3)));
  });

  it('deleting a company takes every one of its records, only once suspended and confirmed, and never the first company', async () => {
    const charlie = (await tenantBySlug('charlie'))!;
    const auth = { Authorization: `Bearer ${developer}` };
    assert.equal((await api().post(`/api/v1/platform/tenants/${charlie.id}/delete`).set(auth).send({ confirm: 'charlie' })).status, 409);
    await api().post(`/api/v1/platform/tenants/${charlie.id}/suspend`).set(auth).send({});
    assert.equal((await api().post(`/api/v1/platform/tenants/${charlie.id}/delete`).set(auth).send({ confirm: 'wrong' })).status, 422);
    assert.equal((await api().post(`/api/v1/platform/tenants/${charlie.id}/delete`).set(auth).send({ confirm: 'charlie' })).status, 200);
    for (const m of Object.values(companyModels())) assert.equal(await m.collection.countDocuments({ tenantId: charlie.id }), 0, m.modelName);
    assert.equal(await tenantBySlug('charlie'), null);
    const first = (await Tenants().findOne({ isDefault: true }).lean())!;
    assert.equal((await api().post(`/api/v1/platform/tenants/${String(first._id)}/delete`).set(auth).send({ confirm: first.slug })).status, 403);
  });

  it('work with no company chosen still runs as the first company, as a single-company server always has', async () => {
    await loadTenants();
    assert.equal(currentTenant().slug, 'old-haulage');
  });
});
