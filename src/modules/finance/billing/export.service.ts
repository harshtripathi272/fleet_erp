import type { Plain } from '../../../core/masters/types.js';
import { Driver } from '../../drivers/models/driver.model.js';
import { FundRequest } from '../../operations/models/funding.model.js';
import { Trip } from '../../operations/models/trip.model.js';
import { Expense } from '../../operations/models/money.model.js';
import { baseCurrency, refuse } from '../../operations/support.js';
import { Party } from '../../parties/models/party.model.js';
import { applyRate } from '../finance.service.js';
import { AccountCode, CustomerPayment, ExchangeDifference, Invoice, POSTING_ROLES } from './billing.model.js';
import { POSTING_LABELS } from './billing.masters.js';
import { Currency } from '../models/currency.model.js';

/**
 * The accounting export (#62): every posting between two dates as double-entry lines in the base currency,
 * each with the company's account code (Account codes master), as CSV. Invoices and credit notes, payments
 * with their realised exchange gain or loss, revaluations and their reversals, cash advanced to drivers and
 * approved expenses. The accounting connection will send the same lines; the CSV is the first format.
 */

type Role = (typeof POSTING_ROLES)[number];
export interface Posting {
  date: Date; journal: string; document: string; party: string; role: Role; description: string;
  debitMinor: number; creditMinor: number; currency: string; amountMinor?: number; units?: number;
}

const DAY = 86_400_000;

/** Each record of `ids` by id, in one query (#345: one query per posting timed a large month out). */
async function byId(model: { find: (f: Plain) => { select: (s: string) => { lean: () => Promise<unknown> } } }, ids: unknown[], fields: string) {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  const rows = unique.length ? (await model.find({ _id: { $in: unique } }).select(fields).lean()) as Plain[] : [];
  return new Map(rows.map((r) => [String(r._id), r]));
}

export async function postings(range: { from: Date; to: Date }): Promise<Posting[]> {
  const base = await baseCurrency();
  const between = { $gte: range.from, $lt: new Date(range.to.getTime() + DAY) };
  const out: Posting[] = [];
  const line = (p: Omit<Posting, 'debitMinor' | 'creditMinor'>, minor: number) => {
    if (!minor) return;
    out.push({ ...p, debitMinor: minor > 0 ? minor : 0, creditMinor: minor < 0 ? -minor : 0 });
  };

  const [documents, payments, reversedPayments, differences, advances, expenses, currencies] = await Promise.all([
    Invoice.find({ status: 'approved', date: between }).sort({ date: 1 }).lean() as Promise<Plain[]>,
    CustomerPayment.find({ date: between, applying: { $ne: true } }).sort({ date: 1 }).lean() as Promise<Plain[]>,
    CustomerPayment.find({ reversedAt: between }).sort({ reversedAt: 1 }).lean() as Promise<Plain[]>,
    ExchangeDifference.find({ kind: { $in: ['unrealised', 'reversal'] }, date: between }).sort({ date: 1 }).lean() as Promise<Plain[]>,
    FundRequest.find({ kind: 'cash', status: 'issued', issuedAt: between }).sort({ issuedAt: 1 }).lean() as Promise<Plain[]>,
    Expense.find({ status: 'approved', decidedAt: between }).sort({ decidedAt: 1 }).lean() as Promise<Plain[]>,
    Currency.find().select('code minorUnits').lean() as Promise<Plain[]>,
  ]);
  const currencyById = new Map(currencies.map((c) => [String(c._id), { id: String(c._id), code: String(c.code), minorUnits: Number(c.minorUnits ?? 2) }]));
  const currencyOf = (id: unknown) => {
    const c = currencyById.get(String(id));
    if (!c) throw refuse('The currency was not found.');
    return c;
  };
  const [parties, revalued, trips] = await Promise.all([
    byId(Party, [...documents, ...payments, ...reversedPayments, ...differences].map((d) => d.customerId), 'name'),
    byId(Invoice, differences.map((e) => e.invoiceId), 'number'),
    byId(Trip, advances.map((r) => r.tripId), 'driverId'),
  ]);
  const drivers = await byId(Driver, [...[...trips.values()].map((t) => t.driverId), ...expenses.map((x) => x.driverId)], 'name');
  const partyName = (id: unknown) => String(parties.get(String(id))?.name ?? '');
  const driverName = (id: unknown) => String(drivers.get(String(id))?.name ?? '');

  // Invoices and credit notes: owed by the customer against income and tax.
  for (const d of documents) {
    const currency = currencyOf(d.currencyId);
    const rate = Number(d.rateToBase);
    const total = Number(d.baseTotalMinor);
    const tax = applyRate(Number(d.taxMinor), rate, currency.minorUnits, base.minorUnits);
    const sign = d.kind === 'credit_note' ? -1 : 1;
    const p = { date: new Date(d.date as string), journal: d.kind === 'credit_note' ? 'Credit note' : 'Invoice', document: String(d.number), party: partyName(d.customerId), currency: currency.code, units: currency.minorUnits };
    line({ ...p, role: 'receivables', description: p.journal, amountMinor: sign * Number(d.totalMinor) }, sign * total);
    line({ ...p, role: 'revenue', description: 'Freight', amountMinor: -sign * Number(d.netMinor) }, -sign * (total - tax));
    line({ ...p, role: 'tax', description: String(d.taxLabel ?? 'Tax'), amountMinor: -sign * Number(d.taxMinor) }, -sign * tax);
  }

  // Payments: money in, the invoices settled at their booked value, and the difference as exchange gain or loss.
  // A reversed payment posts the same lines the other way on the day it was reversed (#342).
  const paymentLines = (pay: Plain, reversal: boolean) => {
    const sign = reversal ? -1 : 1;
    const amount = pay.amount as { amountMinor: number; currencyId: unknown };
    const currency = currencyOf(amount.currencyId);
    const p = { date: new Date((reversal ? pay.reversedAt : pay.date) as string), journal: reversal ? 'Payment reversed' : 'Payment received', document: String(pay.number), party: partyName(pay.customerId), currency: currency.code, units: currency.minorUnits };
    line({ ...p, role: 'bank', description: reversal ? `Reversed${pay.reverseReason ? `: ${pay.reverseReason}` : ''}` : pay.reference ? `Received (${pay.reference})` : 'Received', amountMinor: sign * amount.amountMinor }, sign * Number(pay.baseAmountMinor));
    let allocated = 0;
    for (const a of (pay.allocations ?? []) as Plain[]) {
      allocated += Number(a.receivedBaseMinor);
      line({ ...p, role: 'receivables', description: `${reversal ? 'Owed again on' : 'Settles'} ${a.invoiceNumber}` }, -sign * Number(a.bookedBaseMinor));
      const diff = Number(a.gainLossBaseMinor);
      if (diff) line({ ...p, role: diff > 0 ? 'exchange_gain' : 'exchange_loss', description: `Exchange ${diff > 0 ? 'gain' : 'loss'} on ${a.invoiceNumber}${reversal ? ' reversed' : ''}` }, -sign * diff);
    }
    // Received and not yet set against an invoice: held for the customer.
    line({ ...p, role: 'receivables', description: 'On account' }, -sign * (Number(pay.baseAmountMinor) - allocated));
  };
  for (const pay of payments) paymentLines(pay, false);
  for (const pay of reversedPayments) paymentLines(pay, true);

  // Revaluations and their reversals: what is owed revalued against the unrealised gain or loss.
  for (const e of differences) {
    const p = { date: new Date(e.date as string), journal: e.kind === 'reversal' ? 'Revaluation reversed' : 'Revaluation', document: String(revalued.get(String(e.invoiceId))?.number ?? ''), party: partyName(e.customerId), currency: base.code };
    line({ ...p, role: 'receivables', description: p.journal }, Number(e.amountMinor));
    line({ ...p, role: 'unrealised_exchange', description: p.journal }, -Number(e.amountMinor));
  }

  // Cash advanced to drivers, and the expenses they spent it on.
  for (const r of advances) {
    const amount = r.amount as { amountMinor: number; currencyId: unknown } | undefined;
    const currency = amount ? currencyOf(amount.currencyId) : base;
    const p = { date: new Date(r.issuedAt as string), journal: 'Driver advance', document: String(r.number), party: driverName(trips.get(String(r.tripId))?.driverId), currency: currency.code, units: currency.minorUnits, amountMinor: amount?.amountMinor };
    line({ ...p, role: 'driver_advances', description: 'Cash advanced' }, Number(r.baseAmountMinor ?? 0));
    line({ ...p, role: 'bank', description: 'Cash advanced', amountMinor: amount ? -amount.amountMinor : undefined }, -Number(r.baseAmountMinor ?? 0));
  }
  for (const x of expenses) {
    const amount = x.amount as { amountMinor: number; currencyId: unknown };
    const currency = currencyOf(amount.currencyId);
    const p = { date: new Date(x.decidedAt as string), journal: 'Expense', document: String(x.number), party: driverName(x.driverId), currency: currency.code, units: currency.minorUnits };
    line({ ...p, role: 'expenses', description: x.receiptNo ? `Receipt ${x.receiptNo}` : 'Approved expense', amountMinor: amount.amountMinor }, Number(x.baseAmountMinor));
    line({ ...p, role: 'driver_advances', description: 'Spent from the advance', amountMinor: -amount.amountMinor }, -Number(x.baseAmountMinor));
  }
  return out.sort((a, b) => +a.date - +b.date);
}

