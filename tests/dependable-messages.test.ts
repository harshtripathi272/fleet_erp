// December sweep: messages are sent once, never lost without a word, and the outbox says what went and why not.
// Each test is a transporter's situation: a database blip after the provider took an invoice, a printout that
// can't be made, a template naming a value its event never has, an approver who also drives, and so on.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { z } from 'zod';
import { env } from '../src/config/env.js';
import { registerProvider } from '../src/core/connections/index.js';
import { setRegional } from '../src/core/format/regional.js';
import { setSmtpTransportFactory } from '../src/core/mail/mailer.js';
import { Connection } from '../src/modules/connections/connection.model.js';
import { Driver } from '../src/modules/drivers/models/driver.model.js';
import { User } from '../src/modules/users/user.model.js';
import { dispatch, notifyPerson, processDue, RETRY_MINUTES, settleSends } from '../src/modules/messaging/dispatcher.js';
import { smsSegments } from '../src/modules/messaging/messaging.service.js';
import { OutboundMessage } from '../src/modules/messaging/models/connection.model.js';
import { EVENT_VARIABLES, EVENTS, MessageTemplate, NotificationRule, availableFor } from '../src/modules/messaging/models/messaging.model.js';
import { DEFAULT_TEMPLATES } from '../src/modules/messaging/defaults.js';
import { WaContact, WaTemplateState, internationalDigits, noteInbound, planDelivery } from '../src/modules/messaging/whatsapp/state.js';
import { carrierText } from '../src/modules/messaging/whatsapp/templates.js';
import { deliverWhatsApp, refreshTemplates } from '../src/modules/messaging/whatsapp/service.js';
import { ActionToken, redeemByLabel } from '../src/modules/operations/actionTokens.js';
import { DriverDocument } from '../src/modules/operations/models/cargo.model.js';
import { Message } from '../src/modules/operations/models/message.model.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

process.env.MESSAGING_SWEEP_PASS = 'sweep-pass';
const smtp = { sent: [] as Array<{ to: string; subject: string; text: string; attachments?: unknown[] }>, failures: 0 };
function fakeSmtp() {
  setSmtpTransportFactory(() => ({
    sendMail: (async (m: { to: string; subject: string; text: string }) => {
      if (smtp.failures > 0) { smtp.failures -= 1; throw new Error('421 Try again later'); }
      smtp.sent.push(m);
      return { messageId: `<${smtp.sent.length}@fake>` };
    }) as never,
  }));
}

/** A real SMS provider for tests: records what it is given. */
const smsSent: Array<{ to: string; text: string }> = [];
registerProvider({
  kind: 'sms', key: 'sweep-sms', label: 'Sweep SMS', fields: z.strictObject({}), secrets: [],
  test: async () => ({ ok: true, message: 'ready' }),
  open: () => ({ async send(m) { smsSent.push({ to: m.to, text: m.text }); return { providerRef: `s-${smsSent.length}` }; } }),
});

let owner: Session;
const as = (s: Session) => ({
  get: (path: string, query: Record<string, unknown> = {}) => api().get(`/api/v1${path}`).query(query).set(bearer(s)),
  post: (path: string, body: unknown = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body as object),
});

async function emailConnection() {
  await as(owner).post('/connections', {
    code: 'EM', name: 'Company SMTP', kind: 'email', provider: 'smtp', enabled: true,
    settings: { host: 'smtp.example.com', port: 587, user: 'fleet@example.com', from: 'Fleet <fleet@example.com>' }, secrets: { password: 'MESSAGING_SWEEP_PASS' },
  }).expect(201);
}

/** An e-mail template for an event and a rule sending it to a role. */
async function emailRule(event: string, body: string, roleKey = 'finance', subject = 'About {{trip.number}}') {
  const template = await as(owner).post('/message-templates', { code: `T-${event}`, name: `For ${event}`, channel: 'email', event, subject, body }).expect(201);
  const role = await find(owner, 'roles', roleKey);
  await as(owner).post('/notification-rules', { code: `R-${event}`, name: `Rule ${event}`, event, recipients: [{ kind: 'role', roleId: role.id }], templates: [{ channel: 'email', templateId: template.body.data.id }] }).expect(201);
  return template.body.data;
}

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  smtp.sent.length = 0; smtp.failures = 0; smsSent.length = 0;
  fakeSmtp();
});
afterEach(() => { setSmtpTransportFactory(null); env.DRIVER_PHONE_SIMULATOR = true; });

