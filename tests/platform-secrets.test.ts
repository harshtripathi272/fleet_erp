import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { registerProvider, serverSecret, type FileStore } from '../src/core/connections/index.js';
import { setFileStore } from '../src/core/storage/index.js';
import { runAsTenant } from '../src/core/tenancy/context.js';
import { hashPassword } from '../src/core/security/password.js';
import { StoredFile } from '../src/modules/files/file.model.js';
import { DataUpload } from '../src/modules/meta/companyData/models.js';
import { ConnectionSecrets, Developers, PlatformLog } from '../src/modules/platform/platform.models.js';
import { loadSecrets } from '../src/modules/platform/secrets.service.js';
import { createTenant, startPlatform, tenantById } from '../src/modules/platform/tenants.service.js';

/**
 * A company moving its WhatsApp and tracker keys off the server's settings: a platform admin pastes each key on the
 * dashboard. It is sealed with the server's own key, works at once, and is never shown again: not in any answer, the
 * log, the database as written, the company's export. Until the server has its key, saving is off and says why.
 * Server settings of the old kind keep working. And when the company is deleted, its uploaded files go with it.
 */

const PASSWORD = 'Passw0rd!';
const TOKEN = 'tok-live-7a3f9c2e81';
const p = (path: string) => `/api/v1/platform${path}`;

registerProvider({
  kind: 'gps', key: 'vault-tracker', label: 'Vault tracker', description: 'Only in tests.',
  fields: z.strictObject({}),
  secrets: [{ key: 'token', label: 'API token', required: true }],
  test: async (ctx) => {
    const token = ctx.secret('token')!;
    if (token !== TOKEN && token !== 'env-token-1234') throw new Error(`The service refused the token ${token}`);
    return { ok: true, message: 'Reached the tracker service' };
  },
  open: () => ({ positions: async () => [] }),
});

