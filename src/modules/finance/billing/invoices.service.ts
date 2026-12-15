import { NotFoundError, ValidationError } from '../../../core/errors/index.js';
import * as Fmt from '../../../core/format/regional.js';
import { logger } from '../../../core/logger/index.js';
import type { Plain } from '../../../core/masters/types.js';
import { dispatch, type DispatchInput } from '../../messaging/dispatcher.js';
import { Trip } from '../../operations/models/trip.model.js';
import {
  baseCurrency, conflict, customerParty, formatMoney, log, need, nextNumber, present, refuse, save, type OpsContext,
} from '../../operations/support.js';
import { partyName } from '../../operations/trips.service.js';
import { applyRate } from '../finance.service.js';
import { billingSettings } from '../settings.service.js';
import { BILLING, Invoice, InvoiceClaim } from './billing.model.js';
import type * as S from './billing.schema.js';
import {
  consignmentCurrency, consignmentLines, consignmentProblem, currencyUnits, invoiceCurrencyOf, priceTrip, pricedByConsignments, rateFor, rateOrRefuse,
  termsOf, totalLine, totals, tripConsignments, tripCustomers, type Line, type PricedLine,
} from './pricing.js';
import { Consignment } from '../../operations/models/cargo.model.js';
import { markInvoiced, unmarkInvoiced } from '../../freight/pricing.js';
import { post, queue, resolve } from '../../operations/support.js';

/**
 * Invoices and credit notes (#61). Drafts are priced from closed trips and can be edited; approving one numbers
 * it (INV/{YY}/{SEQ}, or the company's "invoices" numbering series), sets its due date from the payment terms
 * and fixes its rate to the base currency on the invoice's date. Approved invoices are corrected by credit notes.
 */

const day = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
/** Each trip and customer already on an invoice that still bills it (not cancelled, not wholly credited, #263), as `trip:customer`. */
async function billedPairs(tripIds?: unknown[]) {
  const invoices = await Invoice.find({ kind: 'invoice', ...BILLING, ...(tripIds ? { tripIds: { $in: tripIds } } : {}) }).select('tripIds customerId').lean() as Plain[];
  return new Set(invoices.flatMap((i) => (i.tripIds as unknown[]).map((t) => `${t}:${i.customerId}`)));
}

const CLOSED = { endedAt: { $exists: true }, cancelledAt: { $exists: false } };

/**
 * Closed trips that may still have a customer to bill (#348): every trip not on a billing invoice, and those on one
 * that carry several customers' consignments (one customer may be billed and another not). Without this, "draft
 * every closed trip" read the same oldest, already-billed trips again and again once there were enough of them.
 */
async function billableFilter(filter: Plain): Promise<Plain> {
  const onInvoices = await Invoice.distinct('tripIds', { kind: 'invoice', ...BILLING });
  if (!onInvoices.length) return filter;
  const shared = (await Consignment.aggregate<{ _id: unknown }>([
    { $match: { tripId: { $in: onInvoices }, status: { $nin: ['cancelled', 'draft'] } } },
    { $group: { _id: '$tripId', customers: { $addToSet: '$customerId' } } },
    { $match: { 'customers.1': { $exists: true } } },
  ])).map((r) => r._id);
  return { $and: [filter, { $or: [{ _id: { $nin: onInvoices } }, { _id: { $in: shared } }] }] };
}

/* ---------- Claims (#349) ---------- */

const claimKey = (tripId: unknown, customerId: unknown) => `${tripId}:${customerId}`;
/** A claim with no invoice this old was left by a draft that never finished. */
const STALE_CLAIM_MS = 5 * 60_000;

/** Takes one trip and customer for a new draft; false when another live invoice (or a draft being made) has it. */
async function takeClaim(key: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await InvoiceClaim.create({ key, at: new Date() });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    const held = await InvoiceClaim.findOne({ key }).lean() as Plain | null;
    if (!held) continue;
    const live = held.invoiceId
      ? await Invoice.exists({ _id: held.invoiceId, kind: 'invoice', ...BILLING })
      : Date.now() - new Date(held.at as string).getTime() < STALE_CLAIM_MS;
    if (live) return false;
    // Its invoice was cancelled or credited, or its draft never finished: take it over, unless someone else just did.
    const taken = await InvoiceClaim.updateOne({ _id: held._id, at: held.at }, { $set: { at: new Date() }, $unset: { invoiceId: 1 } });
    return taken.modifiedCount === 1;
  }
  return false;
}

