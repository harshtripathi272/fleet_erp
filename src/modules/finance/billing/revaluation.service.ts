import * as Fmt from '../../../core/format/regional.js';
import type { Plain } from '../../../core/masters/types.js';
import { Company } from '../../company/company.model.js';
import { baseCurrency, conflict, log, refuse, type OpsContext } from '../../operations/support.js';
import { applyRate } from '../finance.service.js';
import { companyDay } from '../rateFeed.service.js';
import { billingSettings } from '../settings.service.js';
import { Message } from '../../operations/models/message.model.js';
import { post, queue } from '../../operations/support.js';
import { ExchangeDifference, Invoice, RevaluationRun } from './billing.model.js';
import { openOn } from './balances.js';
import { currencyUnits, rateOrRefuse } from './pricing.js';

/**
 * Revaluation of open foreign-currency invoices (#62). At a month's or quarter's end, by Money settings (off
 * by default), each invoice still owed in another currency is valued at that day's rate. The difference from
 * what it is booked at is an unrealised exchange gain or loss. The next run first reverses the last run's
 * entries, so the accounts only ever hold the latest valuation. What is booked on the invoice never changes:
 * the realised gain or loss on its payments is still measured from the invoice's own rate.
 */

const DAY = 86_400_000;
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The last period end on or before `today`: the month's or quarter's last day. */
export function lastPeriodEnd(today: Date, every: 'monthly' | 'quarterly'): Date {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const endOf = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0));
  if (every === 'monthly') {
    const thisEnd = endOf(y, m);
    return +thisEnd === +utcDay(today) ? thisEnd : endOf(y, m - 1);
  }
  const quarterEndMonth = Math.floor(m / 3) * 3 + 2;
  const thisEnd = endOf(y, quarterEndMonth);
  return +thisEnd === +utcDay(today) ? thisEnd : endOf(y, quarterEndMonth - 3);
}

async function today() {
  const company = await Company.findOne().select('timezone').lean<{ timezone?: string }>();
  return companyDay(new Date(), company?.timezone ?? 'UTC');
}

/** Whether the scheduled run has work: revaluation is on and the last period end has no run yet. */
export async function revaluationDue() {
  const { isBillingOn } = await import('./billing.masters.js');
  if (!(await isBillingOn())) return { due: false, reason: 'Billing is off' } as const;
  const { revaluation } = await billingSettings();
  if (revaluation === 'off') return { due: false, reason: 'Revaluation is off (Money settings)' } as const;
  const periodEnd = lastPeriodEnd(await today(), revaluation);
  if (await RevaluationRun.exists({ periodEnd })) return { due: false, reason: `${Fmt.calendarDate(periodEnd)} is revalued already`, periodEnd } as const;
  return { due: true, reason: 'Due', periodEnd } as const;
}

/**
 * Revalues every open foreign-currency invoice at `periodEnd` (by default the last month's or quarter's end),
 * after reversing the run before it. One run per period end.
 */