const memory = new Map<string, Buffer>();
const memoryStore: FileStore = {
  async put(key, body) { memory.set(key, body); },
  async open() { throw new Error('not needed'); },
  async remove(key) { memory.delete(key); },
};

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
  const login = await api().post(p('/auth/login')).send({ email, password: 'Platform-passw0rd' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}

async function owner(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD });
  await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`).send({ currentPassword: PASSWORD, newPassword: 'Better-passw0rd' }).expect(200);
  const again = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: 'Better-passw0rd' });
  return { 'X-Company': company, Authorization: `Bearer ${again.body.data.accessToken}` };
}

describe('connection secrets entered on the dashboard', () => {
  let admin: Record<string, string>;
  let support: Record<string, string>;
  let acme: Record<string, string>;
  let acmeId: string;
  let trk: string;
  const key = randomBytes(32).toString('hex');
  const secretUrl = (connection: string, name = 'token') => p(`/tenants/${acmeId}/connections/${connection}/secrets/${name}`);
  const connections = async () => (await api().get(p(`/tenants/${acmeId}/connections`)).set(admin).expect(200)).body.data;
  const acmeSecret = async (name: string) => runAsTenant(await tenantById(acmeId), () => serverSecret(name));

  before(async () => {
    delete process.env.PLATFORM_SECRETS_KEY;
    await startDatabase();
    await startPlatform();
    acmeId = (await createTenant({ slug: 'acme', name: 'Acme Haulage', ownerEmail: 'owner@acme.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'trial' } }, { developerEmail: 'test' })).tenant.id;
    await createTenant({ slug: 'beta', name: 'Beta Freight', ownerEmail: 'owner@beta.test', ownerPassword: PASSWORD, settings: { copyPurpose: 'trial' } }, { developerEmail: 'test' });
    acme = await owner('acme', 'owner@acme.test');
    admin = await developer('admin@platform.test', 'admin');
    support = await developer('support@platform.test', 'support');
    const made = await api().post('/api/v1/connections').set(acme).send({ code: 'TRK', name: 'Trackers', kind: 'gps', provider: 'vault-tracker' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    trk = made.body.data.id;
    assert.equal(made.body.data.secrets.token, 'CONNECTION_ACME_TRK_TOKEN');
  });
  after(async () => { delete process.env.PLATFORM_SECRETS_KEY; await stopDatabase(); });

  it('is off, saying what to set, until the server has its key', async () => {
    const data = await connections();
    assert.equal(data.vault.ready, false);
    assert.match(data.vault.message, /PLATFORM_SECRETS_KEY/);
    const refused = await api().put(secretUrl(trk)).set(admin).send({ secret: TOKEN });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /PLATFORM_SECRETS_KEY/);
    process.env.PLATFORM_SECRETS_KEY = 'too-short';
    assert.match((await connections()).vault.message, /32 bytes/);
  });

  it('a platform admin saves one; support can\'t; the value is never given back', async () => {
    process.env.PLATFORM_SECRETS_KEY = key;
    assert.equal((await connections()).vault.ready, true);
    assert.equal((await api().put(secretUrl(trk)).set(support).send({ secret: TOKEN })).status, 403);
    assert.equal((await api().put(secretUrl(trk)).set(admin).send({ secret: '' })).status, 422);
    const saved = await api().put(secretUrl(trk)).set(admin).send({ secret: TOKEN });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.ok(!JSON.stringify(saved.body).includes(TOKEN));

    const data = await connections();
    const row = data.connections.find((c: { id: string }) => c.id === trk);
    assert.deepEqual(row.secretsSet, { token: true });
    assert.equal(data.saved[0].usable, true);
    assert.equal(data.saved[0].setBy, 'admin@platform.test');
    assert.ok(!JSON.stringify(data).includes(TOKEN));
    // The company's own screen sees it set, never what it is.
    const own = (await api().get(`/api/v1/connections/${trk}`).set(acme).expect(200)).body.data;
    assert.equal(own.secretsSet.token, true);
    assert.ok(!JSON.stringify(own).includes(TOKEN));
  });

  it('is kept sealed, in no log or export, and works at once', async () => {
    const stored = await ConnectionSecrets().findOne({ tenantId: acmeId }).lean();
    assert.ok(stored);
    assert.ok(!JSON.stringify(stored).includes(TOKEN), 'not readable from the database');
    const log = await PlatformLog().find({ tenantId: acmeId, action: 'secret' }).lean();
    assert.equal(log.length, 1);
    assert.match(log[0]!.summary, /Saved API token for the connection Trackers/);
    assert.ok(!JSON.stringify(log).includes(TOKEN));
    const file = await api().get(p(`/tenants/${acmeId}/export/configuration`)).set(admin).expect(200);
    assert.ok(!JSON.stringify(file.body).includes(TOKEN), 'not in the company file');

    const tested = await api().post(p(`/tenants/${acmeId}/connections/${trk}/test`)).set(admin).send({});
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.equal(tested.body.data.ok, true);
    assert.equal(await acmeSecret('CONNECTION_ACME_TRK_TOKEN'), TOKEN);
  });

  it('can\'t be read by another company, or moved to another secret in the database', async () => {
    const betaId = (await api().get(p('/tenants')).set(admin)).body.data.find((t: { slug: string }) => t.slug === 'beta').id;
    assert.equal(runAsTenant(await tenantById(betaId), () => serverSecret('CONNECTION_ACME_TRK_TOKEN')), undefined);
    const copy = await ConnectionSecrets().findOne({ tenantId: acmeId }).lean();
    await ConnectionSecrets().create({ ...copy, _id: undefined, name: 'CONNECTION_ACME_OTHER_TOKEN' });
    await loadSecrets();
    assert.equal(await acmeSecret('CONNECTION_ACME_OTHER_TOKEN'), undefined, 'sealed to its own name');
    await ConnectionSecrets().deleteOne({ name: 'CONNECTION_ACME_OTHER_TOKEN' });
    await loadSecrets();
  });

  it('a wrong secret\'s error never shows it', async () => {
    await api().put(secretUrl(trk)).set(admin).send({ secret: 'wrong-token-55555' }).expect(200);
    const tested = (await api().post(p(`/tenants/${acmeId}/connections/${trk}/test`)).set(admin).send({})).body.data;
    assert.equal(tested.ok, false);
    assert.ok(!JSON.stringify(tested).includes('wrong-token-55555'), tested.note);
    const own = (await api().get(`/api/v1/connections/${trk}`).set(acme)).body.data;
    assert.ok(!JSON.stringify(own).includes('wrong-token-55555'));
    await api().put(secretUrl(trk)).set(admin).send({ secret: TOKEN }).expect(200);
  });

  it('server settings keep working; a saved one comes first, and removing it goes back to the server\'s', async () => {
    process.env.CONNECTION_ACME_ENV_TOKEN = 'env-token-1234';
    const env = (await api().post('/api/v1/connections').set(acme).send({ code: 'ENV', name: 'From the server', kind: 'gps', provider: 'vault-tracker' }).expect(201)).body.data;
    assert.equal(env.secretsSet.token, true);
    assert.equal((await api().post(p(`/tenants/${acmeId}/connections/${env.id}/test`)).set(admin).send({})).body.data.ok, true);

    process.env.CONNECTION_ACME_TRK_TOKEN = 'env-token-1234';
    assert.equal(await acmeSecret('CONNECTION_ACME_TRK_TOKEN'), TOKEN, 'the saved one first');
    assert.equal((await api().delete(secretUrl(trk)).set(support)).status, 403);
    await api().delete(secretUrl(trk)).set(admin).expect(200);
    assert.equal(await acmeSecret('CONNECTION_ACME_TRK_TOKEN'), 'env-token-1234');
    assert.equal((await api().delete(secretUrl(trk)).set(admin)).status, 404);
    delete process.env.CONNECTION_ACME_TRK_TOKEN;
    delete process.env.CONNECTION_ACME_ENV_TOKEN;
  });

  it('a changed key: what was saved under the old one must be entered again', async () => {
    await api().put(secretUrl(trk)).set(admin).send({ secret: TOKEN }).expect(200);
    process.env.PLATFORM_SECRETS_KEY = randomBytes(32).toString('base64');
    assert.equal(await acmeSecret('CONNECTION_ACME_TRK_TOKEN'), undefined);
    const data = await connections();
    assert.equal(data.saved[0].usable, false);
    assert.deepEqual(data.connections.find((c: { id: string }) => c.id === trk).secretsSet, { token: false });
    process.env.PLATFORM_SECRETS_KEY = key;
  });

  it('only a company\'s own connection secrets: never one of the server\'s settings', async () => {
    const odd = await api().post('/api/v1/connections').set(acme).send({ code: 'ODD', name: 'Odd', kind: 'gps', provider: 'vault-tracker', secrets: { token: 'RATE_FEED_API_KEY' } });
    assert.equal(odd.status, 201, JSON.stringify(odd.body));
    const refused = await api().put(secretUrl(odd.body.data.id)).set(admin).send({ secret: 'x-1234567' });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error.message, /server's own settings/);
    assert.equal((await api().put(secretUrl(trk, 'nothing')).set(admin).send({ secret: 'x' })).status, 422);
  });

  it('deleting a company removes its uploaded files from storage, and its saved secrets', async () => {
    setFileStore(memoryStore);
    const tenant = await tenantById(acmeId);
    await runAsTenant(tenant, async () => {
      for (const name of ['a.pdf', 'b.jpg']) {
        const fileKey = `${acmeId}/2026-12/${name}`;
        await memoryStore.put(fileKey, Buffer.from(name), 'application/pdf');
        await StoredFile.create({ name, mime: 'application/pdf', size: 5, sha256: 'x', key: fileKey, uploadedBy: new Types.ObjectId(), at: new Date() });
      }
      // A company data file it sent is kept apart from its uploads, and goes too.
      await memoryStore.put(`${acmeId}/2026-12/data.xlsx`, Buffer.from('x'), 'application/zip');
      await DataUpload.create({ name: 'data.xlsx', size: 1, key: `${acmeId}/2026-12/data.xlsx`, status: 'checked', byName: 'Owner', sheets: [], warnings: [], beatAt: new Date() });
    });
    memory.set('someone-else/2026-12/c.pdf', Buffer.from('c'));
    await api().post(p(`/tenants/${acmeId}/suspend`)).set(admin).send({}).expect(200);
    const deleted = await api().post(p(`/tenants/${acmeId}/delete`)).set(admin).send({ confirm: 'acme' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deleted.body.data.files, { total: 3, removed: 3, failed: [] });
    assert.deepEqual([...memory.keys()], ['someone-else/2026-12/c.pdf'], 'only its own files');
    assert.equal(await ConnectionSecrets().countDocuments({ tenantId: acmeId }), 0);
    const log = await PlatformLog().findOne({ tenantId: acmeId, action: 'delete' }).lean();
    assert.match(log!.summary, /3 uploaded files/);
  });
});