/** Frees the trips of an invoice that no longer bills them, so they can be invoiced again. */
async function releaseClaims(invoiceId: unknown) {
  await InvoiceClaim.deleteMany({ invoiceId });
}

/** One trip billed to one customer: with consignments, a trip may bill several customers (#135). */
interface Entry { trip: Plain; customerId: string }

/** The trips' customers not yet invoiced: each consignment's customer, else the trip's own. */
async function entriesOf(trips: Plain[], billed: Set<string>, customerId?: string) {
  const open: Entry[] = [];
  const done: Plain[] = [];
  for (const trip of trips) {
    const customers = (await tripCustomers(trip)).filter((c) => !customerId || c === customerId);
    const left = customers.filter((c) => !billed.has(`${trip._id}:${c}`));
    if (customers.length && !left.length) done.push(trip);
    for (const c of left) open.push({ trip, customerId: c });
  }
  return { open, done };
}

/** Why one customer's part of a trip can't be drafted, or nothing. */
async function problemOf(e: Entry) {
  if (await pricedByConsignments(e.trip._id)) return consignmentProblem(await tripConsignments(e.trip._id, e.customerId));
  return rateFor({ ...e.trip, customerId: e.customerId }).then(() => undefined, (err: Error) => err.message);
}

/** Closed trips with no invoice yet (one row per trip and customer), oldest first, each with why it can't be drafted when it can't. */
export async function unbilledTrips(query: S.UnbilledQuery) {
  const customerFilter = query.customerId ? { $or: [{ customerId: query.customerId }, { _id: { $in: await Consignment.distinct('tripId', { customerId: query.customerId }) } }] } : {};
  const trips = await Trip.find(await billableFilter({ ...CLOSED, ...customerFilter })).sort({ endedAt: 1, _id: 1 }).lean() as Plain[];
  const { open } = await entriesOf(trips, await billedPairs(trips.map((t) => t._id)), query.customerId);
  const page = open.slice((query.page - 1) * query.limit, query.page * query.limit);
  const data = [];
  for (const e of page) {
    const problem = await problemOf(e);
    data.push({ id: String(e.trip._id), number: e.trip.number, customerId: e.customerId, customer: await partyName(e.customerId), nominationId: e.trip.nominationId ? String(e.trip.nominationId) : undefined, endedAt: e.trip.endedAt, ...(problem ? { problem } : {}) });
  }
  return { data, page: query.page, limit: query.limit, total: open.length };
}

interface Group { customerId: string; nominationId?: unknown; trips: Plain[] }

