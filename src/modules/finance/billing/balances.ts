import type { Plain } from '../../../core/masters/types.js';
import { CustomerPayment, Invoice } from './billing.model.js';

const DAY = 86_400_000;

export interface OpenOn { open: number; baseOpen: number }

/**
 * What each invoice still owed at the end of `day`, in its own currency and in the base currency at its rate: its
 * total, less the credit notes dated by then and the payments dated by then that had not been reversed by then.
 * Payments and credits after the day, and invoices raised after it, don't change a past day's figures (#267).
 * Two queries for any number of invoices.
 */
export async function openOn(invoices: Plain[], day: Date): Promise<Map<string, OpenOn>> {
  const end = new Date(day.getTime() + DAY);
  const ids = invoices.map((i) => i._id);
  const out = new Map<string, OpenOn>(invoices.map((i) => [String(i._id), { open: Number(i.totalMinor), baseOpen: Number(i.baseTotalMinor ?? 0) }]));
  if (!ids.length) return out;
  const [payments, credits] = await Promise.all([
    CustomerPayment.find({
      'allocations.invoiceId': { $in: ids }, date: { $lt: end }, applying: { $ne: true },
      $or: [{ reversedAt: { $exists: false } }, { reversedAt: { $gte: end } }],
    }).select('allocations').lean() as Promise<Plain[]>,
    Invoice.find({ kind: 'credit_note', invoiceId: { $in: ids }, status: 'approved', date: { $lt: end } }).select('invoiceId totalMinor baseTotalMinor').lean() as Promise<Plain[]>,
  ]);
  for (const p of payments) {
    for (const a of (p.allocations ?? []) as Plain[]) {
      const row = out.get(String(a.invoiceId));
      if (!row) continue;
      row.open -= Number(a.settledMinor);
      row.baseOpen -= Number(a.bookedBaseMinor);
    }
  }
  for (const c of credits) {
    const row = out.get(String(c.invoiceId));
    if (!row) continue;
    row.open -= Number(c.totalMinor);
    row.baseOpen -= Number(c.baseTotalMinor ?? 0);
  }
  return out;
}
