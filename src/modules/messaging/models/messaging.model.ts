import { Schema } from 'mongoose';
import { codeNameFields, uniqueIndex } from '../../../core/masters/define.js';
import { ObjectId, masterSchema, masterModel } from '../../../core/masters/schema.js';

export const MESSAGE_CHANNELS = ['whatsapp', 'sms', 'email'] as const;
export const AUDIENCES = ['driver', 'operations', 'finance', 'owner', 'customer', 'any'] as const;
export const BUTTON_ACTIONS = ['approve', 'reject', 'send_photo', 'open_link', 'reply'] as const;
export const EVENTS = [
  'trip.created', 'trip.dispatched', 'trip.arrived_loading', 'trip.loaded', 'trip.arrived_offloading', 'trip.delivered', 'trip.closed',
  'trip.load_returned', 'trip.load_transferred', 'trip.load_written_off',
  'consignment.loaded', 'consignment.delivered', 'consignment.pod_received', 'consignment.split',
  'fund_request.created', 'fund_request.approved', 'fund_request.rejected', 'fund_request.paid',
  'expense.submitted', 'expense.approved', 'expense.rejected',
  'document.expiring', 'document.expired', 'settlement.posted', 'nomination.sent', 'user.invited', 'password.reset',
  'invoice.sent', 'payment.received', 'statement.sent',
  'service.due',
] as const;
/** Each event as people say it: what has just happened. */
export const EVENT_NAMES: Record<(typeof EVENTS)[number], string> = {
  'trip.created': 'A trip is created', 'trip.dispatched': 'A trip leaves', 'trip.arrived_loading': 'A truck reaches loading',
  'trip.load_returned': 'A load is going back', 'trip.load_transferred': 'A load moves to another truck', 'trip.load_written_off': 'A load is written off',
  'service.due': 'A service is due on a truck',
  'consignment.loaded': 'A consignment is loaded', 'consignment.delivered': 'A consignment is delivered', 'consignment.pod_received': 'Proof of delivery comes in', 'consignment.split': "A consignment's drops change",
  'trip.loaded': 'A truck is loaded', 'trip.arrived_offloading': 'A truck reaches offloading', 'trip.delivered': 'A load is delivered',
  'trip.closed': 'A trip is closed', 'fund_request.created': 'Fuel or cash is requested', 'fund_request.approved': 'A request is approved',
  'fund_request.rejected': 'A request is rejected', 'fund_request.paid': 'A request is paid out', 'expense.submitted': 'An expense is sent in',
  'expense.approved': 'An expense is approved', 'expense.rejected': 'An expense is rejected', 'document.expiring': 'A document is about to expire',
  'document.expired': 'A document has expired', 'settlement.posted': 'A driver is settled', 'nomination.sent': 'A nomination goes to the customer',
  'user.invited': 'Someone is invited', 'password.reset': 'A password reset is asked for',
  'invoice.sent': 'An invoice or credit note is sent', 'payment.received': "A customer's payment is received", 'statement.sent': 'A customer statement is sent',
};
export const CHANNEL_NAMES: Record<(typeof MESSAGE_CHANNELS)[number], string> = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'E-mail' };
/** Placeholders a template may use, written {{name}}. */
export const VARIABLES = [
  'company.name', 'company.signature', 'user.name', 'driver.name', 'driver.phone', 'vehicle.registration', 'trailer.registration', 'trip.number',
  'route.name', 'place.name', 'customer.name', 'amount', 'currency', 'document.name', 'document.number', 'document.expiryDate', 'document.holder',
  'reason', 'link', 'date',
  'invoice.number', 'invoice.kind', 'invoice.total', 'invoice.due', 'payment.number', 'payment.amount', 'payment.invoices', 'statement.period', 'statement.balance',
] as const;


const TRIP_VALUES = ['trip.number', 'vehicle.registration', 'trailer.registration', 'route.name', 'driver.name', 'driver.phone', 'customer.name'] as const;
const MONEY_VALUES = ['amount', 'currency'] as const;
type Variable = (typeof VARIABLES)[number];
/**
 * What each event fills in, beyond company.name, company.signature, date and link, which every message has (#355).
 * A template may only use these, so a placeholder the event never supplies can't reach a customer as a gap.
 * It follows what the code passes with each event (operations/notices.ts, billing, compliance, maintenance).
 */