/** Which trips go on one invoice, by Money settings → Invoice from. Always one customer per invoice. */
function groupTrips(entries: Entry[], from: string): Group[] {
  const groups = new Map<string, Group>();
  for (const { trip: t, customerId } of entries) {
    const key = from === 'trip' ? `${t._id}:${customerId}`
      : from === 'nomination' ? `${customerId}:${t.nominationId ?? t._id}`
        : customerId;
    const g = groups.get(key) ?? { customerId, nominationId: from === 'nomination' ? t.nominationId : undefined, trips: [] };
    g.trips.push(t);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/**
 * Drafts invoices from closed trips: the trips given, or every closed trip not yet invoiced (for one customer).
 * Each trip and customer goes on one invoice, one per trip, per nomination (once all its trips are closed) or per
 * customer, by Money settings. A trip with consignments is priced from each consignment's own revenue; one without,
 * from the customer rate table. A trip that can't be priced is listed with the reason, and the others are still drafted.
 */
export async function draftInvoices(input: S.DraftInvoicesInput, ctx: OpsContext) {
  need(ctx, 'invoices', 'create');
  const settings = await billingSettings();
  const date = input.date ?? day();
  const filter: Plain = input.tripIds ? { _id: { $in: input.tripIds } } : await billableFilter({ ...CLOSED, ...(input.customerId ? { $or: [{ customerId: input.customerId }, { _id: { $in: await Consignment.distinct('tripId', { customerId: input.customerId }) } }] } : {}) });
  // Bulk drafting takes the oldest trips first, a batch at a time; `more` says another run will find the rest.
  const trips = await Trip.find(filter).sort({ endedAt: 1, _id: 1 }).limit(input.tripIds ? 0 : DRAFT_BATCH + 1).lean() as Plain[];
  const more = !input.tripIds && trips.length > DRAFT_BATCH;
  if (more) trips.length = DRAFT_BATCH;
  if (input.tripIds && trips.length !== new Set(input.tripIds).size) throw new NotFoundError('Trip not found');
  const skipped: Array<{ tripId: string; number: unknown; reason: string }> = [];
  const closed: Plain[] = [];
  for (const t of trips) {
    if (!t.endedAt || t.cancelledAt) { skipped.push({ tripId: String(t._id), number: t.number, reason: `${t.number} isn't closed yet.` }); continue; }
    closed.push(t);
  }
  const { open, done } = await entriesOf(closed, await billedPairs(closed.map((t) => t._id)), input.customerId);
  if (input.tripIds) for (const t of done) skipped.push({ tripId: String(t._id), number: t.number, reason: `${t.number} is already invoiced.` });
  const drafted: Plain[] = [];
  for (const group of groupTrips(open, settings.invoiceFrom)) {
    if (group.nominationId) {
      const stillOpen = await Trip.countDocuments({ nominationId: group.nominationId, endedAt: { $exists: false }, cancelledAt: { $exists: false } });
      if (stillOpen) {
        for (const t of group.trips) skipped.push({ tripId: String(t._id), number: t.number, reason: `${stillOpen} more trip${stillOpen > 1 ? 's' : ''} of its nomination ${stillOpen > 1 ? 'are' : 'is'} still open.` });
        continue;
      }
    }
    try {
      drafted.push(await draftFor(group, date, settings, ctx));
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      for (const t of group.trips) skipped.push({ tripId: String(t._id), number: t.number, reason: err.message });
    }
  }
  for (const d of drafted) for (const t of d.tripIds as unknown[]) await resolve(`${t}-invoice`, `Invoice drafted`);
  return { drafted: await Promise.all(drafted.map(presentInvoice)), skipped, more };
}

const DRAFT_BATCH = 500;

async function draftFor(group: Group, date: Date, settings: Awaited<ReturnType<typeof billingSettings>>, ctx: OpsContext) {
  await customerParty(group.customerId);
  // Claim each trip for this customer first, then check again: two drafts at once can't both bill a trip (#349).
  const keys: string[] = [];
  const release = () => InvoiceClaim.deleteMany({ key: { $in: keys }, invoiceId: { $exists: false } });
  for (const t of group.trips) {
    const key = claimKey(t._id, group.customerId);
    if (!(await takeClaim(key))) {
      await release();
      throw refuse(`${t.number} is already invoiced.`);
    }
    keys.push(key);
  }
  try {
    const billed = await billedPairs(group.trips.map((t) => t._id));
    const already = group.trips.find((t) => billed.has(claimKey(t._id, group.customerId)));
    if (already) throw refuse(`${already.number} is already invoiced.`);
    const invoice = await priceAndCreate(group, date, settings, ctx);
    await InvoiceClaim.updateMany({ key: { $in: keys } }, { $set: { invoiceId: invoice._id } });
    return invoice;
  } catch (err) {
    await release();
    throw err;
  }
}

async function priceAndCreate(group: Group, date: Date, settings: Awaited<ReturnType<typeof billingSettings>>, ctx: OpsContext) {
  const terms = await termsOf(group.customerId);
  const first = group.trips[0]!;
  const byConsignments = await pricedByConsignments(first._id);
  const currencyId = terms?.currencyId ? String(terms.currencyId)
    : byConsignments ? consignmentCurrency(await tripConsignments(first._id, group.customerId)) ?? String((await baseCurrency()).id)
      : invoiceCurrencyOf(terms, await rateFor({ ...first, customerId: group.customerId }));
  const lines: PricedLine[] = [];
  for (const trip of group.trips) {
    lines.push(...(await pricedByConsignments(trip._id) ? await consignmentLines(trip, group.customerId, currencyId, date, settings) : await priceTrip(trip, currencyId, date, settings, group.customerId)));
  }
  const priced = lines.map((l) => totalLine(l, settings.pricesIncludeTax));
  const sums = totals(priced, settings.pricesIncludeTax);
  if (sums.totalMinor < 0) throw refuse(`The deductions on ${group.trips.map((t) => t.number).join(', ')} are more than the charges.`);
  const invoice = await Invoice.create({
    kind: 'invoice', customerId: group.customerId, nominationId: group.nominationId, tripIds: group.trips.map((t) => t._id),
    currencyId, date, lines: priced, ...sums, taxLabel: settings.taxLabel, pricesIncludeTax: settings.pricesIncludeTax,
    status: 'draft', createdBy: ctx.actorId, updatedBy: ctx.actorId,
  });
  await log(ctx, new Date(), `Invoice drafted for ${group.trips.map((t) => t.number).join(', ')}`, { entity: 'invoices', entityId: invoice._id });
  return invoice.toObject() as Plain;
}

/* ---------- Reading ---------- */

export async function presentInvoice(doc: Plain) {
  const currency = await currencyUnits(doc.currencyId);
  const out = present(doc);
  return { ...out, currency: currency.code, minorUnits: currency.minorUnits, customer: await partyName(doc.customerId), title: doc.number ?? (doc.kind === 'credit_note' ? 'Draft credit note' : 'Draft invoice') };
}

export async function listInvoices(query: S.InvoiceListQuery) {
  const filter: Plain = {};
  for (const key of ['customerId', 'kind', 'status'] as const) if (query[key]) filter[key] = query[key];
  if (query.open !== undefined) Object.assign(filter, query.open ? { status: 'approved', kind: 'invoice', openMinor: { $gt: 0 } } : { $or: [{ openMinor: 0 }, { status: { $ne: 'approved' } }] });
  const [rows, total] = await Promise.all([
    Invoice.find(filter).sort({ date: -1, _id: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    Invoice.countDocuments(filter),
  ]);
  return { data: await Promise.all((rows as Plain[]).map(presentInvoice)), page: query.page, limit: query.limit, total };
}

async function invoiceDoc(id: string) {
  const doc = await Invoice.findById(id);
  if (!doc) throw new NotFoundError('Invoice not found');
  return doc;
}

export async function getInvoice(id: string) {
  const doc = (await invoiceDoc(id)).toObject() as Plain;
  const { CustomerPayment } = await import('./billing.model.js');
  const [credits, payments] = await Promise.all([
    Invoice.find({ invoiceId: doc._id, kind: 'credit_note' }).sort({ date: 1 }).lean(),
    CustomerPayment.find({ 'allocations.invoiceId': doc._id, applying: { $ne: true } }).sort({ date: 1 }).lean(),
  ]);
  return {
    ...(await presentInvoice(doc)),
    creditNotes: await Promise.all((credits as Plain[]).map(presentInvoice)),
    payments: (payments as Plain[]).map((p) => ({
      id: String(p._id), number: p.number, date: p.date, reversedAt: p.reversedAt, reverseReason: p.reverseReason,
      ...present(((p.allocations ?? []) as Plain[]).find((a) => String(a.invoiceId) === String(doc._id)) ?? {}),
    })),
  };
}

const assertVersion = (doc: { get: (k: string) => unknown }, version: number) => {
  if (doc.get('version') !== version) throw conflict('This invoice was changed by someone else. Reload and try again.');
};

/* ---------- Drafts ---------- */

export async function updateDraft(id: string, input: S.UpdateDraftInput, ctx: OpsContext) {
  need(ctx, 'invoices', 'update');
  const doc = await invoiceDoc(id);
  assertVersion(doc, input.version);
  if (doc.get('status') !== 'draft') throw conflict('Only a draft can be changed. Correct an approved invoice with a credit note.');
  const includeTax = Boolean(doc.get('pricesIncludeTax'));
  if (input.currencyId && input.currencyId !== String(doc.get('currencyId')) && !input.lines) throw refuse('Send the lines in the new currency with it.');
  if (input.currencyId) await currencyUnits(input.currencyId);
  const set: Plain = { updatedBy: ctx.actorId };
  for (const key of ['date', 'dueDate', 'currencyId', 'note'] as const) if (input[key] !== undefined) set[key] = input[key];
  if (input.lines) {
    const existing = new Map(((doc.get('lines') ?? []) as Array<Plain & { _id: unknown }>).map((l) => [String(l._id), l]));
    const lines: Line[] = input.lines.map((l) => {
      const before = l.id ? existing.get(l.id) : undefined;
      if (l.id && !before) throw refuse('One of the lines is not on this invoice.');
      // A priced line left as it was keeps its exact amount (#347).
      const same = before && Number(before.qty) === l.qty && Number(before.unitPriceMinor) === l.unitPriceMinor;
      return totalLine({
        ...(before ? { tripId: before.tripId, consignmentId: before.consignmentId, rateId: before.rateId } : {}),
        ...(same ? { amountMinor: Number(before.amountMinor) } : {}),
        kind: l.kind, description: l.description, qty: l.qty, unit: l.unit, unitPriceMinor: l.unitPriceMinor, taxPercent: l.taxPercent ?? 0,
      }, includeTax);
    });
    const sums = totals(lines, includeTax);
    if (sums.totalMinor < 0) throw refuse('The deductions are more than the charges.');
    Object.assign(set, { lines, ...sums });
  }
  doc.set(set);
  await save(doc);
  await log(ctx, new Date(), 'Draft invoice changed', { entity: 'invoices', entityId: doc._id });
  return presentInvoice(doc.toObject() as Plain);
}

export async function cancelInvoice(id: string, input: { version: number; reason: string }, ctx: OpsContext) {
  need(ctx, 'invoices', 'update');
  const doc = await invoiceDoc(id);
  assertVersion(doc, input.version);
  if (doc.get('status') !== 'draft') throw conflict('Only a draft can be cancelled. Correct an approved invoice with a credit note.');
  doc.set({ status: 'cancelled', cancelledAt: new Date(), reason: input.reason.trim(), updatedBy: ctx.actorId });
  await save(doc);
  await releaseClaims(doc._id);
  await log(ctx, new Date(), `Draft cancelled: ${input.reason.trim()}`, { entity: 'invoices', entityId: doc._id });
  return presentInvoice(doc.toObject() as Plain);
}

/* ---------- Approval ---------- */

/**
 * Approves a draft: numbers it, sets its due date and fixes its rate to the base currency on its date.
 * A credit note takes its invoice's rate and reduces what is owed on it.
 */
export async function approveInvoice(id: string, version: number, ctx: OpsContext) {
  need(ctx, 'invoices', 'create');
  const doc = await invoiceDoc(id);
  assertVersion(doc, version);
  if (doc.get('status') !== 'draft') throw conflict('This is already approved or cancelled.');
  const total = Number(doc.get('totalMinor'));
  if (total <= 0) throw refuse('There is nothing to charge on this invoice.');
  const date = new Date(doc.get('date') as Date);
  const base = await baseCurrency();
  const currency = await currencyUnits(doc.get('currencyId'));
  const isCredit = doc.get('kind') === 'credit_note';
  let rateToBase: number;
  let baseTotal: number;
  let original: Awaited<ReturnType<typeof invoiceDoc>> | undefined;
  if (isCredit) {
    original = await invoiceDoc(String(doc.get('invoiceId')));
    const open = Number(original.get('openMinor'));
    if (original.get('status') !== 'approved') throw conflict('The invoice it credits is not approved.');
    if (total > open) throw refuse(`The credit is more than is still owed on ${original.get('number')} (${formatMoney(open, currency)}).`);
    rateToBase = Number(original.get('rateToBase'));
    baseTotal = total === open ? Number(original.get('baseOpenMinor')) : applyRate(total, rateToBase, currency.minorUnits, base.minorUnits);
  } else {
    rateToBase = currency.id === base.id ? 1 : await rateOrRefuse(currency.id, base.id, date);
    baseTotal = applyRate(total, rateToBase, currency.minorUnits, base.minorUnits);
  }
  const terms = await termsOf(doc.get('customerId'));
  const settings = await billingSettings();
  const days = Number(terms?.paymentTermsDays ?? settings.paymentTermsDays);
  const at = new Date();
  const consignmentIds = [...new Set(((doc.get('lines') ?? []) as Plain[]).map((l) => l.consignmentId).filter(Boolean).map(String))];
  // No multi-document transactions (#262): each step is undone if a later one fails, and the number is taken last.
  if (original) {
    // What the credit takes off, in the invoice's currency and at its rate; the invoice cannot go below zero.
    const updated = await Invoice.findOneAndUpdate(
      { _id: original._id, status: 'approved', openMinor: { $gte: total } },
      { $inc: { openMinor: -total, baseOpenMinor: -baseTotal, creditedMinor: total }, $set: { updatedBy: ctx.actorId } },
      { returnDocument: 'after' },
    );
    if (!updated) throw conflict('The invoice was paid or credited meanwhile. Reload and try again.');
  } else {
    // Its consignments' prices are now fixed: they can't be repriced, and the trip's profit can become final (#135).
    await markInvoiced(consignmentIds, doc._id);
  }
  try {
    doc.set({
      number: isCredit ? await nextNumber('credit-notes', 'CRN', date) : await nextNumber('invoices', 'INV', date),
      status: 'approved', approvedAt: at, approvedBy: ctx.actorId, rateToBase, baseTotalMinor: baseTotal,
      ...(isCredit ? { openMinor: 0, baseOpenMinor: 0 } : { openMinor: total, baseOpenMinor: baseTotal, paymentState: 'unpaid', dueDate: doc.get('dueDate') ?? addDays(date, days) }),
      updatedBy: ctx.actorId,
    });
    await save(doc, 'This number is already taken. Try again.');
  } catch (err) {
    // A second press of Approve fails here; the first one's changes stand.
    const approvedMeanwhile = await Invoice.exists({ _id: doc._id, status: 'approved' });
    if (original) await Invoice.updateOne({ _id: original._id }, { $inc: { openMinor: total, baseOpenMinor: baseTotal, creditedMinor: -total } });
    else if (!approvedMeanwhile) await unmarkInvoiced(consignmentIds, doc._id);
    throw err;
  }
  if (original) {
    await setPaymentState(original._id);
    await afterCredit(original._id, ctx);
  }
  await log(ctx, at, `${isCredit ? 'Credit note' : 'Invoice'} ${doc.get('number')} approved · ${formatMoney(total, currency)}`, { entity: 'invoices', entityId: doc._id });
  return presentInvoice(doc.toObject() as Plain);
}

/**
 * Once credit notes take the whole invoice off (#263), it no longer bills its trips: they show as unbilled again and
 * can be invoiced afresh, and its consignments' prices can be corrected.
 */
async function afterCredit(invoiceId: unknown, ctx: OpsContext) {
  const inv = await Invoice.findById(invoiceId).select('number totalMinor creditedMinor lines').lean() as Plain | null;
  if (!inv || Number(inv.creditedMinor ?? 0) < Number(inv.totalMinor)) return;
  await releaseClaims(inv._id);
  await unmarkInvoiced([...new Set(((inv.lines ?? []) as Plain[]).map((l) => l.consignmentId).filter(Boolean).map(String))], inv._id);
  await log(ctx, new Date(), `${inv.number} is wholly credited: its trips can be invoiced again`, { entity: 'invoices', entityId: inv._id });
}

/** unpaid, part paid or paid, from what is still owed. */
export async function setPaymentState(id: unknown) {
  const inv = await Invoice.findById(id).select('openMinor totalMinor creditedMinor paidMinor').lean() as Plain | null;
  if (!inv) return;
  const open = Number(inv.openMinor);
  const state = open <= 0 ? 'paid' : Number(inv.paidMinor ?? 0) > 0 || Number(inv.creditedMinor ?? 0) > 0 ? 'part_paid' : 'unpaid';
  await Invoice.updateOne({ _id: id }, { $set: { paymentState: state } });
}

/* ---------- Credit notes ---------- */

/** A draft credit note against an approved invoice: these lines, or (when nothing is paid or credited yet) all of its lines. */
export async function draftCreditNote(invoiceId: string, input: S.CreditNoteInput, ctx: OpsContext) {
  need(ctx, 'invoices', 'create');
  const invoice = (await invoiceDoc(invoiceId)).toObject() as Plain;
  if (invoice.kind !== 'invoice' || invoice.status !== 'approved') throw conflict('Only an approved invoice can be credited.');
  const includeTax = Boolean(invoice.pricesIncludeTax);
  let lines: Line[];
  if (input.lines) {
    lines = input.lines.map((l) => totalLine({ kind: l.kind, description: l.description, qty: l.qty, unit: l.unit, unitPriceMinor: l.unitPriceMinor, taxPercent: l.taxPercent ?? 0 }, includeTax));
  } else {
    if (Number(invoice.paidMinor ?? 0) > 0 || Number(invoice.creditedMinor ?? 0) > 0) throw refuse('Part of this invoice is paid or credited already: say which lines to credit.');
    lines = ((invoice.lines ?? []) as Line[]).map(({ kind, description, tripId, consignmentId, qty, unit, unitPriceMinor, taxPercent, amountMinor, taxMinor, netMinor }) => ({ kind, description, tripId, consignmentId, qty, unit, unitPriceMinor, taxPercent, amountMinor, taxMinor, netMinor }));
  }
  const sums = totals(lines, includeTax);
  if (sums.totalMinor <= 0) throw refuse('A credit note must credit something.');
  if (sums.totalMinor > Number(invoice.openMinor)) throw refuse('The credit is more than is still owed on this invoice.');
  const note = await Invoice.create({
    kind: 'credit_note', invoiceId: invoice._id, customerId: invoice.customerId, currencyId: invoice.currencyId, date: input.date ?? day(),
    lines, ...sums, taxLabel: invoice.taxLabel, pricesIncludeTax: includeTax, reason: input.reason, status: 'draft', createdBy: ctx.actorId, updatedBy: ctx.actorId,
  });
  await log(ctx, new Date(), `Credit note drafted against ${invoice.number}: ${input.reason}`, { entity: 'invoices', entityId: invoice._id });
  return presentInvoice(note.toObject() as Plain);
}

/* ---------- Sending ---------- */

/** Sends an approved invoice or credit note to the customer through the company's message rules, with its PDF. */
export async function sendInvoice(id: string, ctx: OpsContext) {
  need(ctx, 'invoices', 'update');
  const doc = await invoiceDoc(id);
  if (doc.get('status') !== 'approved') throw conflict('Approve it before sending it.');
  const plain = doc.toObject() as Plain;
  const currency = await currencyUnits(plain.currencyId);
  const { invoiceFile } = await import('./invoicePdf.js');
  const input: DispatchInput = {
    event: 'invoice.sent', partyId: String(plain.customerId), receives: 'invoices', ref: { kind: 'invoices', id: String(plain._id) }, actorId: ctx.actorId,
    variables: {
      'invoice.number': String(plain.number), 'invoice.kind': plain.kind === 'credit_note' ? 'credit note' : 'invoice',
      'invoice.total': formatMoney(Number(plain.totalMinor), currency), 'invoice.due': plain.kind === 'invoice' && plain.dueDate ? `Payment is due by ${Fmt.calendarDate(plain.dueDate as string)}.` : '',
    },
    attachments: async () => [await invoiceFile(String(plain._id), ctx.actorId)],
  };
  const messages = await dispatch(input, { background: true });
  if (!messages.length) throw refuse('Nothing was sent: no active message rule sends invoices, or the customer has no e-mail contact.');
  doc.set({ sentAt: new Date(), updatedBy: ctx.actorId });
  await save(doc);
  await log(ctx, new Date(), `${plain.number} sent to ${await partyName(plain.customerId)}`, { entity: 'invoices', entityId: doc._id });
  return { ...(await presentInvoice(doc.toObject() as Plain)), messages: messages.length };
}

/* ---------- From a closed trip ---------- */

/** When a trip closes: drafts its invoice if Billing is on and the company invoices each closed trip or nomination. */
export async function onTripClosed(tripId: string, actorId?: string) {
  const { isBillingOn } = await import('./billing.masters.js');
  if (!(await isBillingOn())) return;
  const settings = await billingSettings();
  if (settings.invoiceFrom === 'on_demand') return;
  const trip = await Trip.findById(tripId).select('nominationId').lean() as Plain | null;
  if (!trip) return;
  const tripIds = settings.invoiceFrom === 'nomination' && trip.nominationId
    ? (await Trip.find({ nominationId: trip.nominationId, ...CLOSED }).select('_id').lean()).map((t) => String(t._id))
    : [tripId];
  const ctx: OpsContext = { actorId, name: 'Billing', desk: 'finance', can: () => true, roles: [] };
  const result = await draftInvoices({ tripIds }, ctx);
  const reasons = result.skipped.filter((s) => !/already invoiced|still open/.test(s.reason));
  if (!reasons.length) return;
  logger.warn({ tripId, skipped: reasons }, 'A closed trip could not be invoiced');
  // Finance is told in its work queue (#350), so an unpriced trip isn't left unbilled until someone looks.
  const at = new Date();
  for (const r of reasons) {
    await post(queue('invoices'), at, {
      title: `${r.number} was not invoiced`, text: `${r.reason} Once that is put right, draft it from Billing.`,
      buttons: [{ label: 'Open trip', nav: { tripId: r.tripId } }], refId: `${r.tripId}-invoice`,
    }, ctx);
  }
}