describe('sent once (#357, #358)', () => {
  test('a database blip after the provider took the message does not send it again', async () => {
    const finance = await userWithRole(owner, 'finance', 'Natasha Banda');
    await emailConnection();
    await emailRule('trip.dispatched', 'Trip {{trip.number}} has left.');
    // The provider accepts; then noting the connection's last use fails, as a flaky database would.
    const realUpdate = Connection.updateOne.bind(Connection);
    let broke = 0;
    (Connection as unknown as { updateOne: unknown }).updateOne = (...args: Parameters<typeof Connection.updateOne>) => {
      if ((args[1] as { $set?: Record<string, unknown> })?.$set?.lastUsedAt && broke++ === 0) return Promise.reject(new Error('connection reset by peer')) as never;
      return realUpdate(...args);
    };
    try {
      const [message] = await dispatch({ event: 'trip.dispatched', variables: { 'trip.number': 'T1' } });
      assert.equal(message!.status, 'sent', 'what the provider took is recorded as sent');
      assert.equal(broke, 1);
    } finally {
      (Connection as unknown as { updateOne: unknown }).updateOne = realUpdate;
    }
    await OutboundMessage.updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await processDue();
    const user = await User.findById(finance.userId).lean();
    assert.equal(smtp.sent.filter((m) => m.to === user!.email).length, 1, 'the finance user got it once');
  });

  test('a message that cuts the worker off every time ends as failed, with its attempts counted', async () => {
    await userWithRole(owner, 'finance');
    await emailConnection();
    await emailRule('trip.dispatched', 'Trip {{trip.number}} has left.');
    const [m] = await dispatch({ event: 'trip.dispatched', variables: { 'trip.number': 'T2' } });
    for (let i = 0; i < RETRY_MINUTES.length; i++) {
      // A crash mid-send: still claimed, its lease run out.
      await OutboundMessage.updateOne({ _id: m!.id }, { $set: { status: 'sending', leaseUntil: new Date(Date.now() - 1000), nextAttemptAt: new Date(Date.now() + 3600_000) } });
      await processDue();
    }
    const stuck = await OutboundMessage.findById(m!.id).lean();
    assert.equal(stuck!.status, 'failed');
    assert.ok(stuck!.attempts >= RETRY_MINUTES.length);
    assert.match(stuck!.note!, /cut off/);
  });

  test('a one-time link cut off mid-send is never sent again as the stand-in text', async () => {
    await emailConnection();
    const m = await OutboundMessage.create({ event: 'account', channel: 'email', to: 'a@example.com', subject: 'Reset', body: '[Not kept: this e-mail held a one-time link]', status: 'sending', leaseUntil: new Date(Date.now() - 1000), sensitive: true, at: new Date() });
    await processDue();
    assert.equal((await OutboundMessage.findById(m._id).lean())!.status, 'failed');
    assert.equal(smtp.sent.length, 0);
  });
});

