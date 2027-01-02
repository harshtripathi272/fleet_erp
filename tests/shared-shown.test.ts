import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { env } from '../src/config/env.js';
import { hashPassword } from '../src/core/security/password.js';
import { Developers } from '../src/modules/platform/platform.models.js';
import { createTenant, startPlatform } from '../src/modules/platform/tenants.service.js';

/**
 * A company sees what the platform shares with it (#396). Elite and Sikale were set up from the platform with Google's
 * map, Google's road routes and the platform's e-mail; their owners open Connections and should see that Marichi Fleet
 * provides these, which one the platform switched off, and where the company's own connection is used instead. Where
 * the platform allowed only one service for a kind, the company sees the platform chose it. The platform's list of
 * companies shows the same, one line per company, so the team knows what it switched on for whom.
 */

const PASSWORD = 'Passw0rd!';

async function signIn(company: string, email: string) {
  const login = await api().post('/api/v1/auth/login').set('X-Company', company).send({ email, password: PASSWORD });
  const changed = await api().post('/api/v1/auth/change-password').set('X-Company', company).set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ currentPassword: PASSWORD, newPassword: 'N3w-passw0rd!' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  return { 'X-Company': company, Authorization: `Bearer ${changed.body.data.accessToken as string}` };
}

type Shared = { platform: string; services: { key: string; label: string; service: string | null; state: string; connectionName?: string }[] };
const stateOf = (body: Shared, key: string) => body.services.find((s) => s.key === key);

