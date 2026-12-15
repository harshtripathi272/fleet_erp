import { areaOfEvent, isAreaOn } from '../company/areas.js';
import * as Fmt from '../../core/format/regional.js';
import { productName } from '../company/brand.service.js';
import type { Readable } from 'node:stream';
import mongoose, { Types } from 'mongoose';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { type MailAttachment, type MailMessage, routeMail, sendOverSmtp, serverSmtp } from '../../core/mail/mailer.js';
import type { Plain } from '../../core/masters/types.js';
import { storeOf } from '../../core/storage/index.js';
import { Company } from '../company/company.model.js';
import { Driver } from '../drivers/models/driver.model.js';
import { StoredFile } from '../files/file.model.js';
import { Party } from '../parties/models/party.model.js';
import { User } from '../users/user.model.js';
import { Connection } from '../connections/connection.model.js';
import { setMessageTest } from '../connections/connections.service.js';
import { type Channel, CHANNEL_LABEL, CHANNELS, isAddressFor, scrub, type Sender, senderFor, senderOn } from './connections.service.js';
import { OutboundMessage, type OutboundRecord } from './models/connection.model.js';
import { outboxPlan, useForCompanyTemplate } from './whatsapp/service.js';
import type { WaUse } from './whatsapp/templates.js';
import { availableFor, EVENT_NAMES, EVENTS, MAY_BE_BLANK, MessageTemplate, NotificationRule } from './models/messaging.model.js';
import { companyLink } from '../../core/tenancy/settings.js';
import { forEachCompany } from '../../core/tenancy/context.js';

/** Waits after the 1st, 2nd, ... failed attempt; after the last one the message is marked failed. */
export const RETRY_MINUTES = [1, 5, 15, 60, 240];
/** How long a claimed message stays claimed; renewed while the send is still running (#358). */
const LEASE_MS = 2 * 60000;
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const HIDDEN_BODY = '[Not kept: this e-mail held a one-time link]';

/** What an action passes when something happened. Everything else comes from the notification rules. */
export interface DispatchInput {
  event: (typeof EVENTS)[number];
  /** Values for the templates' {{placeholders}}; company.name, date, driver.* and customer.name are filled in. */
  variables?: Record<string, string | number | undefined | null>;
  /** The driver the event is about: "driver" recipients, and driver.name / driver.phone. */
  driverId?: string;
  /** The customer or other party: "party_contact" recipients, and customer.name. */
  partyId?: string;
  /**
   * Files sent with it: attached to e-mails; SMS and WhatsApp use the {{link}} placeholder instead.
   * A function is called only when an e-mail is actually going to someone, so a printout is made only when needed.
   */
  attachments?: Array<{ fileId: string }> | (() => Promise<Array<{ fileId: string }> | null>);
  /** The record it is about, e.g. { kind: 'trips', id }, shown in the outbox. */
  ref?: { kind: string; id: string };
  /** Which of the party's contacts it goes to: the first that receives these (invoices, statements), else the primary one. */
  receives?: string;
  actorId?: string;
}

export interface Recipient { name: string; email?: string; phone?: string; whatsapp?: string }

const addressOf = (r: Recipient, channel: Channel) => (channel === 'email' ? r.email : channel === 'sms' ? r.phone : r.whatsapp ?? r.phone);

const noAddress = (r: Recipient, channel: Channel) => `${r.name} has no ${channel === 'email' ? 'e-mail address' : 'phone number'}`;

const render = (text: string, values: Record<string, string>) => text.replace(PLACEHOLDER, (_m, key: string) => values[key.trim()] ?? '');

/**
 * Placeholders that would leave a gap in this message (#355): one the event never fills in (a template saved
 * before the check), or one it should have filled in but came empty. Values that are blank now and then for a
 * good reason (no trailer, no note) are not counted.
 */
