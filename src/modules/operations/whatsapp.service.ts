import { decideWriteOff } from './undelivered.service.js';
import { z } from 'zod';
import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { ForbiddenError, ServiceUnavailableError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import type { Plain } from '../../core/masters/types.js';
import { permissionChecker } from '../../middleware/authorize.js';
import { Driver } from '../drivers/models/driver.model.js';
import { Currency } from '../finance/models/currency.model.js';
import { Role } from '../roles/role.model.js';
import { onInbound, openConnection } from '../connections/connections.service.js';
import type { InboundMessage, MessageSender } from '../../core/connections/index.js';
import { upload } from '../files/files.service.js';
import { noteReply } from '../messaging/whatsapp/service.js';
import { User } from '../users/user.model.js';
import { redeem, redeemByLabel, type Redeemed } from './actionTokens.js';
import { sendWhatsApp } from './marichiTalks.js';
import { phoneForms } from '../messaging/whatsapp/state.js';
import { acknowledgeDocument, decideShortage, markDone, returnDocument, sendDocument } from './cargo.service.js';
import { recordDelivery, recordLoading } from './consignments.service.js';
import { decideExpense, recordExpense } from './expenses.service.js';
import { decideRequest, issueRequest } from './funding.service.js';
import { Trip } from './models/trip.model.js';
import * as Schemas from './operations.schema.js';
import { deskOf, refuse, type OpsContext } from './support.js';
import { dispatchTrip, driverTripNow } from './trips.service.js';
import type * as S from './operations.schema.js';
import { answerAboutPhoto, sortOutPhoto } from './whatsappPapers.js';
import { simulatorOn } from '../../core/tenancy/settings.js';
import { currentTenant } from '../../core/tenancy/context.js';

/** The driver's open trip, which a WhatsApp message without a trip is filed against. */
async function openTripOf(driverId: unknown) {
  const trip = await driverTripNow(driverId);
  return trip ? String(trip._id) : undefined;
}

/** Staff act as a driver's WhatsApp from the app: the simulated phone. */
export async function simulate(input: S.SimulateInput, ctx: OpsContext) {
  if (!simulatorOn()) throw new ForbiddenError('The simulated driver phone is switched off');
  const tripId = input.tripId ?? (await openTripOf(input.driverId));
  const as = { ...ctx, asDriver: true, simulated: true };
  // The simulated phone behaves as WhatsApp does: a reply to the bot's question answers it (#135 Part 2).
  if (!input.file && (await answerAboutPhoto(input.driverId, input.text, as))) return { answered: true };
  const doc = await sendDocument({ driverId: input.driverId, tripId, kind: input.kind ?? 'other', note: input.text, file: input.file, reading: input.reading, channel: 'whatsapp', holdReply: true }, as);
  // One reply per photo (#102): the consignment it was filed on, the question about it, or else the usual one.
  if (!(await sortOutPhoto(doc as Plain, as))) await acknowledgeDocument(input.driverId, input.kind ?? 'other', (doc as Plain).reading as Plain | undefined, new Date(), as);
  return doc;
}

/** A driver's WhatsApp message, filed on the trip they are on (or the one waiting to be settled). */
async function fileDriverMessage(driver: { _id: unknown; name?: unknown }, message: { kind: S.InboundInput['kind'] | 'other'; text?: string; file?: S.InboundInput['media'] }) {
  const tripId = await openTripOf(driver._id);
  // As the driver, so a photo stored for them can be attached.
  const ctx = { ...driverContext(String(driver.name)), driverId: String(driver._id) };
  // A reply to the bot's question about a photo answers it, rather than being filed as a message (#135 Part 2).
  if (!message.file && (await answerAboutPhoto(driver._id, message.text, ctx))) return { id: undefined };
  const doc = await sendDocument({ driverId: String(driver._id), tripId, kind: message.kind ?? 'other', note: message.text, file: message.file, channel: 'whatsapp', holdReply: true }, ctx);
  if (!(await sortOutPhoto(doc as Plain, ctx))) await acknowledgeDocument(driver._id, message.kind ?? 'other', (doc as Plain).reading as Plain | undefined, new Date(), ctx);
  return doc;
}

/**
 * Replies through a WhatsApp connection (#98: Meta's Cloud API, Twilio) reach the app the same way: a
 * driver's message is filed on their trip. Messages from numbers that are not a driver are only logged.
 */
onInbound(async (kind, connection, result) => {
  if (kind !== 'whatsapp') return;
  for (const m of result.messages ?? []) {
    // Any message opens the sender's 24 hours again (#112).
    await noteReply(m.from, m.at);
    const phones = phoneVariants(m.from);
    // A tapped button is an answer first, whoever else the number belongs to: an approver who is also a driver
    // still approves (#279). Its own token when the service sends it back, else its text and the message it answers (#276).
    if (m.kind === 'button' && (await answerButton(m, phones))) continue;
    const driver = await Driver.findOne({ status: 'active', $or: [{ whatsapp: { $in: phones } }, { phone: { $in: phones } }] }).select('_id name').lean();
    if (!driver) {
      logger.info({ from: m.from }, 'WhatsApp reply from a number that is not a driver');
      continue;
    }
    if (m.media) {
      // A photo is fetched with the connection's key and filed on the trip, its caption as the note (#112).
      try {
        const file = await keepPhoto(connection, driver._id, m.media);
        await fileDriverMessage(driver, { kind: 'other', text: m.media.caption ?? m.text, file: { fileId: file.id } as never });
        continue;
      } catch (err) {
        logger.warn({ err, from: m.from }, 'A photo sent on WhatsApp could not be fetched');
        await fileDriverMessage(driver, { kind: 'other', text: `${m.text ?? 'Sent a photo on WhatsApp'} (the photo could not be fetched: ${(err as Error).message})` });
        continue;
      }
    }
    await fileDriverMessage(driver, { kind: 'other', text: m.text ?? 'Sent a message on WhatsApp' });
  }
});

/**
 * Runs the command of a tapped approval button, as the person it was sent to. False when the tap is not one of
 * those (a driver's "Send it now"), so it is handled as an ordinary message.
 */
async function answerButton(m: InboundMessage, phones: string[]): Promise<boolean> {
  const offered = m.buttonRef && !/^(b\d|reply-\d)$/.test(m.buttonRef) ? await redeem(m.buttonRef, phones) : null;
  const found: Redeemed = offered ?? (m.text ? await redeemByLabel(m.text, phones, m.replyTo) : null);
  if (!found) return false;
  if ('ambiguous' in found) {
    // Two requests wait under the same button: deciding either could be the wrong one.
    await sendWhatsApp({ to: m.from, text: `More than one request is waiting for your "${m.text}", and this reply does not say which. Please decide it in the app, or tap the button on the message itself.` });
    return true;
  }
  const ctx = await staffContext(found.userId);
  if (!ctx) return false;
  try {
    await executeCommand(found.command, ctx);
  } catch (err) {
    logger.warn({ err, from: m.from }, 'A WhatsApp button could not be carried out');
    await sendWhatsApp({ to: m.from, text: `That could not be done: ${(err as Error).message}` });
  }
  return true;
}

/** Fetches a photo from the WhatsApp service and stores it like any upload, for the driver, in the owner's name. */
async function keepPhoto(connection: Plain, driverId: unknown, media: { ref: string; mime?: string; filename?: string }) {
  const opened = openConnection<'whatsapp'>(connection);
  const sender = opened?.capability as MessageSender | undefined;
  if (!sender?.media) throw new Error('this WhatsApp service gives no photos');
  const { body, mime } = await sender.media(media.ref);
  const owner = await ownerId();
  if (!owner) throw new Error('no owner to store it for');
  const ext = (media.mime ?? mime).split('/')[1]?.replace('jpeg', 'jpg') ?? 'jpg';
  return upload(body, media.filename ?? `whatsapp-photo.${ext}`, { userId: owner, driverId: String(driverId), can: () => true });
}

async function ownerId() {
  const role = await Role.findOne({ key: 'owner' }).select('_id').lean();
  const user = role ? await User.findOne({ roleIds: role._id, status: 'active' } as Record<string, unknown>).sort({ createdAt: 1 }).select('_id').lean() : null;
  return user ? String(user._id) : undefined;
}

/** A system context for a driver's own WhatsApp message: it may only file the driver's documents. */
const driverContext = (name: string): OpsContext => ({ name, desk: 'driver', asDriver: true, roles: [], can: (resource, action) => resource === 'driver-documents' && action === 'create' });

async function staffContext(userId: unknown): Promise<OpsContext | null> {
  const user = await User.findById(userId).select('name status roleIds').lean();
  if (!user || user.status !== 'active') return null;
  const roles = await Role.find({ _id: { $in: user.roleIds ?? [] }, status: 'active' }).select('key permissions').lean();
  const permissions = roles.flatMap((r) => (r.permissions ?? []).map((p) => ({ resource: p.resource, actions: [...p.actions] })));
  return { actorId: String(user._id), name: user.name, desk: deskOf(roles.map((r) => r.key)), can: permissionChecker(permissions), roles: roles.map((r) => String(r.key)) };
}

/** Every form the number may be saved in, local ones included, so a driver saved as "0971…" is found from "+260971…" (#363). */
const phoneVariants = (phone: string) => [...new Set([phone, phone.replace(/^\+/, ''), `+${phone.replace(/^\+/, '')}`, ...phoneForms(phone)])];

const webhookSecret = () => {
  const tenant = currentTenant();
  if (tenant.isDefault) return env.MARICHI_TALKS_WEBHOOK_SECRET;
  const own = process.env[`MARICHI_TALKS_WEBHOOK_SECRET_${tenant.slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`];
  return own && own.length >= 16 ? own : undefined;
};

/** Compares secrets in constant time (hashing first so different lengths compare safely). */
const sameSecret = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * A message from Marichi Talks. From a driver: filed as a document on the open trip. A tapped button:
 * its one-time token runs the command it was sent with, as the person it was sent to.
 * The body format is provisional until the Marichi Talks webhook format is known.
 */
export async function inbound(secret: string | undefined, body: S.InboundInput) {
  // Each company has its own secret (multi-tenant): the first company's is MARICHI_TALKS_WEBHOOK_SECRET; another's is
  // MARICHI_TALKS_WEBHOOK_SECRET_<CODE>, so knowing one company's secret never opens another's webhook.
  const expected = webhookSecret();
  if (!expected) throw new ServiceUnavailableError('The WhatsApp webhook is not configured');
  if (!sameSecret(secret ?? '', expected)) throw new ForbiddenError('Wrong webhook secret');
  const phones = phoneVariants(body.from);
  if (body.buttonToken) {
    // A button first, whoever else the number belongs to (#279): only one the server sent to this number, unused and
    // unexpired, runs, as the person it was sent to.
    const offered = await redeem(body.buttonToken, phones);
    const ctx = offered ? await staffContext(offered.userId) : null;
    if (!offered || !ctx) throw new ForbiddenError('This button is not valid for this number, or was already used');
    return { handled: 'command', result: await executeCommand(offered.command, ctx) };
  }
  const driver = await Driver.findOne({ status: 'active', $or: [{ whatsapp: { $in: phones } }, { phone: { $in: phones } }] }).select('_id name').lean();
  if (driver) {
    const doc = await fileDriverMessage(driver, { kind: body.kind ?? 'other', text: body.text, file: body.media });
    return { handled: 'driver-document', id: doc.id };
  }
  logger.warn({ from: body.from }, 'WhatsApp message from an unknown number ignored');
  return { handled: 'ignored' };
}

const minorOf = async (amount: number, code: string) => {
  const currency = await Currency.findOne({ code: code.toUpperCase(), status: 'active' }).lean();
  if (!currency) throw refuse(`Unknown currency ${code}.`);
  return { amountMinor: Math.round(amount * 10 ** Number(currency.minorUnits ?? 2)), currencyId: String(currency._id) };
};

/** Runs a message button's command, e.g. an owner approving a request on WhatsApp. */
export async function executeCommand(command: Plain, ctx: OpsContext): Promise<unknown> {
  const via = { via: 'whatsapp' as const };
  const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) throw new ValidationError('This button no longer matches the record', z.flattenError(result.error));
    return result.data;
  };
  switch (command.type) {
    case 'request.decide': return decideRequest(String(command.id), parse(Schemas.decideSchema, { approve: command.approve, note: command.note || undefined, ...via }), ctx);
    case 'request.issue': return issueRequest(String(command.id), parse(Schemas.issueSchema, { paymentMethodId: command.paymentMethodId, reference: command.reference, station: command.station, ...via }), ctx);
    case 'expense.decide': return decideExpense(String(command.id), parse(Schemas.expenseDecisionSchema, { approve: command.approve, reason: command.reason || undefined, ...via }), ctx);
    case 'expense.record': {
      const amount = await minorOf(Number(command.amount), String(command.currency ?? ''));
      return recordExpense(parse(Schemas.expenseSchema, { driverId: command.driverId, tripId: command.tripId, categoryId: command.categoryId, amount, receiptNo: command.receiptNo, docId: command.docId }), ctx);
    }
    case 'shortage.decide': return decideShortage(String(command.consignmentId), parse(Schemas.shortageDecisionSchema, { charge: command.charge, note: command.note || undefined, ...via }), ctx);
    case 'writeoff.decide': return decideWriteOff(String(command.consignmentId), parse(Schemas.writeOffDecisionSchema, { approve: command.approve, note: command.note || undefined, ...via }), ctx);
    case 'doc.done': return markDone(String(command.docId), ctx);
    case 'doc.return': return returnDocument(String(command.docId), parse(Schemas.reasonSchema, { reason: command.reason }), ctx);
    case 'load.record': {
      const { type: _type, ...rest } = command;
      return recordLoading(parse(Schemas.loadingSchema, rest), ctx);
    }
    case 'delivery.record': {
      const { type: _type, consignmentId, ...rest } = command;
      return recordDelivery(String(consignmentId), parse(Schemas.deliverySchema, rest), ctx);
    }
    case 'trip.dispatch': return dispatchTrip(String(command.tripId), ctx);
    default: throw refuse('This button cannot be answered on WhatsApp.');
  }
}