describe('who gets it (#356)', () => {
  test('every user in a large role gets it, not the first 50', async () => {
    await emailConnection();
    await emailRule('trip.dispatched', 'Trip {{trip.number}} has left.', 'operations');
    const role = await find(owner, 'roles', 'operations');
    await User.insertMany(Array.from({ length: 60 }, (_, i) => ({ name: `Dispatcher ${i}`, email: `d${i}@example.com`, passwordHash: 'x', roleIds: [role.id], status: 'active' })));
    const out = await dispatch({ event: 'trip.dispatched', variables: { 'trip.number': 'T3' } });
    assert.equal(out.length, 60);
  });

  test("a customer's invoice goes to the contact who receives invoices, on every channel", async () => {
    env.DRIVER_PHONE_SIMULATOR = false;
    await loadSample(owner);
    await NotificationRule.deleteMany({});
    await emailConnection();
    await as(owner).post('/connections', { code: 'SMS', name: 'SMS', kind: 'sms', provider: 'sweep-sms', enabled: true }).expect(201);
    const party = await find(owner, 'parties', 'Zambezi');
    const company = (await as(owner).get('/company').expect(200)).body.data;
    await api().put('/api/v1/company').set(bearer(owner)).send({ modules: [...company.modules, 'billing'], version: company.version }).expect(200);
    const contacts = [
      { name: 'Grace Mulenga', email: 'grace@zambezi.example', phone: '+260955000111', isPrimary: true },
      { name: 'Accounts desk', email: 'accounts@zambezi.example', phone: '+260966000222', receives: ['invoices'] },
    ];
    const { Party } = await import('../src/modules/parties/models/party.model.js');
    await Party.updateOne({ _id: party.id }, { $set: { contacts } });
    const email = await as(owner).post('/message-templates', { code: 'INV-E', name: 'Invoice e-mail', channel: 'email', event: 'invoice.sent', subject: 'Invoice {{invoice.number}}', body: 'Dear {{customer.name}}, invoice {{invoice.number}} for {{invoice.total}}.' }).expect(201);
    const sms = await as(owner).post('/message-templates', { code: 'INV-S', name: 'Invoice SMS', channel: 'sms', event: 'invoice.sent', body: 'Invoice {{invoice.number}} for {{invoice.total}} is in your e-mail.' }).expect(201);
    await as(owner).post('/notification-rules', { code: 'INV', name: 'Invoices', event: 'invoice.sent', recipients: [{ kind: 'party_contact' }], templates: [{ channel: 'email', templateId: email.body.data.id }, { channel: 'sms', templateId: sms.body.data.id }] }).expect(201);
    const out = await dispatch({ event: 'invoice.sent', partyId: party.id, receives: 'invoices', variables: { 'invoice.number': 'INV/1', 'invoice.kind': 'invoice', 'invoice.total': '1,000 ZMW', 'invoice.due': '' } });
    assert.equal(out.find((m) => m.channel === 'email')!.to, 'accounts@zambezi.example');
    assert.equal(out.find((m) => m.channel === 'sms')!.to, '+260966000222', 'the SMS goes to the same person as the e-mail');
  });
});

describe('no gaps in the text (#355)', () => {
  test('a template may only use what its event fills in; the defaults keep to it', async () => {
    const bad = await as(owner).post('/message-templates', { code: 'BAD', name: 'Trip leaves', channel: 'sms', event: 'trip.dispatched', body: 'Doc {{document.expiryDate}} for {{trip.number}}' });
    assert.equal(bad.status, 422);
    assert.match(JSON.stringify(bad.body), /document\.expiryDate\}\} is not filled in for \\"A trip leaves\\"/);
    await as(owner).post('/message-templates', { code: 'OK', name: 'Expiring', channel: 'sms', event: 'document.expiring', body: 'Doc {{document.name}} expires {{document.expiryDate}}' }).expect(201);
    for (const t of DEFAULT_TEMPLATES) {
      for (const m of `${t.subject ?? ''} ${t.body}`.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)) assert.ok(availableFor(t.event, m[1]!), `${t.code}: {{${m[1]}}} on ${t.event}`);
    }
    for (const e of EVENTS) assert.ok(EVENT_VARIABLES[e], e);
  });

  test('the preview marks a placeholder the event never fills in, instead of making one up', async () => {
    const t = await MessageTemplate.create({ code: 'OLD', name: 'Old', channel: 'sms', event: 'trip.dispatched', body: 'Doc {{document.expiryDate}} for {{trip.number}}' });
    const preview = (await as(owner).post(`/message-templates/${t._id}/preview`, {}).expect(200)).body.data;
    assert.deepEqual(preview.notForEvent, ['document.expiryDate']);
    assert.doesNotMatch(preview.body, /\d{2}\/\d{2}\/\d{4}/);
    assert.equal(preview.sms.segments, 1);
  });

  test('a message whose text would have a gap is held back with the reason, not sent with a hole', async () => {
    await userWithRole(owner, 'finance');
    await emailConnection();
    // Saved before the check existed: names a value the trip event never has.
    const t = await MessageTemplate.create({ code: 'OLD', name: 'Trip notice', channel: 'email', event: 'trip.dispatched', subject: 'Trip {{trip.number}}', body: 'Your document expires {{document.expiryDate}}.' });
    const role = await find(owner, 'roles', 'finance');
    await NotificationRule.create({ code: 'R', name: 'R', event: 'trip.dispatched', recipients: [{ kind: 'role', roleId: role.id }], templates: [{ channel: 'email', templateId: t._id }] });
    const [m] = await dispatch({ event: 'trip.dispatched', variables: { 'trip.number': 'T4' } });
    assert.equal(m!.status, 'skipped');
    assert.match(m!.note!, /\{\{document\.expiryDate\}\} had no value/);
    assert.equal(m!.resendable, false, 'sending it again would repeat the gap');
    assert.equal(smtp.sent.length, 0);
    // A note that is blank for a good reason still goes.
    await MessageTemplate.updateOne({ _id: t._id }, { $set: { body: 'Trip {{trip.number}} left. Trailer: {{trailer.registration}}' } });
    const [ok] = await dispatch({ event: 'trip.dispatched', variables: { 'trip.number': 'T5' } });
    assert.equal(ok!.status, 'sent');
  });
});