export async function revalue(options: { periodEnd?: Date; trigger: 'schedule' | 'manual' }, ctx: OpsContext) {
  const settings = await billingSettings();
  if (!options.periodEnd && settings.revaluation === 'off') throw refuse('Revaluation is off. Choose monthly or quarterly in Money settings, or give the day to revalue at.');
  const periodEnd = utcDay(options.periodEnd ?? lastPeriodEnd(await today(), settings.revaluation === 'off' ? 'monthly' : settings.revaluation));
  if (await RevaluationRun.exists({ periodEnd })) throw conflict(`${Fmt.calendarDate(periodEnd)} is revalued already.`);
  if (await RevaluationRun.exists({ periodEnd: { $gt: periodEnd } })) throw conflict('A later period end is revalued already.');
  const base = await baseCurrency();
  // Every currency still owed needs its rate on the day before anything is reversed (#343): a run that reversed the last
  // valuation and booked nothing new for a currency would leave the accounts without one, and still look successful.
  const invoices = await Invoice.find({ kind: 'invoice', status: 'approved', currencyId: { $ne: base.id }, date: { $lte: periodEnd } }).lean() as Plain[];
  const owed = await openOn(invoices, periodEnd);
  const rates = new Map<string, number>();
  const missing = new Set<string>();
  for (const inv of invoices) {
    const id = String(inv.currencyId);
    if (rates.has(id) || owed.get(String(inv._id))!.open <= 0) continue;
    const currency = await currencyUnits(id);
    try { rates.set(id, await rateOrRefuse(currency.id, base.id, periodEnd)); } catch { missing.add(currency.code); }
  }
  if (missing.size) {
    const codes = [...missing].sort().join(', ');
    const message = `Open invoices were not revalued at ${Fmt.calendarDate(periodEnd)}: there is no ${codes} rate for that day. Add it under Exchange rates, then revalue again.`;
    const refId = `revalue-${periodEnd.toISOString().slice(0, 10)}`;
    if (!(await Message.exists({ refId, resolved: { $exists: false } }))) {
      await post(queue('invoices'), new Date(), { title: 'Revaluation is waiting for a rate', text: message, buttons: [{ label: 'Open exchange rates', nav: { view: 'masters', masterEntity: 'exchange-rates' } }], refId }, ctx);
    }
    throw refuse(message, { missing: [...missing] });
  }
  const run = await RevaluationRun.create({ periodEnd, at: new Date(), trigger: options.trigger, createdBy: ctx.actorId });
  try {
    // Reverse the last run, the day after its period end.
    const previous = await RevaluationRun.findOne({ periodEnd: { $lt: periodEnd } }).sort({ periodEnd: -1 }).lean() as Plain | null;
    let reversedMinor = 0;
    if (previous) {
      const entries = await ExchangeDifference.find({ runId: previous._id, kind: 'unrealised' }).lean() as Plain[];
      const reversalDay = new Date(new Date(previous.periodEnd as string).getTime() + DAY);
      if (entries.length) {
        await ExchangeDifference.insertMany(entries.map((e) => ({
          kind: 'reversal', date: reversalDay, customerId: e.customerId, invoiceId: e.invoiceId, currencyId: e.currencyId, baseCurrencyId: e.baseCurrencyId,
          amountMinor: -Number(e.amountMinor), bookedRate: e.bookedRate, actualRate: e.actualRate, runId: run._id, reversesId: e._id, createdBy: ctx.actorId,
        })));
      }
      reversedMinor = -entries.reduce((s, e) => s + Number(e.amountMinor), 0);
    }

    const entries: Plain[] = [];
    for (const inv of invoices) {
      const { open, baseOpen } = owed.get(String(inv._id))!;
      if (open <= 0) continue;
      const currency = await currencyUnits(inv.currencyId);
      const rate = rates.get(currency.id)!;
      const amountMinor = applyRate(open, rate, currency.minorUnits, base.minorUnits) - baseOpen;
      if (!amountMinor) continue;
      entries.push({
        kind: 'unrealised', date: periodEnd, customerId: inv.customerId, invoiceId: inv._id, currencyId: inv.currencyId, baseCurrencyId: base.id,
        amountMinor, bookedRate: inv.rateToBase, actualRate: rate, runId: run._id, createdBy: ctx.actorId,
      });
    }
    if (entries.length) await ExchangeDifference.insertMany(entries);
    const netMinor = entries.reduce((s, e) => s + Number(e.amountMinor), 0);
    await RevaluationRun.updateOne({ _id: run._id }, { $set: { invoices: entries.length, netMinor, reversedMinor, reversedRunId: previous?._id, missing: [] } });
    await Message.updateMany({ refId: `revalue-${periodEnd.toISOString().slice(0, 10)}`, resolved: { $exists: false } }, { $set: { resolved: 'Revalued' } });
    await log(ctx, new Date(), `Open invoices revalued at ${Fmt.calendarDate(periodEnd)}: ${entries.length} invoice${entries.length === 1 ? '' : 's'}`, { entity: 'revaluations', entityId: run._id });
  } catch (err) {
    // A run that fails leaves nothing behind, so it can simply be run again.
    await ExchangeDifference.deleteMany({ runId: run._id });
    await RevaluationRun.deleteOne({ _id: run._id });
    throw err;
  }
  return presentRun(await RevaluationRun.findById(run._id).lean() as Plain);
}

export interface RunView { id: string; periodEnd: Date; at: Date; trigger: string; invoices: number; netMinor: number; reversedMinor: number; missing: string[] }
const presentRun = ({ _id, ...r }: Plain): RunView => ({ ...(r as Omit<RunView, 'id'>), id: String(_id) });

export async function listRuns() {
  const runs = await RevaluationRun.find().sort({ periodEnd: -1 }).limit(24).lean() as Plain[];
  return runs.map(presentRun);
}
