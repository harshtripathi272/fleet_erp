import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { env } from '../src/config/env.js';
import { hashPassword } from '../src/core/security/password.js';
import { contextFor } from '../src/core/connections/registry.js';
import { providerFor } from '../src/core/connections/index.js';
import { runAsTenant } from '../src/core/tenancy/context.js';
import { using } from '../src/modules/connections/connections.service.js';
import { Developers } from '../src/modules/platform/platform.models.js';
import { createTenant, startPlatform, tenantById } from '../src/modules/platform/tenants.service.js';

/**
 * The platform shares its own keys with its companies (#394): Google's map, Google road routes and address search, and
 * its e-mail server. A new company has them all, the way KB Trucking needed Google's map from its first day; the
 * platform can switch one off for a company, and a company's own connection always comes first.
 */

const PASSWORD = 'Passw0rd!';

async function signIn(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD });
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ currentPassword: PASSWORD, newPassword: 'N3w-passw0rd!' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  return { 'X-Company': company, Authorization: `Bearer ${changed.body.data.accessToken as string}` };
}

describe('shared services', () => {
  let platform: Record<string, string>;
  let kbId: string;
  let otherId: string;
  let kb: Record<string, string>;
  let other: Record<string, string>;
  const saved = { maps: env.GOOGLE_MAPS_BROWSER_KEY, routing: env.GOOGLE_ROUTING_KEY, smtpHost: env.SMTP_HOST, smtpUser: env.SMTP_USER, smtpPass: process.env.SMTP_PASS };

  before(async () => {
    await startDatabase();
    await startPlatform();
    env.GOOGLE_MAPS_BROWSER_KEY = 'AIzaPlatformMapKey0123456789abcdef';
    env.GOOGLE_ROUTING_KEY = 'AIzaPlatformRouteKey0123456789abcd';
    process.env.GOOGLE_ROUTING_KEY = env.GOOGLE_ROUTING_KEY;
    kbId = (await createTenant({ slug: 'kb', name: 'KB Haulage', ownerEmail: 'owner@kb.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    otherId = (await createTenant({ slug: 'other', name: 'Other Freight', ownerEmail: 'owner@other.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    kb = await signIn('kb', 'owner@kb.test');
    other = await signIn('other', 'owner@other.test');
    await Developers().create({ email: 'admin@platform.test', name: 'Admin', role: 'admin', passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
    const login = await api().post('/api/v1/platform/auth/login').send({ email: 'admin@platform.test', password: 'Platform-passw0rd' });
    platform = { Authorization: `Bearer ${login.body.data.token as string}` };
  });
  after(async () => {
    env.GOOGLE_MAPS_BROWSER_KEY = saved.maps;
    env.GOOGLE_ROUTING_KEY = saved.routing;
    delete process.env.GOOGLE_ROUTING_KEY;
    env.SMTP_HOST = saved.smtpHost;
    env.SMTP_USER = saved.smtpUser;
    if (saved.smtpPass === undefined) delete process.env.SMTP_PASS; else process.env.SMTP_PASS = saved.smtpPass;
    await stopDatabase();
  });

  it('a new company has every shared service from the start, and the platform sees which keys it has', async () => {
    const page = (await api().get(`/api/v1/platform/tenants/${kbId}`).set(platform).expect(200)).body.data;
    assert.deepEqual(page.shared, {
      maps: { on: true, platformHasIt: true },
      routing: { on: true, platformHasIt: true },
      email: { on: true, platformHasIt: Boolean(env.SMTP_HOST) },
    });
    assert.deepEqual((await api().get('/api/v1/meta/maps').set(kb).expect(200)).body.data, { google: { key: 'AIzaPlatformMapKey0123456789abcdef' } });
  });

  it("the platform switches Google's map off for one company; the others keep it", async () => {
    await api().patch(`/api/v1/platform/tenants/${otherId}`).set(platform).send({ shared: { maps: false } }).expect(200);
    assert.deepEqual((await api().get('/api/v1/meta/maps').set(other).expect(200)).body.data, { google: null });
    assert.ok((await api().get('/api/v1/meta/maps').set(kb).expect(200)).body.data.google);
    const page = (await api().get(`/api/v1/platform/tenants/${otherId}`).set(platform).expect(200)).body.data;
    assert.equal(page.shared.maps.on, false);
    assert.equal(page.shared.routing.on, true, 'the other services keep their value');
    await api().patch(`/api/v1/platform/tenants/${otherId}`).set(platform).send({ shared: { maps: true } }).expect(200);
    assert.ok((await api().get('/api/v1/meta/maps').set(other).expect(200)).body.data.google);
  });

  it("road routes come from the platform's Google key until it is switched off, then straight lines", async () => {
    const routing = async (id: string) => runAsTenant(await tenantById(id), () => using('routing'));
    const on = await routing(kbId);
    assert.equal(on.via, 'server');
    assert.equal(on.provider.key, 'google');
    await api().patch(`/api/v1/platform/tenants/${kbId}`).set(platform).send({ shared: { routing: false } }).expect(200);
    assert.equal((await routing(kbId)).via, 'simulated');
    await api().patch(`/api/v1/platform/tenants/${kbId}`).set(platform).send({ shared: { routing: true } }).expect(200);
  });

  it("the platform's e-mail server works for every company, not only the first; a company's own connection can't read its password", async () => {
    env.SMTP_HOST = 'smtp.platform.test';
    env.SMTP_USER = 'mailer@platform.test';
    process.env.SMTP_PASS = 'platform-smtp-password';
    const mail = await runAsTenant(await tenantById(kbId), () => using('email'));
    assert.equal(mail.via, 'server');
    const smtp = providerFor('email', 'smtp')!;
    await runAsTenant(await tenantById(kbId), async () => {
      assert.equal(contextFor(smtp, { platform: true, secrets: { password: 'SMTP_PASS' } }).secret('password'), 'platform-smtp-password');
      assert.throws(() => contextFor(smtp, { secrets: { password: 'SMTP_PASS' } }).secret('password'), /not one of this company's server settings/);
    });
    await api().patch(`/api/v1/platform/tenants/${kbId}`).set(platform).send({ shared: { email: false } }).expect(200);
    assert.equal((await runAsTenant(await tenantById(kbId), () => using('email'))).via, 'simulated');
    await api().patch(`/api/v1/platform/tenants/${kbId}`).set(platform).send({ shared: { email: true } }).expect(200);
  });

  it("with the platform's Marichi Talks key, every company's e-mail goes through it, from the platform's sender in the company's own name", async () => {
    env.MARICHI_TALKS_EMAIL_KEY = 'mt-platform-key';
    env.MARICHI_TALKS_EMAIL_FROM = 'Marichi Fleet <receipts@platform.test>';
    process.env.MARICHI_TALKS_EMAIL_KEY = 'mt-platform-key';
    const realFetch = globalThis.fetch;
    const sent: { url: string; auth: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, auth: String((init.headers as Record<string, string>).authorization), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ statusCode: 201, data: { emails: [{ id: 'mt-1', status: 'queued' }] } }), { status: 201, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const mail = await runAsTenant(await tenantById(kbId), () => using('email'));
      assert.equal(mail.via, 'server');
      assert.equal(mail.provider.key, 'marichitalks', 'Marichi Talks comes before SMTP');
      const result = await runAsTenant(await tenantById(kbId), () => mail.capability.send({ to: 'stephen@kb.test', subject: 'Trip money approved', text: 'K 4,500 for KB-0001' }));
      assert.equal(result.providerRef, 'mt-1');
      assert.equal(sent[0]!.url, 'https://api.marichitalks.com/api/email/v1/emails');
      assert.equal(sent[0]!.auth, 'Bearer mt-platform-key');
      assert.deepEqual(sent[0]!.body.from, { email: 'receipts@platform.test', name: 'KB Haulage' });
      assert.equal(sent[0]!.body.template, undefined, 'no template: our own words');
      const content = sent[0]!.body.content as { subject: string; html: string; text: string; preview: string };
      assert.equal(content.subject, 'Trip money approved');
      assert.equal(content.text, 'K 4,500 for KB-0001');
      assert.match(content.html, /K 4,500 for KB-0001/);
      assert.equal(content.preview, 'K 4,500 for KB-0001');
      const page = (await api().get(`/api/v1/platform/tenants/${kbId}`).set(platform).expect(200)).body.data;
      assert.equal(page.shared.email.platformHasIt, true);
    } finally {
      globalThis.fetch = realFetch;
      env.MARICHI_TALKS_EMAIL_KEY = undefined; env.MARICHI_TALKS_EMAIL_FROM = undefined; env.MARICHI_TALKS_EMAIL_TEMPLATE = undefined;
      delete process.env.MARICHI_TALKS_EMAIL_KEY;
    }
  });
});
