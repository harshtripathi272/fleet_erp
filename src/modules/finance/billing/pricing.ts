import * as Fmt from '../../../core/format/regional.js';
import { NotFoundError } from '../../../core/errors/index.js';
import type { Plain } from '../../../core/masters/types.js';
import { Product } from '../../cargo/models/product.model.js';
import { Consignment } from '../../operations/models/cargo.model.js';
import { presentConsignment } from '../../operations/consignments.service.js';
import { refuse } from '../../operations/support.js';
import { routeLabel } from '../../operations/trips.service.js';
import { applyRate, rateBetween } from '../finance.service.js';
import { Currency } from '../models/currency.model.js';
import type { BillingSettings } from '../settings.service.js';
import { Party } from '../../parties/models/party.model.js';
import { CustomerRate } from './billing.model.js';
import { ChargeType } from '../../freight/models/freight.model.js';

/**
 * Prices a closed trip for its customer (#61): the customer's rate for the trip's route and product on the
 * trip's date, charged on the delivered (or loaded) quantity, topped up to the minimum charge, less any
 * shortage beyond the allowance, with tax by Money settings. Amounts are in the invoice's currency.
 */

export interface PricedLine {
  kind: 'freight' | 'minimum' | 'shortage' | 'other';
  description: string;
  tripId?: unknown;
  consignmentId?: unknown;
  rateId?: unknown;
  qty: number;
  unit?: string;
  unitPriceMinor: number;
  taxPercent: number;
  /**
   * The line's amount as agreed, when it isn't qty × unit price rounded (#347): a consignment's accepted revenue is
   * invoiced at exactly that amount; its quantity and unit price are shown for information.
   */
  amountMinor?: number;
}

export interface Line extends PricedLine { amountMinor: number; taxMinor: number; netMinor: number }

const UNIT: Record<string, string> = { per_trip: 'trip', per_tonne: 't', per_litre_20: 'L at 20 °C', per_km: 'km' };
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** The rate between two currencies on a day, or a refusal saying which rate to add. */
export async function rateOrRefuse(fromId: string, toId: string, date: Date): Promise<number> {
  try {
    return (await rateBetween(fromId, toId, date)).rate;
  } catch (err) {
    if (err instanceof NotFoundError) throw refuse(`${err.message}. Add the rate under Exchange rates.`);
    throw err;
  }
}

export async function currencyUnits(id: unknown) {
  const c = await Currency.findById(id).select('code minorUnits').lean();
  if (!c) throw refuse('The currency was not found.');
  return { id: String(c._id), code: String(c.code), minorUnits: Number(c.minorUnits ?? 2) };
}

/** The customer's own invoice currency and payment terms, from its party record. */
export const termsOf = async (customerId: unknown) => Party.findById(customerId).select('currencyId paymentTermsDays').lean() as Promise<Plain | null>;

/** The day a trip is priced on: when it left, or was planned to. */
export const tripDay = (trip: Plain) => new Date((trip.dispatchedAt ?? trip.plannedStart) as string);

/** The most specific active rate for the trip on its day: its route and product beat a rate for any. */
export async function rateFor(trip: Plain): Promise<Plain> {
  const day = tripDay(trip);
  const candidates = await CustomerRate.find({
    customerId: trip.customerId, status: 'active',
    $and: [
      { $or: [{ validFrom: { $exists: false } }, { validFrom: null }, { validFrom: { $lte: day } }] },
      { $or: [{ validTo: { $exists: false } }, { validTo: null }, { validTo: { $gte: new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate())) } }] },
      { $or: [{ routeId: { $exists: false } }, { routeId: null }, ...(trip.routeId ? [{ routeId: trip.routeId }] : [])] },
      { $or: [{ productId: { $exists: false } }, { productId: null }, ...(trip.productId ? [{ productId: trip.productId }] : [])] },
    ],
  }).lean() as Plain[];
  const score = (r: Plain) => (r.routeId ? 2 : 0) + (r.productId ? 1 : 0);
  const best = candidates.sort((a, b) => score(b) - score(a) || +new Date((b.validFrom ?? 0) as string) - +new Date((a.validFrom ?? 0) as string))[0];
  if (!best) throw refuse(`No customer rate covers ${trip.number} on ${Fmt.date(day)}. Add its lane to the customer's rate contract, or price its consignment by hand.`);
  return best;
}