function gapsIn(texts: Array<string | undefined>, values: Record<string, string>, event: string): string[] {
  const out = new Set<string>();
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(PLACEHOLDER)) {
      const key = m[1]!.trim();
      if (values[key]) continue;
      if (!availableFor(event, key) || !MAY_BE_BLANK.has(key)) out.add(key);
    }
  }
  return [...out];
}

/** People in a role, all of them: read in pages, so a large role is never cut short (#356). */
async function roleUsers(roleId: unknown) {
  const out: Array<{ name: string; email?: string; phone?: string }> = [];
  let after: unknown;
  for (;;) {
    const filter: Plain = { roleIds: roleId, status: 'active', driverId: { $exists: false }, ...(after ? { _id: { $gt: after } } : {}) };
    const page = await User.find(filter).sort({ _id: 1 }).select('name email phone').limit(200).lean<Array<{ _id: unknown; name: string; email?: string; phone?: string }>>();
    out.push(...page.map((u) => ({ name: u.name, email: u.email ?? undefined, phone: u.phone ?? undefined })));
    if (page.length < 200) return out;
    after = page.at(-1)!._id;
  }
}

async function recipientsFor(rule: Plain, input: DispatchInput): Promise<Recipient[]> {
  const out: Recipient[] = [];
  for (const r of (rule.recipients ?? []) as Array<{ kind: string; roleId?: unknown; userId?: unknown }>) {
    if (r.kind === 'role' && r.roleId) {
      out.push(...await roleUsers(r.roleId));
    } else if (r.kind === 'user' && r.userId) {
      const u = await User.findOne({ _id: r.userId, status: 'active' }).select('name email phone').lean();
      if (u) out.push({ name: u.name, email: u.email, phone: u.phone });
    } else if (r.kind === 'driver' && input.driverId && Types.ObjectId.isValid(input.driverId)) {
      const d = await Driver.findById(input.driverId).select('name phone whatsapp email').lean() as Plain | null;
      if (d) out.push({ name: String(d.name), email: d.email as string | undefined, phone: d.phone as string | undefined, whatsapp: d.whatsapp as string | undefined });
    } else if (r.kind === 'party_contact' && input.partyId && Types.ObjectId.isValid(input.partyId)) {
      const p = await Party.findById(input.partyId).select('name email phone whatsapp contacts').lean() as Plain | null;
      if (!p) continue;
      const contacts = (p.contacts ?? []) as Array<Recipient & { isPrimary?: boolean; receives?: string[] }>;
      // The contact who receives these (invoices, statements) gets them on every channel: their e-mail, phone and
      // WhatsApp, never one person's e-mail and another's phone (#356).
      const chosen = input.receives ? contacts.find((c) => (c.receives ?? []).includes(input.receives!)) : undefined;
      if (chosen) {
        out.push({ name: String(p.name), email: chosen.email || undefined, phone: chosen.phone || undefined, whatsapp: chosen.whatsapp || undefined });
        continue;
      }
      const primary = contacts.find((c) => c.isPrimary) ?? contacts[0];
      out.push({
        name: String(p.name),
        email: (p.email as string | undefined) || primary?.email || undefined,
        phone: (p.phone as string | undefined) || primary?.phone || undefined,
        whatsapp: (p.whatsapp as string | undefined) || primary?.whatsapp || undefined,
      });
    }
  }
  return out;
}

async function valuesFor(input: DispatchInput): Promise<Record<string, string>> {
  const company = await Company.findOne().select('legalName tradingName brand').lean() as Plain | null;
  // Every message can link to the company's app; an event may give a deeper link.
  const values: Record<string, string> = { date: Fmt.date(new Date()), link: companyLink() };
  // The company's name, else the product's: a message never goes out with no name in it.
  values['company.name'] = company ? String(company.tradingName ?? company.legalName) : await productName();
  // The company's own sign-off for messages (#71), empty when it has none.
  if (company) values['company.signature'] = String((company.brand as Plain | undefined)?.signature ?? '');
  if (input.driverId && Types.ObjectId.isValid(input.driverId)) {
    const d = await Driver.findById(input.driverId).select('name phone').lean() as Plain | null;
    if (d) { values['driver.name'] = String(d.name); values['driver.phone'] = String(d.phone ?? ''); }
  }
  if (input.partyId && Types.ObjectId.isValid(input.partyId)) {
    const p = await Party.findById(input.partyId).select('name').lean() as Plain | null;
    if (p) values['customer.name'] = String(p.name);
  }
  for (const [k, v] of Object.entries(input.variables ?? {})) if (v !== undefined && v !== null) values[k] = String(v);
  return values;
}

