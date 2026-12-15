import * as Fmt from '../../core/format/regional.js';
import { csv, xlsx } from '../../core/export/xlsx.js';
import type { Plain } from '../../core/masters/types.js';
import { Product } from '../cargo/models/product.model.js';
import { Currency } from '../finance/models/currency.model.js';
import { Vehicle } from '../fleet/models/vehicle.model.js';
import { Place } from '../geography/models/place.model.js';
import { Party } from '../parties/models/party.model.js';
import { consignmentsFilter, consignmentsSort, presentConsignment, seesRevenue } from './consignments.service.js';
import { Consignment } from './models/cargo.model.js';
import { Trip } from './models/trip.model.js';
import type * as S from './operations.schema.js';
import type { OpsContext } from './support.js';

/**
 * The consignment report (#135 Part 4, design 3.11.6): the statement a transporter sends a customer, and what the
 * office looks back at. Its columns are a choice; the default is the 8 Nov view (trip, vehicle, invoice date,
 * consignment note, product, quantity, route, distance). Money columns only for those who may see money. The same
 * rows download as an Excel workbook or CSV.
 */

type Row = { c: Plain; trip?: Plain; plate?: string; product?: Plain; names: (id: unknown) => string | undefined; place: (id: unknown) => string | undefined; currency?: Plain };
interface Column { key: string; label: string; money?: boolean; value: (r: Row) => string | number | undefined }

