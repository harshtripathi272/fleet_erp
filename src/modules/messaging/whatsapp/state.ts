import { Schema } from 'mongoose';
import { model } from '../../../core/tenancy/model.js';
import type { WhatsAppDelivery } from '../../../core/connections/index.js';
import { regional } from '../../../core/format/regional.js';
import { CARRIER, type WaUse, asVariable, carrierText, waTemplate } from './templates.js';

/**
 * What the app knows about WhatsApp beyond the message itself (#112): when each number last wrote (the
 * 24-hour window), and each template's standing at Meta, per connection.
 */
const contactSchema = new Schema({
  phone: { type: String, required: true },
  lastInboundAt: { type: Date, required: true },
}, { versionKey: false });
contactSchema.index({ phone: 1 }, { unique: true });
export const WaContact = model('WaContact', contactSchema);

export const TEMPLATE_STATUSES = ['not_submitted', 'pending', 'approved', 'rejected', 'paused', 'disabled'] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];
const templateStateSchema = new Schema({
  connectionId: { type: Schema.Types.ObjectId, ref: 'Connection', required: true },
  name: { type: String, required: true },
  language: { type: String, required: true },
  status: { type: String, enum: TEMPLATE_STATUSES, default: 'not_submitted' },
  reason: String,
  metaId: String,
  submittedAt: Date,
  checkedAt: Date,
}, { versionKey: false });
templateStateSchema.index({ connectionId: 1, name: 1, language: 1 }, { unique: true });
export const WaTemplateState = model('WaTemplateState', templateStateSchema);

const WINDOW_MS = 24 * 3600_000;
export const digitsOf = (phone: string) => phone.replace(/[^\d]/g, '');

/**
 * A number in one international form, digits only (#363): "+91 98…", "0091 98…", "098…" and "98…" are the same
 * phone for a company whose country code is +91. WhatsApp reports senders internationally, while drivers are
 * often saved with the local number, so both sides are compared in this form.
 */
export function internationalDigits(phone: string, countryCode = regional().phoneCountryCode): string {
  const raw = phone.trim();
  const digits = digitsOf(raw);
  const cc = digitsOf(countryCode ?? '');
  if (raw.startsWith('+')) return digits;
  if (digits.startsWith('00')) return digits.slice(2);
  if (!cc) return digits;
  if (digits.startsWith('0')) return cc + digits.replace(/^0+/, '');
  if (digits.startsWith(cc) && digits.length >= 11) return digits;
  return cc + digits;
}

/** The forms a number may have been saved in: international with and without +, and the local ones (#363). */
export function phoneForms(phone: string): string[] {
  const intl = internationalDigits(phone);
  const cc = digitsOf(regional().phoneCountryCode ?? '');
  const national = cc && intl.startsWith(cc) ? intl.slice(cc.length) : undefined;
  return [...new Set([phone, intl, `+${intl}`, ...(national ? [national, `0${national}`] : [])])];
}

/** A message from this number opens its 24 hours again. */
export async function noteInbound(phone: string, at = new Date()) {
  await WaContact.updateOne({ phone: internationalDigits(phone) }, { $max: { lastInboundAt: at } }, { upsert: true });
}

async function approved(connectionId: unknown, name: string) {
  return Boolean(await WaTemplateState.exists({ connectionId, name, status: 'approved' } as Record<string, unknown>));
}

/**
 * How one message goes out. Within 24 hours of the person's last message: as written (with its buttons).
 * Otherwise: its own approved template, else the carrier template, else as written, which WhatsApp then
 * refuses; the outbox then says which template to get approved.
 */
export async function planDelivery(input: { connectionId: unknown; to: string; text: string; buttons?: string[]; buttonIds?: string[]; use?: WaUse; company: string; link?: string }): Promise<WhatsAppDelivery> {
  // Kept under the international form; rows written before #363 are under the digits as given.
  const contact = await WaContact.findOne({ phone: { $in: [...new Set([internationalDigits(input.to), digitsOf(input.to)])] } }).sort({ lastInboundAt: -1 }).select('lastInboundAt').lean<{ lastInboundAt?: Date }>();
  const open = Boolean(contact?.lastInboundAt && Date.now() - contact.lastInboundAt.getTime() < WINDOW_MS);
  const own = input.use && waTemplate(input.use.template);
  const ids = input.buttonIds?.length ? { buttonIds: input.buttonIds } : {};
  const asTemplate = (name: string, body: string[]) => {
    const t = waTemplate(name)!;
    const buttons = t.buttons?.length ?? 0;
    return { name: t.name, language: t.language, header: [asVariable(input.company)], body: body.map(asVariable), buttons, ...(buttons && input.buttonIds?.length ? { payloads: input.buttonIds.slice(0, buttons) } : {}) };
  };
  const needed = own?.name ?? CARRIER;
  if (open) return { buttons: input.buttons, ...ids, needed };
  if (own && (await approved(input.connectionId, own.name))) {
    const template = asTemplate(own.name, input.use!.values);
    const cut = template.body.some((v, i) => v !== input.use!.values[i]);
    return { template, needed, note: `Sent as the ${own.name} template: more than 24 hours since this person last wrote${cut ? '; a long value was shortened to fit' : ''}.` };
  }
  if (await approved(input.connectionId, CARRIER)) {
    const carried = carrierText(input.text, input.link);
    const flat = input.text.replace(/\s*\n+\s*/g, ' · ').trim();
    return {
      template: asTemplate(CARRIER, [carried]), needed,
      note: `Sent as the ${CARRIER} template: more than 24 hours since this person last wrote${carried.length < flat.length ? `. It was longer than WhatsApp allows, so it was shortened to ${carried.length} characters with a link to the rest` : ''}.`,
    };
  }
  return { buttons: input.buttons, ...ids, needed };
}