describe('attachments (#359)', () => {
  test('when the invoice printout cannot be made, the e-mail is held back and says so; other channels still go', async () => {
    await userWithRole(owner, 'finance');
    await emailConnection();
    await emailRule('trip.closed', 'Trip {{trip.number}} is closed; the trip sheet is attached.');
    let tries = 0;
    const [m] = await dispatch({ event: 'trip.closed', variables: { 'trip.number': 'T6' }, attachments: async () => { tries++; throw new Error('the printer service is down'); } });
    assert.equal(tries, 2, 'tried twice');
    assert.equal(m!.status, 'failed');
    assert.match(m!.note!, /attachment could not be made \(the printer service is down\)/);
    assert.equal(m!.resendable, false);
    assert.equal(smtp.sent.length, 0, 'no "attached" e-mail without the file');
    const drawer = (await as(owner).get(`/message-outbox/${m!.id}`).expect(200)).body.data;
    assert.equal(drawer.eventLabel, 'A trip is closed');
    assert.equal(drawer.templateName, 'For trip.closed');
    assert.equal(drawer.ruleName, 'Rule trip.closed');
  });
});

describe('retries (#237)', () => {
  test('an approval notice that fails once is retried; only a one-time link is given up at once', async () => {
    await emailConnection();
    smtp.failures = 1;
    await notifyPerson({ event: 'approval.waiting', channel: 'email', recipient: { name: 'Approver', email: 'approver@example.com' }, subject: 'Decide', body: 'A request waits for you.' });
    await settleSends();
    const notice = await OutboundMessage.findOne({ event: 'approval.waiting' }).lean();
    assert.equal(notice!.status, 'queued', 'retried later');
    await OutboundMessage.updateOne({ _id: notice!._id }, { $set: { nextAttemptAt: new Date(0) } });
    await processDue();
    assert.equal((await OutboundMessage.findById(notice!._id).lean())!.status, 'sent');

    smtp.failures = 1;
    await api().post('/api/v1/auth/forgot-password').send({ email: owner.email }).expect(200);
    const reset = await OutboundMessage.findOne({ event: 'account' }).lean();
    assert.equal(reset!.status, 'failed');
    assert.match(reset!.note!, /one-time link.*Send a new one/);
  });
});

describe('SMS length (#364)', () => {
  test('characters from the extension table count twice', () => {
    assert.deepEqual(smsSegments('a'.repeat(160)), { encoding: 'GSM-7', characters: 160, segments: 1 });
    assert.equal(smsSegments(`${'a'.repeat(156)}[ref]`).segments, 2, '161 characters as billed');
    assert.equal(smsSegments('€'.repeat(80)).characters, 160);
    assert.equal(smsSegments('Namaste नमस्ते').encoding, 'UCS-2');
  });
});

describe('the event list (#260)', () => {
  test('each event once', () => assert.equal(new Set(EVENTS).size, EVENTS.length));
});

describe('print layouts (#367)', () => {
  test('a second default layout for a document is refused with what to do', async () => {
    await as(owner).post('/print-layouts', { code: 'TS1', name: 'Trip sheet A', document: 'trip_sheet', isDefault: true }).expect(201);
    const second = await as(owner).post('/print-layouts', { code: 'TS2', name: 'Trip sheet B', document: 'trip_sheet', isDefault: true });
    assert.equal(second.status, 409);
    assert.match(second.body.error.details.isDefault[0], /"Trip sheet A" is already the default trip sheet layout/);
  });
});