/** A cell for a spreadsheet: a plain number stays a number; any other text that starts like a formula is kept as text (#344). */
export const csvCell = (v: unknown) => {
  const s = v === undefined || v === null ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The export as CSV, every line with its account code. Refused while a posting it needs has no account code. */
export async function exportCsv(range: { from: Date; to: Date }) {
  if (range.from > range.to) throw refuse('The export starts after it ends.');
  const base = await baseCurrency();
  const lines = await postings(range);
  const codes = await AccountCode.find({ status: 'active' }).select('code name postsFor').lean() as Plain[];
  const account = new Map<string, Plain>();
  for (const c of codes) for (const role of (c.postsFor ?? []) as string[]) account.set(role, c);
  const missing = [...new Set(lines.map((l) => l.role))].filter((r) => !account.has(r));
  if (missing.length) throw refuse(`Give an account code for: ${missing.map((r) => POSTING_LABELS[r]).join(', ')} (Masters → Account codes).`, { missing });
  const decimal = (minor: number) => (minor ? (minor / 10 ** base.minorUnits).toFixed(base.minorUnits) : '');
  const header = ['Date', 'Journal', 'Document', 'Customer or driver', 'Account code', 'Account', 'Details', `Debit (${base.code})`, `Credit (${base.code})`, 'Currency', 'Amount in currency'];
  const rows = lines.map((l) => {
    const a = account.get(l.role)!;
    return [l.date.toISOString().slice(0, 10), l.journal, l.document, l.party, a.code, a.name, l.description, decimal(l.debitMinor), decimal(l.creditMinor), l.currency, l.amountMinor === undefined ? '' : (l.amountMinor / 10 ** (l.units ?? 2)).toFixed(l.units ?? 2)];
  });
  const debit = lines.reduce((s, l) => s + l.debitMinor, 0);
  const credit = lines.reduce((s, l) => s + l.creditMinor, 0);
  return { csv: [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n', lines: lines.length, debitMinor: debit, creditMinor: credit };
}