export const EVENT_VARIABLES: Record<(typeof EVENTS)[number], readonly Variable[]> = {
  'trip.created': TRIP_VALUES,
  'trip.dispatched': [...TRIP_VALUES, 'place.name'],
  'trip.arrived_loading': [...TRIP_VALUES, 'place.name'],
  'trip.arrived_offloading': [...TRIP_VALUES, 'place.name'],
  'trip.loaded': [...TRIP_VALUES, 'place.name', 'document.number'],
  'trip.delivered': [...TRIP_VALUES, 'place.name', 'document.number'],
  'trip.closed': [...TRIP_VALUES, 'place.name'],
  'trip.load_returned': [...TRIP_VALUES, 'place.name', 'reason'],
  'trip.load_transferred': [...TRIP_VALUES, 'place.name', 'reason'],
  'trip.load_written_off': [...TRIP_VALUES, 'reason'],
  'consignment.loaded': [...TRIP_VALUES, 'place.name', 'document.number'],
  'consignment.delivered': [...TRIP_VALUES, 'place.name', 'document.number'],
  'consignment.pod_received': [...TRIP_VALUES, 'place.name', 'document.number'],
  'consignment.split': TRIP_VALUES,
  'fund_request.created': [...TRIP_VALUES, ...MONEY_VALUES, 'reason'],
  'fund_request.approved': [...TRIP_VALUES, ...MONEY_VALUES, 'reason'],
  'fund_request.rejected': [...TRIP_VALUES, ...MONEY_VALUES, 'reason'],
  'fund_request.paid': [...TRIP_VALUES, ...MONEY_VALUES, 'document.number'],
  'expense.submitted': [...TRIP_VALUES, ...MONEY_VALUES, 'document.name', 'document.number', 'reason'],
  'expense.approved': [...TRIP_VALUES, ...MONEY_VALUES, 'document.name', 'document.number', 'reason'],
  'expense.rejected': [...TRIP_VALUES, ...MONEY_VALUES, 'document.name', 'document.number', 'reason'],
  'document.expiring': ['document.name', 'document.number', 'document.holder', 'document.expiryDate', 'vehicle.registration'],
  'document.expired': ['document.name', 'document.number', 'document.holder', 'document.expiryDate', 'vehicle.registration'],
  'settlement.posted': ['driver.name', 'driver.phone', ...MONEY_VALUES, 'trip.number', 'document.number'],
  'nomination.sent': ['customer.name', 'vehicle.registration', 'place.name', 'document.number'],
  'user.invited': ['user.name'],
  'password.reset': ['user.name'],
  'invoice.sent': ['customer.name', 'invoice.number', 'invoice.kind', 'invoice.total', 'invoice.due'],
  'payment.received': ['customer.name', 'payment.number', 'payment.amount', 'payment.invoices'],
  'statement.sent': ['customer.name', 'statement.period', 'statement.balance'],
  'service.due': ['vehicle.registration', 'document.name', 'reason'],
};
/** Every message has these. */
export const COMMON_VARIABLES = ['company.name', 'company.signature', 'date', 'link'] as const;
/** Company fields an event's record carries: {{trip.custom.x}} on trip events, and so on. */
export const EVENT_COMPANY_FIELDS: Partial<Record<(typeof EVENTS)[number], ReadonlyArray<'trip' | 'consignment' | 'request'>>> = Object.fromEntries(
  EVENTS.map((e) => [e, [
    ...(EVENT_VARIABLES[e].includes('trip.number') && e !== 'settlement.posted' ? ['trip' as const] : []),
    ...(/^(consignment\.(loaded|delivered|pod_received)|trip\.(loaded|delivered))$/.test(e) ? ['consignment' as const] : []),
    ...(e.startsWith('fund_request.') ? ['request' as const] : []),
  ]]),
);
/**
 * Values that are blank now and then for good reason (no trailer, no receipt number, no note); a message still goes
 * with them empty. Any other placeholder left empty holds the message back (#355), and the outbox says which.
 */
