import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { api, startDatabase, stopDatabase } from './helpers.js';
import { hashPassword } from '../src/core/security/password.js';
import { Developers, PlatformLog } from '../src/modules/platform/platform.models.js';
import { startPlatform } from '../src/modules/platform/tenants.service.js';
import { base32Decode, base32Encode, codeAt, hotp, matchStep } from '../src/modules/platform/totp.js';

/**
 * A developer turns on a second step at sign-in: adds the key to an authenticator app, confirms with a code, and
 * keeps ten recovery codes. Signing in then takes the password and a code; a code works once; a recovery code works
 * once; wrong codes lock like wrong passwords. When a phone is lost, an owner resets it for them.
 */

const p = (path: string) => `/api/v1/platform${path}`;
const PASSWORD = 'Platform-passw0rd';
const STEP = 30_000;

async function developer(email: string, role: 'owner' | 'admin' | 'support' | 'viewer') {
  await Developers().create({ email, name: role, role, passwordHash: await hashPassword(PASSWORD), mustChangePassword: false });
  const login = await api().post(p('/auth/login')).send({ email, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { Authorization: `Bearer ${login.body.data.token}` };
}
const signIn = (email: string, code?: string, password = PASSWORD) => api().post(p('/auth/login')).send({ email, password, ...(code !== undefined ? { code } : {}) });
/** Lets the next code be one already used in this test, as if 30 seconds had passed. */
const forgetLastStep = (email: string) => Developers().updateOne({ email }, { $unset: { 'secondFactor.lastStep': 1 } });

describe('codes by hand (RFC 4226 and RFC 6238)', () => {
  it('matches the published test values', () => {
    const key = Buffer.from('12345678901234567890');
    // RFC 4226, appendix D.
    assert.deepEqual([0, 1, 2, 9].map((c) => hotp(key, c)), ['755224', '287082', '359152', '520489']);
    // RFC 6238, appendix B (SHA-1), the last six digits of the eight.
    const secret = base32Encode(key);
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(codeAt(secret, 59_000), '287082');
    assert.equal(codeAt(secret, 1_111_111_109_000), '081804');
    assert.equal(codeAt(secret, 1_234_567_890_000), '005924');
    assert.equal(codeAt(secret, 20_000_000_000_000), '353130');
    assert.equal(codeAt(secret, 59_000, 8), '94287082');
    assert.deepEqual(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq'), key);
  });

  it('takes the step either side, not two away', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    const now = 1_700_000_000_000;
    assert.equal(matchStep(secret, codeAt(secret, now - STEP), now), Math.floor(now / STEP) - 1);
    assert.equal(matchStep(secret, codeAt(secret, now + STEP), now), Math.floor(now / STEP) + 1);
    assert.equal(matchStep(secret, codeAt(secret, now - 2 * STEP), now), undefined);
    assert.equal(matchStep(secret, '12345', now), undefined);
  });
});

describe('a second step at developer sign-in', () => {
  let owner: Record<string, string>;
  let admin: Record<string, string>;
  let dev: Record<string, string>;
  let secret: string;
  let recovery: string[];
  let confirmCode: string;

  before(async () => {
    await startDatabase();
    await startPlatform();
    owner = await developer('owner@platform.test', 'owner');
    admin = await developer('admin@platform.test', 'admin');
    dev = await developer('dev@platform.test', 'support');
  });
  after(stopDatabase);

  it('is off until a developer turns it on, with their password and a code from the app', async () => {
    assert.equal((await api().get(p('/me')).set(dev)).body.data.secondFactor, false);
    assert.equal((await api().post(p('/me/second-factor/start')).set(dev).send({ password: 'not-it' })).status, 422);
    const started = await api().post(p('/me/second-factor/start')).set(dev).send({ password: PASSWORD });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    secret = started.body.data.secret;
    assert.match(started.body.data.uri, /^otpauth:\/\/totp\/Platform.*dev%40platform\.test\?secret=[A-Z2-7]{32}&issuer=Platform/);
    // Not on until confirmed: signing in still takes the password alone.
    assert.ok((await signIn('dev@platform.test')).body.data.token);
    assert.equal((await api().post(p('/me/second-factor/confirm')).set(dev).send({ code: '000000' })).status, 422);
    confirmCode = codeAt(secret, Date.now());
    const confirmed = await api().post(p('/me/second-factor/confirm')).set(dev).send({ code: confirmCode });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    recovery = confirmed.body.data.recoveryCodes;
    assert.equal(recovery.length, 10);
    assert.equal(new Set(recovery).size, 10);
    const me = (await api().get(p('/me')).set(dev)).body.data;
    assert.deepEqual([me.secondFactor, me.recoveryCodesLeft], [true, 10]);
    assert.equal((await api().post(p('/me/second-factor/start')).set(dev).send({ password: PASSWORD })).status, 409, 'already on');
  });

  it('signing in asks for a code after the password, and each code works once', async () => {
    const asked = await signIn('dev@platform.test');
    assert.equal(asked.status, 200);
    assert.deepEqual(asked.body.data, { secondFactor: true }, 'no token yet');
    assert.equal((await signIn('dev@platform.test', undefined, 'wrong-password-1')).status, 401, 'a wrong password says so first');
    // The code used to confirm can't be used again.
    assert.equal((await signIn('dev@platform.test', confirmCode)).status, 401);
    const next = codeAt(secret, Date.now() + STEP);
    const ok = await signIn('dev@platform.test', next);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.data.token);
    const again = await signIn('dev@platform.test', next);
    assert.equal(again.status, 401);
    assert.match(again.body.error.message, /already used/);
    // Nothing that would let someone else make codes is ever shown.
    for (const res of [await api().get(p('/developers')).set(owner), await api().get(p('/me')).set(dev)]) assert.ok(!JSON.stringify(res.body).includes(secret));
  });

  it('a recovery code works once, typed any way', async () => {
    const typed = ` ${recovery[0]!.toUpperCase().replace('-', ' ')} `;
    const ok = await signIn('dev@platform.test', typed);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await signIn('dev@platform.test', recovery[0]!)).status, 401);
    const log = await PlatformLog().findOne({ developerEmail: 'dev@platform.test', action: 'sign-in' }).sort({ _id: -1 }).lean();
    assert.match(log!.summary, /with a recovery code \(9 left\)/);
    assert.equal((await api().get(p('/me')).set({ Authorization: `Bearer ${ok.body.data.token}` })).body.data.recoveryCodesLeft, 9);
  });

  it('wrong codes lock the account like wrong passwords', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await signIn('dev@platform.test', '123456')).status, 401);
    await forgetLastStep('dev@platform.test');
    const locked = await signIn('dev@platform.test', codeAt(secret, Date.now()));
    assert.equal(locked.status, 401);
    assert.match(locked.body.error.message, /Too many tries/);
    await Developers().updateOne({ email: 'dev@platform.test' }, { $unset: { lockedUntil: 1 }, $set: { failedLogins: 0 } });
  });

  it('new recovery codes replace the old; turning it off takes the password and a code', async () => {
    const made = await api().post(p('/me/recovery-codes')).set(dev).send({ code: recovery[1] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal((await signIn('dev@platform.test', recovery[2]!)).status, 401, 'the old ones stop working');
    recovery = made.body.data.recoveryCodes;
    assert.equal((await api().post(p('/me/second-factor/off')).set(dev).send({ password: PASSWORD, code: '000000' })).status, 422);
    assert.equal((await api().post(p('/me/second-factor/off')).set(dev).send({ password: 'not-it', code: recovery[0] })).status, 422);
    assert.equal((await api().post(p('/me/second-factor/off')).set(dev).send({ password: PASSWORD, code: recovery[0] })).status, 200);
    assert.ok((await signIn('dev@platform.test')).body.data.token, 'the password alone again');
  });

  it('an owner resets another developer\'s second step for a lost phone; nobody else can', async () => {
    const started = (await api().post(p('/me/second-factor/start')).set(admin).send({ password: PASSWORD })).body.data;
    await api().post(p('/me/second-factor/confirm')).set(admin).send({ code: codeAt(started.secret, Date.now()) }).expect(200);
    const adminId = (await api().get(p('/me')).set(admin)).body.data.id;
    const ownerId = (await api().get(p('/me')).set(owner)).body.data.id;
    assert.equal((await api().post(p(`/developers/${adminId}/second-factor/reset`)).set(dev)).status, 403);
    assert.equal((await api().post(p(`/developers/${ownerId}/second-factor/reset`)).set(admin)).status, 403);
    assert.equal((await api().post(p(`/developers/${ownerId}/second-factor/reset`)).set(owner)).status, 403, 'not your own');
    const list = (await api().get(p('/developers')).set(owner)).body.data;
    assert.equal(list.find((d: { id: string }) => d.id === adminId).secondFactor, true);
    const reset = await api().post(p(`/developers/${adminId}/second-factor/reset`)).set(owner);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.data.secondFactor, false);
    assert.equal((await api().get(p('/me')).set(admin)).status, 401, 'signed out everywhere');
    const back = await signIn('admin@platform.test');
    assert.ok(back.body.data.token, 'the password alone until they turn it on again');
  });

  it('every change is in the platform log, with no key or code in it', async () => {
    const log = await PlatformLog().find({ action: 'second-factor' }).sort({ _id: 1 }).lean();
    assert.deepEqual(log.map((l) => l.summary.replace(/^\S+ /, '')), [
      'turned on a second step at sign-in',
      'made new recovery codes; the old ones no longer work',
      'turned off their second step at sign-in',
      'turned on a second step at sign-in',
      'reset the second step of admin@platform.test; they sign in with their password alone until they turn it on again',
    ]);
    assert.ok(!JSON.stringify(log).includes(secret));
    for (const code of recovery) assert.ok(!JSON.stringify(log).includes(code));
  });
});