/**
 * Sends what the company's notification rules say for an event: each rule's template on each of its
 * channels, to each of its recipients. Every message is recorded in the outbox first, then sent, so
 * nothing is lost if a provider is down; failures retry with back-off. Never throws for a send that
 * fails; an action is never undone because a message could not go.
 */
export async function dispatch(input: DispatchInput, { background = false }: { background?: boolean } = {}) {
  if (!(EVENTS as readonly string[]).includes(input.event)) throw new ValidationError(`Unknown event ${input.event}`);
  // An event of an area the company has switched off sends nothing (#56).
  const area = areaOfEvent(input.event);
  if (area && !(await isAreaOn(area))) return [];
  const rules = await NotificationRule.find({ event: input.event, status: 'active' }).lean() as Plain[];
  if (!rules.length) return [];
  const values = await valuesFor(input);
  const now = Date.now();
  const seen = new Set<string>();
  // Who gets what first, then the records: an attachment is only made when an e-mail has somewhere to go.
  const planned: Array<{ rule: Plain; template: Plain; channel: Channel; recipient: Recipient; to?: string }> = [];
  for (const rule of rules) {
    const recipients = await recipientsFor(rule, input);
    for (const entry of (rule.templates ?? []) as Array<{ channel: string; templateId?: unknown }>) {
      if (!(CHANNELS as readonly string[]).includes(entry.channel) || !entry.templateId) continue;
      const channel = entry.channel as Channel;
      const template = await MessageTemplate.findOne({ _id: entry.templateId, status: 'active' }).lean() as Plain | null;
      if (!template) continue;
      for (const recipient of recipients) {
        const to = addressOf(recipient, channel);
        const key = `${channel}:${to ?? recipient.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        planned.push({ rule, template, channel, recipient, to });
      }
    }
  }
  const { files: attachments, problem: attachmentProblem } = planned.some((p) => p.channel === 'email' && p.to)
    ? await attachmentNames(input.attachments) : { files: [], problem: undefined };
  const created: OutboundRecord[] = [];
  for (const { rule, template, channel, recipient, to } of planned) {
    const gaps = gapsIn([template.subject as string | undefined, String(template.body)], values, input.event);
    // A file that could not be made holds the e-mail back: "your invoice is attached" never goes without it (#359).
    const noFile = channel === 'email' && to && attachmentProblem;
    const held = !to ? noAddress(recipient, channel)
      : gaps.length ? `Not sent: ${gaps.map((g) => `{{${g}}}`).join(', ')} had no value for this event, so the message would have had a gap. Correct the template "${String(template.name)}", then send it again from the record.`
      : noFile ? `Not sent: ${attachmentProblem}. Send it again from the record once the file can be made.`
      : undefined;
    created.push((await OutboundMessage.create({
      event: input.event, channel, to, toName: recipient.name,
      subject: template.subject ? render(String(template.subject), values) : undefined,
      body: render(String(template.body), values),
      attachments: channel === 'email' && attachments.length ? attachments : undefined,
      whatsapp: channel === 'whatsapp' ? useForCompanyTemplate(template.providerTemplateId, (text) => render(text, values)) : undefined,
      status: held ? (noFile && !gaps.length ? 'failed' : 'skipped') : 'queued',
      note: held,
      heldBack: to && held ? true : undefined,
      nextAttemptAt: held ? undefined : new Date(now + Number(rule.delayMinutes ?? 0) * 60000),
      ruleId: rule._id as Types.ObjectId, templateId: template._id as Types.ObjectId, ref: input.ref, createdBy: input.actorId, at: new Date(now),
    })).toObject());
  }
  const due = created.filter((m) => m.status === 'queued' && m.nextAttemptAt! <= new Date());
  if (background) {
    track((async () => { for (const message of due) await deliver(message._id); })());
    return created.map(present);
  }
  for (const message of due) await deliver(message._id);
  return Promise.all(created.map(async (m) => present((await OutboundMessage.findById(m._id).lean())!)));
}

/** Sends begun by notify() that have not finished yet. */
const inFlight = new Set<Promise<void>>();
function track(run: Promise<void>) {
  const done: Promise<void> = run.catch((err: unknown) => { logger.error({ err }, 'Sending queued messages failed'); }).finally(() => { inFlight.delete(done); });
  inFlight.add(done);
}

/** Waits for the sends notify() started: for tests, and for a clean shutdown. */
export async function settleSends(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/**
 * For actions: records the event's messages in the outbox, then sends them without holding the action
 * up. A slow or failing provider never fails the action; what does not go is retried by the worker.
 * Only logs when the messages could not even be prepared.
 */
export async function notify(input: DispatchInput): Promise<void> {
  try { await dispatch(input, { background: true }); } catch (err) { logger.error({ err, event: input.event }, 'Messages for an event could not be prepared'); }
  for (const listener of listeners.get(input.event) ?? []) {
    try { await listener(input); } catch (err) { logger.error({ err, event: input.event }, 'Work that follows an event failed'); }
  }
}

type Listener = (input: DispatchInput) => Promise<void>;
const listeners = new Map<string, Listener[]>();

/**
 * Work another area does when something happens, after its messages (billing drafts an invoice when a trip closes).
 * A listener that fails is logged; it never undoes the step or stops the other listeners.
 */
export function onEvent(event: DispatchInput['event'], listener: Listener) {
  listeners.set(event, [...(listeners.get(event) ?? []), listener]);
}

/**
 * One message to one person, outside the notification rules: what an approval level's channels ask for.
 * Recorded in the outbox and retried like the rest; someone with no address shows there as skipped.
 */
export async function notifyPerson(input: { event: string; channel: Channel; recipient: Recipient; subject?: string; body: string; ref?: { kind: string; id: string }; actorId?: string }): Promise<void> {
  const { channel, recipient } = input;
  try {
    const to = addressOf(recipient, channel);
    const now = new Date();
    const message = await OutboundMessage.create({
      event: input.event, channel, to, toName: recipient.name, subject: channel === 'email' ? input.subject : undefined, body: input.body,
      status: to ? 'queued' : 'skipped', note: to ? undefined : noAddress(recipient, channel), nextAttemptAt: to ? now : undefined,
      ref: input.ref, createdBy: input.actorId, at: now,
    });
    if (to) track(deliver(message._id).then(() => undefined));
  } catch (err) {
    logger.error({ err, event: input.event }, 'A message could not be prepared');
  }
}

/**
 * The files to attach. Making one (a printout) is tried twice; if it still fails, or a file is gone, the problem
 * is returned so the e-mails are held back with it in the outbox, never sent without the file (#359).
 */
async function attachmentNames(given: DispatchInput['attachments']): Promise<{ files: Array<{ fileId: Types.ObjectId; name: string }>; problem?: string }> {
  const files: Array<{ fileId: Types.ObjectId; name: string }> = [];
  let list: Array<{ fileId: string }> | null | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      list = typeof given === 'function' ? await given() : given;
      break;
    } catch (err) {
      logger.error({ err, attempt }, 'An attachment could not be made');
      if (attempt >= 2) return { files, problem: `the attachment could not be made (${err instanceof Error ? err.message : String(err)})` };
    }
  }
  for (const a of list ?? []) {
    const file = Types.ObjectId.isValid(a.fileId) ? await StoredFile.findById(a.fileId).select('name').lean() : null;
    if (!file) return { files, problem: 'an attachment is no longer stored' };
    files.push({ fileId: file._id, name: file.name });
  }
  return { files };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

async function loadAttachments(list: OutboundRecord['attachments']): Promise<MailAttachment[]> {
  const out: MailAttachment[] = [];
  for (const a of list ?? []) {
    const file = a.fileId ? await StoredFile.findById(a.fileId).lean() : null;
    if (!file) throw new Error(`Attachment ${a.name} is no longer available`);
    out.push({ filename: file.name, contentType: file.mime, content: await readAll(await (await storeOf(file)).open(file.key)) });
  }
  return out;
}

/**
 * Sends one queued message, once: it is claimed first, so two workers (or two API instances) never
 * send it twice. `override` carries text the outbox does not keep (one-time links); `sender` sends on a
 * given connection instead of the channel's current one; `once` makes a failure final (no retries).
 */
interface DeliverOptions { override?: { text: string; attachments?: MailAttachment[] }; sender?: Sender; once?: boolean }
async function deliver(id: Types.ObjectId, { override, sender, once }: DeliverOptions = {}): Promise<OutboundRecord | null> {
  const now = new Date();
  const message = await OutboundMessage.findOneAndUpdate(
    { _id: id, status: 'queued' }, { $set: { status: 'sending', leaseUntil: new Date(now.getTime() + LEASE_MS) } }, { returnDocument: 'after' },
  ).lean();
  if (!message) return null;
  const attempts = message.attempts + 1;
  // A slow send (large attachments, a slow server) keeps its claim, so no other worker sends it again meanwhile (#358).
  const renew = setInterval(() => {
    void OutboundMessage.updateOne({ _id: id, status: 'sending' }, { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } }).catch(() => undefined);
  }, LEASE_MS / 4);
  renew.unref();
  let via: Sender | undefined;
  let result: Awaited<ReturnType<NonNullable<Sender['send']>>> | undefined;
  let failure: unknown;
  let sentAs: string | undefined;
  // Only getting the message out is in here: what happens after the provider took it is bookkeeping, and a
  // bookkeeping error must never make a sent message look failed and go again (#357).
  try {
    via = sender ?? await senderFor(message.channel);
    if (!via.simulated && via.send) {
      const connectionId = via.connection?._id as Types.ObjectId | undefined;
      const text = override?.text ?? message.body;
      const attachments = override?.attachments ?? (message.attachments?.length ? await loadAttachments(message.attachments) : undefined);
      // WhatsApp after the 24 hours needs an approved template (#112).
      const whatsapp = message.channel === 'whatsapp' && connectionId ? await outboxPlan(connectionId, message.to!, text, message.whatsapp as WaUse | undefined) : undefined;
      sentAs = whatsapp?.note;
      result = await via.send({ to: message.to!, subject: message.subject, text, attachments, ...(whatsapp ? { whatsapp } : {}) });
    }
  } catch (err) {
    failure = err;
  } finally {
    clearInterval(renew);
  }
  const connectionId = via?.connection?._id as Types.ObjectId | undefined;
  if (via && (via.simulated || !via.send)) {
    return record(id, { $set: { status: 'simulated', note: via.simulated, connectionId }, $unset: { leaseUntil: 1, nextAttemptAt: 1 } });
  }
  if (result) {
    if (connectionId) await Connection.updateOne({ _id: connectionId }, { $set: { lastUsedAt: new Date() } }).catch((err: unknown) => logger.warn({ err }, 'Could not note when a connection was last used'));
    return record(id, {
      // The note says how it went when not word for word (a WhatsApp template, shortened), else it is cleared.
      $set: { status: result.simulated ? 'simulated' : 'sent', attempts, sentAt: new Date(), providerRef: result.providerRef, connectionId, ...(result.simulated ? { note: 'Sent through a simulated provider' } : sentAs ? { note: sentAs } : {}) },
      $unset: { leaseUntil: 1, nextAttemptAt: 1, ...(result.simulated || sentAs ? {} : { note: 1 }) },
    });
  }
  const error = plainError(scrub(failure instanceof Error ? failure.message : String(failure), via?.connection));
  // A one-time link is not kept, so the worker could not send it again: it fails at once and the note says what to do (#237).
  // Every other message, approvals and money notices included, is retried with back-off.
  const giveUp = once || attempts >= RETRY_MINUTES.length || Boolean(message.sensitive);
  const note = message.sensitive && !once ? `${error}. Not retried: it held a one-time link, which is not kept. Send a new one (Forgot password, Resend invitation).` : error;
  if (connectionId) await Connection.updateOne({ _id: connectionId }, { $set: { lastError: { at: new Date(), message: error } } }).catch(() => undefined);
  logger.warn({ outboxId: String(id), channel: message.channel, attempts, error }, giveUp ? 'Message failed; giving up' : 'Message failed; will retry');
  return record(id, giveUp
    ? { $set: { status: 'failed', attempts, note, connectionId }, $unset: { leaseUntil: 1, nextAttemptAt: 1 } }
    : { $set: { status: 'queued', attempts, note, connectionId, nextAttemptAt: new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * 60000) }, $unset: { leaseUntil: 1 } });
}

/** Network errors in words the office can act on, the technical detail kept after them. */
const NETWORK: Array<[RegExp, string]> = [
  [/ECONNREFUSED/, 'The server refused the connection: check its address and port'],
  [/ETIMEDOUT|ESOCKETTIMEDOUT|timed? ?out/i, 'The server did not answer in time'],
  [/ENOTFOUND|EAI_AGAIN/, 'The server\'s address could not be found: check it'],
  [/ECONNRESET|EPIPE/, 'The connection was cut off'],
  [/EAUTH|535|Invalid login/i, 'The server refused the user name or password'],
];
function plainError(message: string): string {
  const known = NETWORK.find(([re]) => re.test(message));
  return known ? `${known[1]} (${message})` : message;
}

/**
 * Writes a send's result, trying again over a short database blip. If it still can't be written, the message
 * stays claimed until its lease runs out; it is logged with the provider's reference so it can be traced.
 */
async function record(id: Types.ObjectId, update: Record<string, unknown>): Promise<OutboundRecord | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await OutboundMessage.findByIdAndUpdate(id, update, { returnDocument: 'after' }).lean();
    } catch (err) {
      if (attempt >= 3) {
        logger.error({ err, outboxId: String(id), update }, 'The result of a send could not be recorded');
        return null;
      }
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

/**
 * Sends what is due: new messages whose delay has passed, retries whose wait is over, and any a crashed worker
 * left half-sent. A half-sent one counts as an attempt, so a message that crashes the worker every time ends as
 * failed instead of looping (#358).
 */
export async function processDue(limit = 25): Promise<number> {
  const now = new Date();
  const stale = await OutboundMessage.find({ status: 'sending', leaseUntil: { $lt: now } }).select('_id attempts sensitive').lean();
  for (const m of stale) {
    const attempts = m.attempts + 1;
    // A one-time link is not kept, so it can't go again; a message cut off too often stops.
    const giveUp = m.sensitive || attempts >= RETRY_MINUTES.length;
    const note = m.sensitive ? 'The send was cut off before it finished, and it held a one-time link, which is not kept. Send a new one.'
      : giveUp ? 'The send was cut off before it finished, too many times. It may or may not have gone: check with the person before sending it again.'
      : 'The last attempt was cut off before it finished; trying again.';
    await OutboundMessage.updateOne({ _id: m._id, status: 'sending', leaseUntil: { $lt: now } }, giveUp
      ? { $set: { status: 'failed', attempts, note }, $unset: { leaseUntil: 1, nextAttemptAt: 1 } }
      : { $set: { status: 'queued', attempts, note, nextAttemptAt: now }, $unset: { leaseUntil: 1 } });
  }
  const due = await OutboundMessage.find({ status: 'queued', nextAttemptAt: { $lte: now } }).sort({ nextAttemptAt: 1 }).limit(limit).select('_id').lean();
  let sent = 0;
  for (const m of due) if (await deliver(m._id)) sent += 1;
  return sent;
}

let worker: NodeJS.Timeout | undefined;
/** Runs processDue every `intervalMs` in this process. Safe on several instances: each message is claimed before sending. */
export function startOutboxWorker(intervalMs = 30000) {
  if (worker) return;
  worker = setInterval(() => { void forEachCompany(() => processDue(), (err, t) => logger.error({ err, company: t.slug }, 'Outbox worker failed')); }, intervalMs);
  worker.unref();
}
export function stopOutboxWorker() { if (worker) clearInterval(worker); worker = undefined; }

/** Sends a copy of a message again, now. One-time links are never resent; send a new one instead. */
export async function resend(id: string, actorId?: string) {
  const original = await OutboundMessage.findById(id).lean();
  if (!original) throw new NotFoundError('Message not found');
  if (original.sensitive) throw new ConflictError('This e-mail held a one-time link, so it is not kept and cannot be resent. Send a new one, e.g. with "Forgot password" or "Resend invitation".');
  if (original.status === 'queued' || original.status === 'sending') throw new ConflictError('This message is still being sent');
  if (!original.to) throw new ConflictError(original.note ?? 'This message has no recipient address');
  if (original.heldBack) throw new ConflictError(`${original.note ?? 'This message was held back.'}`);
  const copy = await OutboundMessage.create({
    event: original.event, channel: original.channel, to: original.to, toName: original.toName, subject: original.subject, body: original.body,
    attachments: original.attachments, status: 'queued', nextAttemptAt: new Date(), ruleId: original.ruleId, templateId: original.templateId,
    ref: original.ref, resentFromId: original._id, createdBy: actorId, at: new Date(),
  });
  await deliver(copy._id);
  return present((await OutboundMessage.findById(copy._id).lean())!);
}

const testText = (product: string) => `This is a test message from ${product}. If you received it, this connection works.`;

/** "Send a test message" on a message connection, switched on or not. The result is kept on the connection and in the outbox. */
export async function testConnection(connection: Plain, to: string, actorId?: string) {
  const channel = connection.kind as Channel;
  if (!isAddressFor(channel, to)) throw new ValidationError('Check the address', { to: [channel === 'email' ? 'An e-mail address' : 'A phone number in international format: + and the country code first'] });
  const product = await productName();
  const message = await OutboundMessage.create({
    event: 'connection.test', channel, to, subject: channel === 'email' ? `${product} test message` : undefined, body: testText(product),
    status: 'queued', nextAttemptAt: new Date(), connectionId: connection._id as Types.ObjectId, ref: { kind: 'connections', id: String(connection._id) }, createdBy: actorId, at: new Date(),
  });
  // One attempt, on this connection, whether or not it is switched on.
  const result = await deliver(message._id, { sender: senderOn(connection), once: true });
  const ok = result?.status === 'sent' || result?.status === 'simulated';
  const note = result?.note;
  const lastTest = { at: new Date(), ok, to, message: ok ? (result!.status === 'simulated' ? `Simulated: ${note ?? 'nothing was sent'}` : `Sent to ${to}`) : note };
  await Connection.updateOne({ _id: connection._id }, { $set: { lastTest } });
  return { ok, status: ok ? result!.status : 'failed', note, message: present((await OutboundMessage.findById(message._id).lean())!) };
}
setMessageTest(testConnection);

/** Messages sent outside the notification rules, named as people say them. */
const OTHER_EVENTS: Record<string, string> = {
  account: 'An invitation or password reset', 'connection.test': 'A test message', 'approval.waiting': 'A decision is waiting',
};
/** The event in words, as the template screen names it (#365). */
export const eventLabel = (event: string) => EVENT_NAMES[event as (typeof EVENTS)[number]] ?? OTHER_EVENTS[event] ?? event.replace(/[._]/g, ' ').replace(/^./, (c) => c.toUpperCase());

export function present(m: OutboundRecord) {
  return {
    id: String(m._id), event: m.event, eventLabel: eventLabel(m.event), channel: m.channel, channelLabel: CHANNEL_LABEL[m.channel], to: m.to, toName: m.toName,
    subject: m.subject, body: m.body, attachments: (m.attachments ?? []).map((a) => a.name),
    status: m.status, note: m.note, attempts: m.attempts, nextAttemptAt: m.nextAttemptAt, providerRef: m.providerRef, sentAt: m.sentAt,
    connectionId: m.connectionId ? String(m.connectionId) : undefined, ref: m.ref, resentFromId: m.resentFromId ? String(m.resentFromId) : undefined,
    resendable: !m.sensitive && !m.heldBack && Boolean(m.to) && !['queued', 'sending'].includes(m.status), at: m.at,
    ruleId: m.ruleId ? String(m.ruleId) : undefined, templateId: m.templateId ? String(m.templateId) : undefined,
  };
}

export interface OutboxQuery { page: number; limit: number; status?: string; channel?: string; event?: string; search?: string }
export async function listOutbox(q: OutboxQuery) {
  const filter: Plain = {};
  if (q.status) filter.status = q.status;
  if (q.channel) filter.channel = q.channel;
  if (q.event) filter.event = q.event;
  if (q.search) filter.$or = ['to', 'toName', 'subject'].map((f) => ({ [f]: { $regex: q.search!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }));
  const [rows, total] = await Promise.all([
    OutboundMessage.find(filter).sort({ at: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    OutboundMessage.countDocuments(filter),
  ]);
  return { data: rows.map(present), total, page: q.page, limit: q.limit };
}

/** One message, with the template and rule that made it named, for the outbox drawer (#366). */
export async function getOutboxMessage(id: string) {
  const m = await OutboundMessage.findById(id).lean();
  if (!m) throw new NotFoundError('Message not found');
  const [template, rule] = await Promise.all([
    m.templateId ? MessageTemplate.findById(m.templateId).select('name code').lean() : null,
    m.ruleId ? NotificationRule.findById(m.ruleId).select('name code').lean() : null,
  ]);
  return { ...present(m), templateName: template ? String(template.name) : undefined, ruleName: rule ? String(rule.name) : undefined };
}

/**
 * E-mails sent with `sendMail` (resets, invitations) go through here too: on the e-mail connection,
 * recorded in the outbox. Their text holds a one-time link, so it is sent but never kept or resent.
 */
async function routeAccountMail(m: MailMessage): Promise<boolean> {
  const sensitive = m.sensitive ?? !m.event;
  // Without the database (start-up, some tests) there is no outbox: send on the server's settings, if any.
  if (mongoose.connection.readyState !== 1) {
    const smtp = serverSmtp();
    if (!smtp) return false;
    try { await sendOverSmtp(smtp, m); return true; } catch (err) { logger.error({ err, subject: m.subject }, 'E-mail delivery failed'); return false; }
  }
  try {
    const record = await OutboundMessage.create({
      event: m.event ?? 'account', channel: 'email', to: m.to, subject: m.subject, body: sensitive ? HIDDEN_BODY : m.text,
      status: 'queued', nextAttemptAt: new Date(), sensitive, at: new Date(),
    });
    const result = await deliver(record._id, { override: { text: m.text, attachments: m.attachments } });
    return result?.status === 'sent';
  } catch (err) {
    logger.error({ err, subject: m.subject }, 'E-mail could not be recorded or sent');
    return false;
  }
}
routeMail(routeAccountMail);