export const MAY_BE_BLANK = new Set<string>([
  'company.signature', 'trailer.registration', 'route.name', 'reason', 'document.number', 'invoice.due', 'payment.invoices',
  'vehicle.registration', 'customer.name', 'driver.name', 'driver.phone', 'place.name', 'currency', 'link', 'document.holder',
]);
/** A company field on an operational record: {{trip.custom.bookingRef}} (#67). */
export const COMPANY_FIELD = /^(trip|consignment|request)\.custom\.[a-z][a-zA-Z0-9]{0,39}$/;
/** Whether an event fills in this placeholder: one of its values, or a company field of its record. */
export function availableFor(event: string | undefined, name: string): boolean {
  if (!event || !(EVENTS as readonly string[]).includes(event)) return (VARIABLES as readonly string[]).includes(name) || COMPANY_FIELD.test(name);
  if (COMPANY_FIELD.test(name)) return (EVENT_COMPANY_FIELDS[event as (typeof EVENTS)[number]] ?? []).includes(name.split('.')[0] as never);
  return variablesFor(event).includes(name);
}
/** The placeholders a template for this event may use. */
export function variablesFor(event: string): string[] {
  const own = EVENT_VARIABLES[event as (typeof EVENTS)[number]];
  return own ? [...COMMON_VARIABLES, ...own] : [...VARIABLES];
}

/** A WhatsApp or SMS message sent through Marichi Talks, or an e-mail sent over SMTP. */
const messageTemplateSchema = masterSchema({
  ...codeNameFields,
  channel: { type: String, enum: MESSAGE_CHANNELS, required: true },
  event: { type: String, enum: EVENTS, required: true },
  audience: { type: String, enum: AUDIENCES, default: 'any' },
  language: { type: String, default: 'en' },
  subject: String,
  body: { type: String, required: true },
  buttons: { type: [{ _id: false, label: String, action: { type: String, enum: BUTTON_ACTIONS } }], default: undefined },
  providerTemplateId: String,
  /** Created by the installation's default set (#43); the company may edit or archive it like any other. */
  isDefault: { type: Boolean, default: undefined },
});
uniqueIndex(messageTemplateSchema, { code: 1 });
messageTemplateSchema.index({ event: 1, channel: 1, audience: 1, language: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
export const MessageTemplate = masterModel('MessageTemplate', messageTemplateSchema);

export const RECIPIENT_KINDS = ['role', 'user', 'driver', 'party_contact'] as const;
const recipientSchema = new Schema({
  kind: { type: String, enum: RECIPIENT_KINDS, required: true },
  roleId: { type: ObjectId, ref: 'Role' },
  userId: { type: ObjectId, ref: 'User' },
}, { _id: false });

const notificationRuleSchema = masterSchema({
  ...codeNameFields,
  event: { type: String, enum: EVENTS, required: true },
  recipients: { type: [recipientSchema], required: true },
  templates: { type: [{ _id: false, channel: { type: String, enum: [...MESSAGE_CHANNELS, 'app'] }, templateId: { type: ObjectId, ref: 'MessageTemplate' } }], required: true },
  delayMinutes: { type: Number, min: 0, max: 10080, default: 0 },
  repeatEveryMinutes: { type: Number, min: 15, max: 10080 },
  maxRepeats: { type: Number, min: 0, max: 10, default: 0 },
  /** Created by the installation's default set (#43); the company may edit or archive it like any other. */
  isDefault: { type: Boolean, default: undefined },
});
uniqueIndex(notificationRuleSchema, { code: 1 });
export const NotificationRule = masterModel('NotificationRule', notificationRuleSchema);

export const PRINT_DOCUMENTS = ['trip_sheet', 'driver_statement', 'invoice', 'nomination_slip', 'delivery_note', 'fund_request'] as const;
export const PRINT_DOCUMENT_NAMES: Record<(typeof PRINT_DOCUMENTS)[number], string> = {
  trip_sheet: 'trip sheet', driver_statement: 'driver statement', invoice: 'invoice', nomination_slip: 'nomination slip', delivery_note: 'delivery note', fund_request: 'fund request',
};
const printLayoutSchema = masterSchema({
  ...codeNameFields,
  document: { type: String, enum: PRINT_DOCUMENTS, required: true },
  paperSize: { type: String, enum: ['A4', 'A5', 'Letter'], default: 'A4' },
  orientation: { type: String, enum: ['portrait', 'landscape'], default: 'portrait' },
  showLogo: { type: Boolean, default: true },
  sections: { type: [{ _id: false, key: String, label: String, visible: Boolean, order: Number }], default: [] },
  signatureLines: { type: [String], default: undefined },
  footerText: String,
  isDefault: { type: Boolean, default: false },
});
uniqueIndex(printLayoutSchema, { code: 1 });
printLayoutSchema.index({ document: 1 }, { unique: true, partialFilterExpression: { isDefault: true, status: 'active' } });
export const PrintLayout = masterModel('PrintLayout', printLayoutSchema);