describe('a company sees what the platform shares with it', () => {
  let platform: Record<string, string>;
  let eliteId: string;
  let sikaleId: string;
  let elite: Record<string, string>;
  let sikale: Record<string, string>;
  const saved = {
    maps: env.GOOGLE_MAPS_BROWSER_KEY, routing: env.GOOGLE_ROUTING_KEY, smtp: env.SMTP_HOST, talksKey: env.MARICHI_TALKS_EMAIL_KEY, talksFrom: env.MARICHI_TALKS_EMAIL_FROM,
    name: env.PLATFORM_NAME, smtpFrom: env.SMTP_FROM,
  };

  before(async () => {
    await startDatabase();
    await startPlatform();
    env.GOOGLE_MAPS_BROWSER_KEY = 'AIzaPlatformMapKey0123456789abcdef';
    env.GOOGLE_ROUTING_KEY = 'AIzaPlatformRouteKey0123456789abcd';
    process.env.GOOGLE_ROUTING_KEY = env.GOOGLE_ROUTING_KEY;
    env.SMTP_HOST = 'smtp.platform.test';
    env.SMTP_FROM = '"Marichi Fleet" <noreply@platform.test>';
    env.PLATFORM_NAME = undefined;
    env.MARICHI_TALKS_EMAIL_KEY = undefined;
    env.MARICHI_TALKS_EMAIL_FROM = undefined;
    eliteId = (await createTenant({ slug: 'elite', name: 'Elite Trans', ownerEmail: 'owner@elite.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    sikaleId = (await createTenant({ slug: 'sikale', name: 'Sikale', ownerEmail: 'owner@sikale.test', ownerPassword: PASSWORD }, { developerEmail: 'test' })).tenant.id;
    elite = await signIn('elite', 'owner@elite.test');
    sikale = await signIn('sikale', 'owner@sikale.test');
    await Developers().create({ email: 'admin@platform.test', name: 'Admin', role: 'admin', passwordHash: await hashPassword('Platform-passw0rd'), mustChangePassword: false });
    const login = await api().post('/api/v1/platform/auth/login').send({ email: 'admin@platform.test', password: 'Platform-passw0rd' });
    platform = { Authorization: `Bearer ${login.body.data.token as string}` };
  });
  after(async () => {
    env.GOOGLE_MAPS_BROWSER_KEY = saved.maps;
    env.GOOGLE_ROUTING_KEY = saved.routing;
    delete process.env.GOOGLE_ROUTING_KEY;
    env.SMTP_HOST = saved.smtp;
    env.MARICHI_TALKS_EMAIL_KEY = saved.talksKey;
    env.MARICHI_TALKS_EMAIL_FROM = saved.talksFrom;
    env.PLATFORM_NAME = saved.name;
    env.SMTP_FROM = saved.smtpFrom;
    await stopDatabase();
  });

  it("a new company sees the map, road routes and e-mail provided by the platform, under the platform's name", async () => {
    const body = (await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data as Shared;
    assert.equal(body.platform, 'Marichi Fleet');
    assert.deepEqual(body.services.map((s) => [s.key, s.state, s.service]), [
      ['maps', 'on', 'Google Maps'],
      ['routing', 'on', 'Google'],
      ['email', 'on', 'An e-mail server'],
    ]);
    env.PLATFORM_NAME = 'Fleet Cloud';
    assert.equal((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data.platform, 'Fleet Cloud', 'another platform shows its own name');
    env.PLATFORM_NAME = undefined;
    env.SMTP_FROM = 'noreply@platform.test';
    assert.equal((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data.platform, 'the platform', 'with no name anywhere, a plain word');
    env.SMTP_FROM = '"Marichi Fleet" <noreply@platform.test>';
  });

  it('on Connections, a kind the platform provides says so, not "the server\'s own settings"', async () => {
    const kinds = (await api().get('/api/v1/connection-kinds').set(elite).expect(200)).body.data as { kind: string; via: string; fromPlatform: boolean }[];
    const routing = kinds.find((k) => k.kind === 'routing')!;
    assert.equal(routing.via, 'server');
    assert.equal(routing.fromPlatform, true);
    assert.equal(kinds.find((k) => k.kind === 'email')!.fromPlatform, true);
    assert.equal(kinds.find((k) => k.kind === 'gps')!.fromPlatform, false, 'trackers are always the company\'s own: the platform shares none');
  });

  it('the platform switches the map off for Sikale: Sikale sees it is off, Elite still has it', async () => {
    await api().patch(`/api/v1/platform/tenants/${sikaleId}`).set(platform).send({ shared: { maps: false } }).expect(200);
    assert.equal(stateOf((await api().get('/api/v1/shared-services').set(sikale).expect(200)).body.data, 'maps')!.state, 'off');
    assert.equal(stateOf((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data, 'maps')!.state, 'on');
  });

  it('a service whose key the platform has not set shows as not available yet', async () => {
    env.GOOGLE_MAPS_BROWSER_KEY = undefined;
    try {
      assert.equal(stateOf((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data, 'maps')!.state, 'no-key');
    } finally {
      env.GOOGLE_MAPS_BROWSER_KEY = 'AIzaPlatformMapKey0123456789abcdef';
    }
  });

  it("the company's own routing connection comes first, and the screen says it is the company's own", async () => {
    await api().post('/api/v1/connections').set(sikale).send({ code: 'RT', name: 'Our routing', kind: 'routing', provider: 'straight-line', enabled: true }).expect(201);
    const routing = stateOf((await api().get('/api/v1/shared-services').set(sikale).expect(200)).body.data, 'routing')!;
    assert.equal(routing.state, 'own');
    assert.equal(routing.connectionName, 'Our routing');
    const kind = ((await api().get('/api/v1/connection-kinds').set(sikale).expect(200)).body.data as { kind: string; via: string; fromPlatform: boolean }[]).find((k) => k.kind === 'routing')!;
    assert.deepEqual([kind.via, kind.fromPlatform], ['connection', false]);
    assert.equal(stateOf((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data, 'routing')!.state, 'on', 'Elite is not touched');
  });

  it('where the platform allowed one service only, the company sees which one it chose', async () => {
    await api().put(`/api/v1/platform/tenants/${eliteId}/connection-rules`).set(platform).send({ gps: { providers: ['traccar'], locked: true } }).expect(200);
    const gps = ((await api().get('/api/v1/connection-kinds').set(elite).expect(200)).body.data as { kind: string; allowed: string[] | null; locked: boolean; providers: { key: string; label: string }[] }[])
      .find((k) => k.kind === 'gps')!;
    assert.deepEqual(gps.allowed, ['traccar']);
    assert.equal(gps.locked, true);
    assert.ok(gps.providers.some((p) => p.key === 'traccar'), 'the chosen one is named on the screen');
  });

  it("the platform's list of companies shows what is shared with each", async () => {
    const rows = (await api().get('/api/v1/platform/tenants').set(platform).expect(200)).body.data as { id: string; shared: Record<string, { on: boolean; platformHasIt: boolean }> }[];
    assert.equal(rows.find((r) => r.id === sikaleId)!.shared.maps!.on, false);
    assert.equal(rows.find((r) => r.id === eliteId)!.shared.maps!.on, true);
    assert.equal(rows.find((r) => r.id === eliteId)!.shared.email!.platformHasIt, true);
  });

  it('a company sees the same when the platform sends e-mail through Marichi Talks', async () => {
    env.MARICHI_TALKS_EMAIL_KEY = 'mt_test_key';
    env.MARICHI_TALKS_EMAIL_FROM = 'noreply@platform.test';
    try {
      assert.equal(stateOf((await api().get('/api/v1/shared-services').set(elite).expect(200)).body.data, 'email')!.service, 'Marichi Talks');
    } finally {
      env.MARICHI_TALKS_EMAIL_KEY = undefined;
      env.MARICHI_TALKS_EMAIL_FROM = undefined;
    }
  });
});