/* ---------- WhatsApp ---------- */

const SECRETS = { CONNECTION_WA_ACCESS_TOKEN: 'EAAG-test', CONNECTION_WA_APP_SECRET: 'app-secret-xyz', CONNECTION_WA_VERIFY_TOKEN: 'verify-123' };
const realFetch = globalThis.fetch;
type Call = { url: string; method: string; json?: any };
function recordMeta(answer: (call: Call) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const call = { url: String(url), method: init.method ?? 'GET', json: typeof init.body === 'string' ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const a = answer(call);
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return calls;
}

describe('WhatsApp', () => {
  let wa: { id: string };
  beforeEach(async () => {
    Object.assign(process.env, SECRETS);
    env.DRIVER_PHONE_SIMULATOR = false;
    wa = (await as(owner).post('/connections', { code: 'WA', name: 'WhatsApp', kind: 'whatsapp', provider: 'meta', enabled: true, settings: { phoneNumberId: '109876543210', businessAccountId: '204567890123' } }).expect(201)).body.data;
  });
  afterEach(() => { globalThis.fetch = realFetch; for (const k of Object.keys(SECRETS)) delete process.env[k]; });

  const hook = async (messages: unknown[]) => {
    const body = JSON.stringify({ entry: [{ changes: [{ value: { messages } }] }] });
    const signature = `sha256=${createHmac('sha256', SECRETS.CONNECTION_WA_APP_SECRET).update(body).digest('hex')}`;
    await api().post(`/api/v1/hooks/${wa.id}`).set('content-type', 'application/json').set('x-hub-signature-256', signature).send(body).expect(200);
  };

  test('a template Meta no longer has stops showing as approved (#360)', async () => {
    const connection = await Connection.findOne({ code: 'WA' }).lean();
    await WaTemplateState.create({ connectionId: connection!._id, name: 'trip_assigned', language: 'en', status: 'approved' });
    recordMeta(() => ({ body: { data: [] } }));
    await refreshTemplates();
    const state = await WaTemplateState.findOne({ name: 'trip_assigned' }).lean();
    assert.equal(state!.status, 'not_submitted');
    assert.match(String(state!.reason), /no longer has this template/);
  });

  test('a desk send reports failed, not a server error, when planning fails; a bookkeeping error after sending is not a failure (#361)', async () => {
    recordMeta(() => ({ body: { messages: [{ id: 'wamid.1' }] } }));
    const realFind = WaContact.findOne.bind(WaContact);
    (WaContact as unknown as { findOne: unknown }).findOne = () => { throw new Error('state collection unreachable'); };
    try {
      const failed = await deliverWhatsApp({ to: '+260971234567', text: 'Hello' });
      assert.equal(failed!.status, 'failed');
    } finally {
      (WaContact as unknown as { findOne: unknown }).findOne = realFind;
    }
    const realUpdate = Connection.updateOne.bind(Connection);
    (Connection as unknown as { updateOne: unknown }).updateOne = () => Promise.reject(new Error('write failed'));
    try {
      const sent = await deliverWhatsApp({ to: '+260971234567', text: 'Hello' });
      assert.equal(sent!.status, 'sent', 'WhatsApp had it: the person must not send it again');
    } finally {
      (Connection as unknown as { updateOne: unknown }).updateOne = realUpdate;
    }
  });

  test('a long message outside the 24 hours is shortened at a word, with a link to the rest, and the outbox says so (#362)', async () => {
    const long = `${'The load list:\n'}${Array.from({ length: 120 }, (_, i) => `drop ${i + 1} at Kabwe depot`).join('\n')}`;
    const carried = carrierText(long, 'https://fleet.example.com');
    assert.ok(carried.length <= 1024);
    assert.match(carried, /… Read it all: https:\/\/fleet\.example\.com$/);
    assert.doesNotMatch(carried, /\n/);
    const connection = await Connection.findOne({ code: 'WA' }).lean();
    await WaTemplateState.create({ connectionId: connection!._id, name: 'fleet_update', language: 'en', status: 'approved' });
    const plan = await planDelivery({ connectionId: connection!._id, to: '+260971234567', text: long, company: 'Acme', link: 'https://fleet.example.com' });
    assert.equal(plan.template!.name, 'fleet_update');
    assert.match(plan.note!, /shortened to \d+ characters with a link/);
  });

  test("a driver saved with a local number is in the 24 hours after writing from the international one (#363)", async () => {
    assert.equal(internationalDigits('098765 43210', '+91'), '919876543210');
    assert.equal(internationalDigits('9876543210', '+91'), '919876543210');
    assert.equal(internationalDigits('+91 98765 43210', '+91'), '919876543210');
    assert.equal(internationalDigits('0091 9876543210', '+91'), '919876543210');
    assert.equal(internationalDigits('919876543210', '+91'), '919876543210');
    // WhatsApp reports the driver as +91…; the office saved them as 098…: the same 24 hours.
    setRegional({ phoneCountryCode: '+91' });
    try {
      await noteInbound('+919876543210');
      const connection = await Connection.findOne({ code: 'WA' }).lean();
      const plan = await planDelivery({ connectionId: connection!._id, to: '09876543210', text: 'Your trip is ready', company: 'Acme' });
      assert.equal(plan.template, undefined, 'free text within the 24 hours');
    } finally {
      setRegional({});
    }
  });

  test("an approver's tap decides the request on the message tapped, also when the approver drives (#276, #279)", async () => {
    await loadSample(owner);
    const phone = '+260971234567';
    // The approver's number is also a driver's (the sample driver Joseph uses it).
    assert.ok(await Driver.exists({ phone }), 'a driver has this number');
    const make = async (ref: string, command: Record<string, unknown>) => ActionToken.create({ hash: `h-${ref}`, userId: owner.userId, phone, label: 'Approve', command, expiresAt: new Date(Date.now() + 86400_000), messageRef: ref });
    const older = await make('wamid.OLD', { type: 'nothing.here', id: 'older' });
    const newer = await make('wamid.NEW', { type: 'nothing.here', id: 'newer' });
    recordMeta(() => ({ body: { messages: [{ id: 'wamid.R' }] } }));
    const docsBefore = await DriverDocument.countDocuments();
    await hook([{ from: '260971234567', id: 'wamid.TAP', timestamp: String(Math.floor(Date.now() / 1000)), type: 'button', button: { text: 'Approve', payload: 'reply-0' }, context: { id: 'wamid.OLD' } }]);
    assert.ok((await ActionToken.findById(older._id).lean())!.usedAt, 'the tapped message\'s own button');
    assert.equal((await ActionToken.findById(newer._id).lean())!.usedAt, undefined, 'not the newest');
    assert.equal(await DriverDocument.countDocuments(), docsBefore, 'not filed as a driver\'s message');
  });

  test('a bare "Approve" with two requests waiting decides neither (#276)', async () => {
    const phone = '+260955555555';
    for (const id of ['a', 'b']) await ActionToken.create({ hash: `h-${id}`, userId: owner.userId, phone, label: 'Approve', command: { type: 'x', id }, expiresAt: new Date(Date.now() + 86400_000) });
    assert.deepEqual(await redeemByLabel('Approve', [phone]), { ambiguous: true });
    assert.equal(await ActionToken.countDocuments({ usedAt: { $exists: true } }), 0);
  });
});

describe('inbox after a reload (#287)', () => {
  test('the newest messages load, not the oldest 1,000', async () => {
    const thread = `user:${owner.userId}`;
    const start = Date.now() - 2000 * 60_000;
    await Message.insertMany(Array.from({ length: 1100 }, (_, i) => ({ thread, from: 'bot', text: `Message ${i}`, at: new Date(start + i * 60_000) })));
    const sync = (await as(owner).get('/operations/sync').expect(200)).body.data;
    const mine = (sync.messages as Array<{ text: string; at: string }>).filter((m) => m.text.startsWith('Message '));
    assert.equal(mine.at(-1)!.text, 'Message 1099', 'the newest is there');
    assert.ok(mine[0]!.at < mine.at(-1)!.at, 'oldest first, for the threads');
  });
});