/** Litres at 20 °C, tonnes, or km driven loaded, as the rate is charged. */
async function quantity(basis: string, measure: Plain | undefined, productId: unknown, label: string): Promise<number> {
  if (!measure) throw refuse(`${label} has no ${basis === 'per_trip' ? '' : 'measured '}quantity.`);
  const unit = String(measure.unit ?? '').toLowerCase();
  const litres = (measure.std20L ?? (/^(l|ltr|litres?)$/.test(unit) ? measure.qty : undefined)) as number | undefined;
  if (basis === 'per_litre_20') {
    // Litres as measured are not litres at 20 °C: fuel expands with heat, so the line would charge a volume it doesn't name (#265).
    if (measure.std20L === undefined || measure.std20L === null) {
      throw refuse(/^(l|ltr|litres?)$/.test(unit) || measure.ambientL !== undefined
        ? `${label} needs litres at 20 °C: add its temperature and density, or the certificate's litres at 20 °C.`
        : `${label} is measured in ${measure.unit}; a rate per litre at 20 °C needs litres at 20 °C.`);
    }
    return round3(Number(measure.std20L));
  }
  // per tonne
  if (/^(t|mt|tonnes?|tons?)$/.test(unit)) return round3(Number(measure.qty));
  if (unit === 'kg') return round3(Number(measure.qty) / 1000);
  const density = Number(measure.density ?? (await Product.findById(productId).select('densityKgPerL').lean())?.densityKgPerL ?? 0);
  // Density is kg/m³ on a measure (835), kg/L on a product (0.835).
  const kgPerL = density > 10 ? density / 1000 : density;
  const volume = (measure.std20L ?? measure.ambientL ?? litres) as number | undefined;
  if (!kgPerL || volume === undefined) throw refuse(`${label} has no weight or density, so it can't be charged per tonne.`);
  return round3((Number(volume) * kgPerL) / 1000);
}

/** km from the first loading to the last offloading. */
function loadedKm(trip: Plain): number {
  const stops = (trip.stops ?? []) as Array<{ kind: string; legKm: number }>;
  const first = stops.findIndex((s) => s.kind === 'load');
  const last = stops.map((s) => s.kind).lastIndexOf('offload');
  if (first < 0 || last <= first) return 0;
  return round3(stops.slice(first + 1, last + 1).reduce((km, s) => km + Number(s.legKm ?? 0), 0));
}

/** The tax on a line, by Money settings: none, the company's one rate, or the customer rate's own (per customer and product). */
export function taxPercentFor(settings: BillingSettings, rate: Plain | null): number {
  if (settings.taxMode === 'none') return 0;
  if (settings.taxMode === 'single') return settings.taxRatePercent;
  return Number(rate?.taxRatePercent ?? settings.taxRatePercent);
}

/** A line's amount, net and tax, with prices including or excluding tax. */
export function totalLine(line: PricedLine, pricesIncludeTax: boolean): Line {
  const amountMinor = line.amountMinor !== undefined ? Math.round(line.amountMinor) : Math.round(line.qty * line.unitPriceMinor);
  const p = line.taxPercent;
  const taxMinor = !p ? 0 : pricesIncludeTax ? Math.round((amountMinor * p) / (100 + p)) : Math.round((amountMinor * p) / 100);
  return { ...line, amountMinor, taxMinor, netMinor: pricesIncludeTax ? amountMinor - taxMinor : amountMinor };
}

export function totals(lines: Line[], pricesIncludeTax: boolean) {
  const netMinor = lines.reduce((s, l) => s + l.netMinor, 0);
  const taxMinor = lines.reduce((s, l) => s + l.taxMinor, 0);
  return { netMinor, taxMinor, totalMinor: pricesIncludeTax ? lines.reduce((s, l) => s + l.amountMinor, 0) : netMinor + taxMinor };
}

/** The invoice currency: the customer's own currency, else the rate's. */
export const invoiceCurrencyOf = (terms: Plain | null, rate: Plain) => String(terms?.currencyId ?? (rate.price as Plain).currencyId);

/* ---------- From consignments (#135, design 3.5.9) ---------- */

const LIVE = { status: { $nin: ['cancelled', 'draft'] } };
const LINE_KIND: Record<string, PricedLine['kind']> = { freight: 'freight', minimum: 'minimum', deduction: 'other', charge: 'other' };