const legs = (c: Plain, kind: 'pickup' | 'drop') => ((c.legs ?? []) as Plain[]).filter((l) => l.kind === kind && l.status !== 'skipped');
const unitOf = (c: Plain) => String((c.lines as Plain[] | undefined)?.[0]?.unit ?? '');
/** Loaded, or delivered as the consignee took it, in the first goods line's unit: goods in another unit aren't added in. */
const doneQty = (c: Plain, kind: 'pickup' | 'drop') => {
  const done = legs(c, kind).filter((l) => l.status === 'done');
  return done.length ? done.flatMap((l) => (l.actual ?? []) as Plain[]).filter((m) => !m.unit || m.unit === unitOf(c)).reduce((s, m) => s + Number(kind === 'drop' ? m.accepted ?? m.qty : m.qty), 0) : undefined;
};
const firstAt = (c: Plain, kind: 'pickup' | 'drop', last = false) => {
  const done = legs(c, kind).filter((l) => l.recordedAt).sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
  return last ? done.at(-1) : done[0];
};
const date = (v: unknown) => (v ? Fmt.date(new Date(v as string)) : undefined);
const round = (n: number | undefined, d = 3) => (n === undefined ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const minorOut = (r: Row, minor: unknown) => (minor === undefined || minor === null ? undefined : round(Number(minor) / 10 ** Number(r.currency?.minorUnits ?? 2), 2));

export const COLUMNS: Column[] = [
  { key: 'tripNo', label: 'Trip no.', value: (r) => r.trip?.number as string | undefined },
  { key: 'vehicleNo', label: 'Vehicle no.', value: (r) => r.plate },
  { key: 'invoiceDate', label: 'Invoice date', value: (r) => {
    const invoice = ((r.c.documents ?? []) as Plain[]).find((d) => legs(r.c, 'pickup').some((l) => String(l.id) === String(d.legId)));
    return date(invoice?.date ?? invoice?.at ?? r.c.loadedAt);
  } },
  { key: 'lrNo', label: 'Consignment note', value: (r) => ((r.c.references as Plain | undefined)?.lrNo as string | undefined) ?? (r.c.number as string) },
  { key: 'product', label: 'Product', value: (r) => r.product?.name as string | undefined },
  /** The furthest it got: delivered, else loaded, else booked. The Loaded and Delivered columns keep the two apart. */
  { key: 'quantity', label: 'Quantity', value: (r) => round(doneQty(r.c, 'drop') ?? doneQty(r.c, 'pickup') ?? ((r.c.lines as Plain[] | undefined)?.[0]?.plannedQty as number | undefined)) },
  { key: 'unit', label: 'Unit', value: (r) => (r.c.lines as Plain[] | undefined)?.[0]?.unit as string | undefined },
  { key: 'route', label: 'Route', value: (r) => {
    const from = legs(r.c, 'pickup')[0];
    const to = legs(r.c, 'drop').at(-1);
    return `${r.place(from?.placeId) ?? 'to be confirmed'} → ${r.place(to?.placeId) ?? 'to be confirmed'}`;
  } },
  { key: 'leadKm', label: 'Distance (km)', value: (r) => (r.c.leadKm ? Math.round(Number(r.c.leadKm)) : undefined) },
  { key: 'number', label: 'Consignment no.', value: (r) => r.c.number as string },
  { key: 'customer', label: 'Customer', value: (r) => r.names(r.c.customerId) },
  { key: 'consignor', label: 'Consignor', value: (r) => (r.c.consignor as Plain | undefined)?.name as string | undefined ?? r.names(r.c.consignorPartyId) },
  { key: 'consignee', label: 'Consignee', value: (r) => (r.c.consignee as Plain | undefined)?.name as string | undefined ?? r.names(r.c.consigneePartyId) ?? r.names(r.c.customerId) },
  { key: 'loadedQty', label: 'Loaded', value: (r) => round(doneQty(r.c, 'pickup')) },
  { key: 'deliveredQty', label: 'Delivered', value: (r) => round(doneQty(r.c, 'drop')) },
  { key: 'difference', label: 'Difference', value: (r) => {
    const a = doneQty(r.c, 'pickup'); const b = doneQty(r.c, 'drop');
    return a !== undefined && b !== undefined ? round(a - b) : undefined;
  } },
  { key: 'loadedAt', label: 'Loaded at', value: (r) => r.place(firstAt(r.c, 'pickup')?.placeId) },
  { key: 'loadedOn', label: 'Loaded on', value: (r) => date(firstAt(r.c, 'pickup')?.recordedAt ?? r.c.loadedAt) },
  { key: 'deliveredAt', label: 'Delivered at', value: (r) => r.place(firstAt(r.c, 'drop', true)?.placeId) },
  { key: 'deliveredOn', label: 'Delivered on', value: (r) => date(r.c.deliveredAt ?? firstAt(r.c, 'drop', true)?.recordedAt) },
  { key: 'hoursOnRoad', label: 'Hours on the road', value: (r) => {
    const up = firstAt(r.c, 'pickup')?.recordedAt; const down = r.c.deliveredAt;
    return up && down ? Math.round(((new Date(down as string).getTime() - new Date(up as string).getTime()) / 36e5) * 10) / 10 : undefined;
  } },
  { key: 'podNo', label: 'Proof of delivery no.', value: (r) => legs(r.c, 'drop').map((l) => (l.pod as Plain | undefined)?.number).filter(Boolean).join(', ') || undefined },
  { key: 'status', label: 'Status', value: (r) => String(r.c.status).replace(/_/g, ' ') },
  { key: 'freight', label: 'Before tax', money: true, value: (r) => minorOut(r, (r.c.revenue as Plain | undefined)?.subtotalMinor) },
  { key: 'total', label: 'Total', money: true, value: (r) => minorOut(r, (r.c.revenue as Plain | undefined)?.totalMinor) },
  { key: 'currency', label: 'Currency', money: true, value: (r) => r.currency?.code as string | undefined },
  { key: 'priced', label: 'Priced', money: true, value: (r) => (r.c.revenue as Plain | undefined)?.status as string | undefined },
];
export const DEFAULT_COLUMNS = ['tripNo', 'vehicleNo', 'invoiceDate', 'lrNo', 'product', 'loadedQty', 'deliveredQty', 'unit', 'route', 'leadKm'];

export type ReportQuery = S.ConsignmentsQuery & { columns?: string };

/** How many rows the screen shows at most. The totals and the downloads always cover every consignment that matches. */
export const REPORT_ROWS = 500;

/** The records the rows name, looked up once for the rows being made. */
async function lookups(rows: Plain[]) {
  const trips = new Map((await Trip.find({ _id: { $in: rows.map((c) => c.tripId).filter(Boolean) } }).select('number vehicleId').lean()).map((t) => [String(t._id), t as Plain]));
  const plates = new Map((await Vehicle.find({ _id: { $in: [...trips.values()].map((t) => t.vehicleId) } }).select('registrationNumber').lean()).map((v) => [String(v._id), String((v as Plain).registrationNumber)]));
  const products = new Map((await Product.find({ _id: { $in: rows.map((c) => c.productId).filter(Boolean) } }).select('name').lean()).map((p) => [String(p._id), p as Plain]));
  const partyIds = rows.flatMap((c) => [c.customerId, c.consignorPartyId, c.consigneePartyId]).filter(Boolean);
  const parties = new Map((await Party.find({ _id: { $in: partyIds } }).select('name').lean()).map((p) => [String(p._id), String((p as Plain).name)]));
  const placeIds = rows.flatMap((c) => ((c.legs ?? []) as Plain[]).map((l) => l.placeId)).filter(Boolean);
  const places = new Map((await Place.find({ _id: { $in: placeIds } }).select('name').lean()).map((p) => [String(p._id), String((p as Plain).name)]));
  return { trips, plates, products, parties, places };
}

export async function consignmentReport(query: ReportQuery, ctx: OpsContext, all = false) {
  const money = seesRevenue(ctx.can);
  const available = COLUMNS.filter((c) => money || !c.money);
  const asked = (query.columns ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const columns = (asked.length ? asked : DEFAULT_COLUMNS).map((k) => available.find((c) => c.key === k)).filter((c): c is Column => Boolean(c));
  const filter = await consignmentsFilter(query);
  const currencies = new Map((await Currency.find().select('code minorUnits').lean()).map((x) => [String(x._id), x as Plain]));

  const table: Plain[] = [];
  const add = async (rows: Plain[]) => {
    const { trips, plates, products, parties, places } = await lookups(rows);
    for (const c of rows) {
      const trip = c.tripId ? trips.get(String(c.tripId)) : undefined;
      const r: Row = {
        c, trip, plate: trip ? plates.get(String(trip.vehicleId)) : undefined, product: products.get(String(c.productId)),
        names: (id) => (id ? parties.get(String(id)) : undefined), place: (id) => (id ? places.get(String(id)) : undefined),
        currency: currencies.get(String((c.revenue as Plain | undefined)?.currencyId)),
      };
      table.push(Object.fromEntries(columns.map((col) => [col.key, col.value(r) ?? null])));
    }
  };

  // Every consignment that matches counts in the totals (#278): how many, the weights per unit, the distance, and
  // money per currency. The rows are made a batch at a time, so a long period doesn't hold every record at once.
  const quantities = new Map<string, { qty: number; loaded: number; delivered: number }>();
  const amounts = new Map<string, { amountMinor: number; minorUnits: number }>();
  const limit = all ? Number.POSITIVE_INFINITY : Math.min(Number(query.limit ?? REPORT_ROWS), REPORT_ROWS);
  const skip = all ? 0 : (Number(query.page ?? 1) - 1) * limit;
  let km = 0, total = 0;
  let batch: Plain[] = [];
  for await (const doc of Consignment.find(filter).sort(consignmentsSort(query, true)).allowDiskUse(true).lean().cursor()) {
    const c = doc as Plain;
    const unit = unitOf(c);
    const loaded = doneQty(c, 'pickup'), delivered = doneQty(c, 'drop');
    const was = quantities.get(unit) ?? { qty: 0, loaded: 0, delivered: 0 };
    quantities.set(unit, {
      qty: was.qty + (delivered ?? loaded ?? Number((c.lines as Plain[] | undefined)?.[0]?.plannedQty ?? 0)),
      loaded: was.loaded + (loaded ?? 0), delivered: was.delivered + (delivered ?? 0),
    });
    km += Number(c.leadKm ?? 0);
    const rev = c.revenue as Plain | undefined;
    const cur = rev?.currencyId ? currencies.get(String(rev.currencyId)) : undefined;
    if (money && cur && rev?.totalMinor !== undefined) {
      const sum = amounts.get(String(cur.code)) ?? { amountMinor: 0, minorUnits: Number(cur.minorUnits ?? 2) };
      amounts.set(String(cur.code), { ...sum, amountMinor: sum.amountMinor + Number(rev.totalMinor) });
    }
    if (total >= skip && total < skip + limit) batch.push(presentConsignment(c, ctx.can));
    total += 1;
    if (batch.length >= REPORT_ROWS) { await add(batch); batch = []; }
  }
  if (batch.length) await add(batch);
  return {
    columns: columns.map(({ key, label, money: m }) => ({ key, label, money: Boolean(m) })),
    rows: table,
    totals: {
      count: total,
      quantities: [...quantities].map(([unit, q]) => ({ unit, qty: round(q.qty), loaded: round(q.loaded), delivered: round(q.delivered) })),
      km: Math.round(km),
      money: [...amounts].map(([currency, a]) => ({ currency, amountMinor: a.amountMinor, minorUnits: a.minorUnits })),
    },
    available: available.map(({ key, label, money: m }) => ({ key, label, money: Boolean(m) })),
    total,
  };
}

/** The report as a file: exactly the columns and filters asked for, with every consignment that matches. */
export async function consignmentReportFile(query: ReportQuery, ctx: OpsContext, kind: 'xlsx' | 'csv') {
  const report = await consignmentReport(query, ctx, true);
  const sheet = [report.columns.map((c) => c.label), ...report.rows.map((r) => report.columns.map((c) => r[c.key] as string | number | null))];
  return kind === 'xlsx'
    ? { body: xlsx('Consignments', sheet), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: 'consignments.xlsx' }
    : { body: csv(sheet), mime: 'text/csv; charset=utf-8', name: 'consignments.csv' };
}
