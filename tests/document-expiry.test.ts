// #105 (from #97's review): documents that expire remind someone. A company's document field with an expiry date
// and a compliance document each send "expiring" once inside the window and "expired" once after; renewing starts again.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setFileStore, type FileStore } from '../src/core/storage/index.js';
import { ExpiryReminder, remindExpiringDocuments } from '../src/modules/compliance/expiryReminders.js';
import { REGIONAL_DEFAULTS, setRegional } from '../src/core/format/regional.js';
import { expiryState } from '../src/modules/drivers/drivers.service.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, type Session } from './helpers.js';

const stored = new Map<string, Buffer>();
const memoryStore: FileStore = {
  async put(key, body) { stored.set(key, body); },
  async open(key) { const s = new PassThrough(); s.end(stored.get(key)); return s; },
  async remove(key) { stored.delete(key); },
};
const PDF = Buffer.from('%PDF-1.7\nA medical certificate');
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

let owner: Session;
const ids: Record<string, string> = {};
const ok = <T = any>(res: { status: number; body: any }, status = 200): T => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data as T;
};
const call = (method: 'get' | 'post' | 'patch', path: string, body?: object) => api()[method](`/api/v1${path}`).set(bearer(owner)).send(body);

async function certificate(driver: string, expiresOn: string) {
  const file = ok(await api().post('/api/v1/files').query({ entity: 'drivers', field: 'medicalCertificate' }).set(bearer(owner)).set('Content-Type', 'application/pdf').set('X-File-Name', 'medical.pdf').send(PDF), 201);
  const before = ok(await call('get', `/drivers/${driver}`));
  return ok(await call('patch', `/drivers/${driver}`, { custom: { ...(before.custom ?? {}), medicalCertificate: { fileId: file.id, expiresOn } }, version: before.version }));
}

before(async () => { await startDatabase(); setFileStore(memoryStore); });
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  await loadSample(owner);
  ids.d1 = (await find(owner, 'drivers', 'Joseph')).id;
  ids.d2 = (await find(owner, 'drivers', 'Martha')).id;
  ok(await call('post', '/field-definitions', { entity: 'drivers', key: 'medicalCertificate', label: 'Medical certificate', type: 'document', withExpiry: true }), 201);
});

describe('documents that expire', () => {
  test('a document field reminds once when due, once when expired, and again after renewal', async () => {
    await certificate(ids.d1!, inDays(10));
    await certificate(ids.d2!, inDays(200));
    await ExpiryReminder.deleteMany({});
    const first = await remindExpiringDocuments();
    const mine = async () => (await ExpiryReminder.find({ ref: new RegExp(`^drivers:${ids.d1}:`) }).lean()).map((r) => r.state);
    assert.deepEqual(await mine(), ['expiring'], 'due within 30 days; the other driver is not');
    assert.ok(first >= 1);
    assert.equal(await remindExpiringDocuments(), 0, 'a second run sends nothing again');

    await remindExpiringDocuments(new Date(Date.now() + 12 * DAY));
    assert.deepEqual((await mine()).sort(), ['expired', 'expiring'], 'once more when it lapses');

    await certificate(ids.d1!, inDays(20));
    await remindExpiringDocuments();
    assert.equal((await mine()).length, 3, 'a renewed certificate is reminded on its own date');
  });

  test('compliance documents remind the same way', async () => {
    const docs = ok<any[]>(await call('get', '/compliance-documents?limit=100&status=active'));
    const soonest = docs.filter((d) => d.expiryDate).sort((a, b) => String(a.expiryDate).localeCompare(String(b.expiryDate)))[0];
    assert.ok(soonest, 'the sample has compliance documents');
    await ExpiryReminder.deleteMany({});
    await remindExpiringDocuments(new Date(Date.parse(soonest.expiryDate) + DAY));
    const reminded = await ExpiryReminder.findOne({ ref: `compliance-documents:${soonest.id}` }).lean();
    assert.equal(reminded?.state, 'expired');
  });

  test('the day is the company\'s: at 01:30 in Lusaka a certificate that ran out yesterday is expired, though UTC is still on yesterday (#234)', async () => {
    const expires = inDays(5);
    await certificate(ids.d1!, expires);
    await ExpiryReminder.deleteMany({});
    setRegional({ ...REGIONAL_DEFAULTS, timeZone: 'Africa/Lusaka' });
    try {
      await remindExpiringDocuments(new Date(`${expires}T23:30:00Z`));
    } finally {
      setRegional(REGIONAL_DEFAULTS);
    }
    const states = (await ExpiryReminder.find({ ref: new RegExp(`^drivers:${ids.d1}:`) }).lean()).map((r) => r.state);
    assert.deepEqual(states, ['expired']);
  });
});

describe('a paper\'s expiry day (#339)', () => {
  test('is good through the whole day in the company\'s time zone, and days left count whole days', () => {
    setRegional({ ...REGIONAL_DEFAULTS, timeZone: 'Asia/Kolkata' });
    try {
      // 05:30 in India on the expiry day is 00:00 UTC: still good, the last day.
      assert.deepEqual(expiryState('2026-12-16T00:00:00.000Z', Date.parse('2026-12-16T00:30:00Z')), { state: 'expiring', daysLeft: 0 });
      assert.deepEqual(expiryState('2026-12-16T00:00:00.000Z', Date.parse('2026-12-16T18:00:00Z')), { state: 'expiring', daysLeft: 0 }, '23:30 in India: still the 16th');
      assert.deepEqual(expiryState('2026-12-16T00:00:00.000Z', Date.parse('2026-12-16T18:45:00Z')), { state: 'expired', daysLeft: -1 }, '00:15 on the 17th in India');
      assert.deepEqual(expiryState('2026-12-16T00:00:00.000Z', Date.parse('2026-12-15T12:00:00Z')).daysLeft, 1);
      assert.deepEqual(expiryState('2027-01-15T00:00:00.000Z', Date.parse('2026-12-15T23:00:00Z')), { state: 'expiring', daysLeft: 30 }, 'the 16th in India: 30 whole days, not 29');
      assert.deepEqual(expiryState(undefined), { state: 'missing', daysLeft: null });
    } finally {
      setRegional(REGIONAL_DEFAULTS);
    }
  });
});

describe('an issue date (#243)', () => {
  test('may be today, not tomorrow', async () => {
    const docs = ok<any[]>(await call('get', '/compliance-documents?limit=100&status=active'));
    const sample = docs.find((d) => d.issueDate && d.expiryDate)!;
    assert.ok(sample, 'the sample has a document with an issue date');
    // Days in the company's time zone: here one behind UTC most of the day, so "tomorrow" there is today in UTC,
    // which a day's slack let through.
    const timeZone = 'Pacific/Pago_Pago';
    const company = ok(await call('get', '/company'));
    ok(await api().put('/api/v1/company').set(bearer(owner)).send({ version: company.version, timezone: timeZone }));
    const companyDay = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + n * DAY));
    const body = (issueDate: string) => ({ documentTypeId: sample.documentTypeId, subjectKind: sample.subjectKind, subjectId: sample.subjectId, number: `${sample.number}-R`, issueDate, expiryDate: inDays(400) });
    const tomorrow = await call('post', '/compliance-documents', body(companyDay(1)));
    assert.equal(tomorrow.status, 422, JSON.stringify(tomorrow.body));
    assert.deepEqual(tomorrow.body.error.details.issueDate, ['Cannot be in the future']);
    const today = await call('post', '/compliance-documents', body(companyDay(0)));
    assert.equal(today.status, 201, JSON.stringify(today.body));
  });
});