/** The trip's consignments for one customer, or for all of them. */
export const tripConsignments = (tripId: unknown, customerId?: unknown) =>
  Consignment.find({ tripId, ...LIVE, ...(customerId ? { customerId } : {}) }).sort({ bookedAt: 1, _id: 1 }).lean() as Promise<Plain[]>;

/**
 * True when the trip is priced by its consignments (some has a price of its own) rather than by the customer rate
 * table. A trip whose consignments carry no price at all keeps the customer rates (#61).
 */
export async function pricedByConsignments(tripId: unknown) {
  return Boolean(await Consignment.exists({ tripId, ...LIVE, 'revenue.status': { $in: ['estimated', 'priced', 'frozen', 'invoiced'] } }));
}

/**
 * The customers a trip bills: each consignment's customer, else the trip's own. A trip carrying several customers'
 * loads with no price of their own bills each customer for its own loads at its own rate (#266).
 */
export async function tripCustomers(trip: Plain): Promise<string[]> {
  const customers = [...new Set((await tripConsignments(trip._id)).map((c) => String(c.customerId ?? '')).filter(Boolean))];
  return customers.length ? customers : [String(trip.customerId)];
}

/** Why the customer's consignments on the trip can't be invoiced yet, or nothing. */
export function consignmentProblem(cns: Plain[]): string | undefined {
  for (const c of cns) {
    const r = c.revenue as Plain | undefined;
    if (!r || r.status === 'unpriced') return `${c.number} has no price${r?.problem ? `: ${r.problem}` : ''}. Add its rate on the consignment.`;
  }
  return undefined;
}

/** The currency of the customer's consignments' revenue. */
export const consignmentCurrency = (cns: Plain[]) => (cns.find((c) => (c.revenue as Plain | undefined)?.currencyId)?.revenue as Plain | undefined)?.currencyId as string | undefined;

/**
 * The invoice lines for one customer's consignments on a trip: each consignment's accepted revenue lines, without
 * costs, converted to `currencyId` on `date`. A consignment already invoiced is left out.
 */
export async function consignmentLines(trip: Plain, customerId: string, currencyId: string, date: Date, settings: BillingSettings): Promise<PricedLine[]> {
  const cns = (await tripConsignments(trip._id, customerId)).filter((c) => !((c.revenue as Plain | undefined)?.invoiceIds as unknown[] | undefined)?.length);
  const problem = consignmentProblem(cns);
  if (problem) throw refuse(problem);
  const to = await currencyUnits(currencyId);
  const costs = new Set((await ChargeType.find({ direction: 'cost' }).select('_id').lean()).map((t) => String(t._id)));
  const notTaxed = new Set((await ChargeType.find({ taxable: false }).select('_id').lean()).map((t) => String(t._id)));
  const lines: PricedLine[] = [];
  for (const c of cns) {
    const r = c.revenue as Plain;
    const from = await currencyUnits(r.currencyId);
    const factor = (from.id === to.id ? 1 : await rateOrRefuse(from.id, to.id, date)) * 10 ** (to.minorUnits - from.minorUnits);
    for (const l of (r.lines ?? []) as Plain[]) {
      if (l.accepted === false || costs.has(String(l.chargeTypeId))) continue;
      const amount = Number(l.amountMinor);
      const qty = Number(l.qty);
      const byUnit = Number.isFinite(qty) && qty !== 0 && Number.isFinite(Number(l.unitPriceMinor));
      const taxPercent = settings.taxMode === 'none' || notTaxed.has(String(l.chargeTypeId)) ? 0
        : settings.taxMode === 'single' ? settings.taxRatePercent : Number(l.taxPercent ?? settings.taxRatePercent);
      // The accepted amount is the line's amount, to the minor unit (#347); quantity and unit price are for reading.
      const amountMinor = Math.round(amount * factor);
      lines.push({
        kind: LINE_KIND[String(l.kind)] ?? 'other', tripId: trip._id, consignmentId: c._id,
        description: `${trip.number} · ${c.number} · ${l.description}`,
        qty: byUnit ? round3(qty) : 1, unit: byUnit ? (l.unit as string | undefined) : undefined,
        unitPriceMinor: byUnit ? (amount * factor) / qty : amountMinor, amountMinor, taxPercent,
      });
    }
  }
  if (!lines.length) throw refuse(`Nothing to charge on ${trip.number} for this customer.`);
  return lines;
}

/** The lines for one customer's part of a closed trip (the trip's customer by default), in `currencyId` on `date`. */
export async function priceTrip(trip: Plain, currencyId: string, date: Date, settings: BillingSettings, customerId: unknown = trip.customerId): Promise<PricedLine[]> {
  const rate = await rateFor({ ...trip, customerId });
  const price = rate.price as { amountMinor: number; currencyId: unknown };
  const from = await currencyUnits(price.currencyId);
  const to = await currencyUnits(currencyId);
  const convert = async (minor: number, fromId: string, fromUnits: number) => {
    if (fromId === to.id) return minor;
    return applyRate(minor, await rateOrRefuse(fromId, to.id, date), fromUnits, to.minorUnits);
  };
  const route = await routeLabel(trip as never);
  const taxPercent = taxPercentFor(settings, rate);
  const lines: PricedLine[] = [];
  // Each consignment's loaded and delivered totals, in the shape this pricing reads (#135).
  // Only this customer's loads: another customer's are billed to that customer (#266). A load with no customer is the trip's.
  const consignments = (await Consignment.find({ tripId: trip._id, status: { $nin: ['cancelled', 'draft'] } }).sort({ loadedAt: 1 }).lean() as Plain[])
    .filter((c) => String(c.customerId ?? trip.customerId) === String(customerId)).map((c) => presentConsignment(c, null));
  const basis = String(rate.basis);
  // The unit price is converted with more precision than a minor unit allows, so 37,850 L × 0.0123 USD stays right.
  const unitPrice = Number(price.amountMinor) * (from.id === to.id ? 1 : await rateOrRefuse(from.id, to.id, date)) * 10 ** (to.minorUnits - from.minorUnits);
  const base = { tripId: trip._id, rateId: rate._id, unit: UNIT[basis], taxPercent, kind: 'freight' as const };
  let freightMinor = 0;
  if (basis === 'per_trip' || basis === 'per_km') {
    const qty = basis === 'per_trip' ? 1 : loadedKm(trip);
    if (basis === 'per_km' && !qty) throw refuse(`${trip.number} has no loaded km to charge.`);
    lines.push({ ...base, description: `${trip.number} · ${route}`, qty, unitPriceMinor: unitPrice });
    freightMinor = Math.round(qty * Number(price.amountMinor));
  } else {
    for (const c of consignments) {
      const measure = (settings.billOn === 'loaded' ? c.load : c.delivered ?? undefined) as Plain | undefined;
      const qty = await quantity(basis, measure, c.productId, `Consignment ${c.number}`);
      lines.push({ ...base, consignmentId: c.id, description: `${trip.number} · ${route} · ${settings.billOn === 'loaded' ? 'loaded' : 'delivered'}`, qty, unitPriceMinor: unitPrice });
      freightMinor += Math.round(qty * Number(price.amountMinor));
    }
    if (!lines.length) throw refuse(`Nothing was loaded on ${trip.number}.`);
  }
  const minimum = rate.minimumCharge as { amountMinor: number } | undefined;
  if (minimum && freightMinor < minimum.amountMinor) {
    lines.push({ ...base, kind: 'minimum', description: `${trip.number} · up to the minimum charge`, qty: 1, unit: undefined, unitPriceMinor: await convert(minimum.amountMinor - freightMinor, from.id, from.minorUnits) });
  }
  if (settings.shortageOnInvoice === 'deduct') {
    for (const c of consignments) {
      const s = c.shortage as { netShortL?: number; pricePerL?: { amountMinor: number; currencyId: unknown } } | undefined;
      if (!s?.netShortL || s.netShortL <= 0 || !s.pricePerL) continue;
      const per = await currencyUnits(s.pricePerL.currencyId);
      const unit = Number(s.pricePerL.amountMinor) * (per.id === to.id ? 1 : await rateOrRefuse(per.id, to.id, date)) * 10 ** (to.minorUnits - per.minorUnits);
      lines.push({ kind: 'shortage', tripId: trip._id, consignmentId: c.id, description: `${trip.number} · shortage beyond the allowance`, qty: round3(s.netShortL), unit: 'L', unitPriceMinor: -unit, taxPercent });
    }
  }
  return lines;
}
