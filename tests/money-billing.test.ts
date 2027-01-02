// December money sweep, billing: no trip billed twice, payments that apply whole or not at all and can be reversed,
// credit notes that free their trips, past statements that agree with themselves, and an export a spreadsheet can't run.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { CustomerPayment, ExchangeDifference, Invoice, InvoiceClaim } from '../src/modules/finance/billing/billing.model.js';
import { csvCell } from '../src/modules/finance/billing/export.service.js';
import { totalLine } from '../src/modules/finance/billing/pricing.js';
import { Consignment } from '../src/modules/operations/models/cargo.model.js';
import { Message } from '../src/modules/operations/models/message.model.js';
import { Party } from '../src/modules/parties/models/party.model.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

let owner: Session, ops: Session, fin: Session;
const ids: Record<string, string> = {};
type Trip = { id: string; number: string };

const as = (s: { token: string }) => ({
  get: (path: string) => api().get(`/api/v1${path}`).set(bearer(s)),
  post: (path: string, body: unknown = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body as object),
  put: (path: string, body: unknown) => api().put(`/api/v1${path}`).set(bearer(s)).send(body as object),
  patch: (path: string, body: unknown) => api().patch(`/api/v1${path}`).set(bearer(s)).send(body as object),
});
const ok = <T = any>(res: { status: number; body: any }, status = 200): T => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data as T;
};

async function switchBillingOn(invoiceFrom?: string) {
  const company = ok(await as(owner).get('/company'));
  ok(await as(owner).put('/company', { modules: [...company.modules, 'billing'], version: company.version }));
  if (invoiceFrom) {
    const { version } = ok(await as(fin).get('/finance-settings'));
    ok(await as(fin).put('/finance-settings', { billing: { invoiceFrom }, version }));
  }
}
const rate = async (value: number, day: string) => ok(await as(fin).post('/exchange-rates', { baseCurrencyId: ids.USD, quoteCurrencyId: ids.ZMW, rate: value, effectiveDate: day, source: 'bank' }), 201);
const customerRate = async (body: Record<string, unknown>) =>
  ok(await as(fin).post('/customer-rates', { code: `R-${Math.random().toString(36).slice(2, 8)}`, name: 'Zambezi freight', customerId: ids.zambezi, validFrom: '2026-01-01', ...body }), 201);

/** A closed diesel trip for Zambezi with 38,000 L loaded and delivered; `delivery` replaces what the delivery records. */
async function closedTrip(delivery?: Record<string, unknown>): Promise<Trip & { loadId: string }> {
  ok(await as(ops).put(`/vehicle-states/${ids.v1}`, { placeId: ids.depot, fuelL: 200 }));
  const trip = ok(await as(ops).post('/trips', { customerId: ids.zambezi, vehicleId: ids.v1, driverId: ids.d1, routeId: ids.routeDar, plannedStart: '2026-11-03T06:00:00.000Z', productId: ids.diesel }), 201);
  const f = ok(await as(ops).get(`/trips/${trip.id}/funding`));
  const fuel = ok(await as(ops).post('/fund-requests', { tripId: trip.id, kind: 'fuel', litres: f.fuel.suggested }), 201);
  ok(await as(fin).post(`/fund-requests/${fuel.id}/decide`, { approve: true }));
  ok(await as(fin).post(`/fund-requests/${fuel.id}/issue`, { paymentMethodId: ids.pmDepot, reference: 'DP-1' }));
  ok(await as(ops).post(`/trips/${trip.id}/dispatch`));
  const load = ok(await as(ops).post('/consignments', { tripId: trip.id, productId: ids.diesel, invoiceNo: 'LD-1', qty: 38000, ambientL: 38000, tempC: 20, density: 835 }), 201);
  ok(await as(ops).post(`/consignments/${load.id}/delivery`, delivery ?? { podNo: 'POD-1', qty: 38000, ambientL: 38000, tempC: 20, density: 835, certStd20L: load.load.std20L }));
  ok(await as(ops).post(`/trips/${trip.id}/end`, { closingFuelL: 120 }));
  return { ...trip, loadId: load.id };
}

/** An approved USD 1,000.00 invoice for a closed trip, dated `day`. */
async function approvedInvoice(day = '2026-01-10') {
  const trip = await closedTrip();
  const draft = ok(await as(fin).post('/invoices/draft', { tripIds: [trip.id] })).drafted[0];
  const dated = ok(await as(fin).patch(`/invoices/${draft.id}`, { version: draft.version, date: day }));
  return { trip, invoice: ok(await as(fin).post(`/invoices/${dated.id}/approve`, { version: dated.version })) };
}
const pay = async (body: Record<string, unknown>) => as(fin).post('/payments-received', { customerId: ids.zambezi, ...body });

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  await loadSample(owner);
  ops = await userWithRole(owner, 'operations', 'Olivia Ops');
  fin = await userWithRole(owner, 'finance', 'Felix Finance');
  const lookups: Array<[string, string, string]> = [
    ['zambezi', 'parties', 'Zambezi'], ['v1', 'vehicles', 'ALC 4821'], ['d1', 'drivers', 'Joseph'], ['routeDar', 'routes', 'DAR-LSK'],
    ['depot', 'places', 'LSK-DEPOT'], ['diesel', 'products', 'DIESEL-50'], ['pmDepot', 'payment-methods', 'DEPOT'], ['pmCash', 'payment-methods', 'CASH'],
    ['ZMW', 'currencies', 'ZMW'], ['USD', 'currencies', 'USD'],
  ];
  for (const [key, master, search] of lookups) ids[key] = (await find(owner, master, search)).id;
});

describe('a trip is billed once', () => {
  test('two people drafting the same trip at the same moment make one draft (#349)', async () => {
    await switchBillingOn('on_demand');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const trip = await closedTrip();
    const [a, b] = await Promise.all([as(fin).post('/invoices/draft', { tripIds: [trip.id] }), as(fin).post('/invoices/draft', { tripIds: [trip.id] })]);
    const drafted = [...ok(a).drafted, ...ok(b).drafted];
    assert.equal(drafted.length, 1, 'one of the two drafted it');
    assert.deepEqual([...ok(a).skipped, ...ok(b).skipped].map((s: any) => s.reason), [`${trip.number} is already invoiced.`]);
    assert.equal(await Invoice.countDocuments({ tripIds: trip.id }), 1);

    // Cancelling the draft frees the trip; drafting again bills it once more.
    ok(await as(fin).post(`/invoices/${drafted[0].id}/cancel`, { version: drafted[0].version, reason: 'Duplicate of a paper invoice' }));
    assert.equal(await InvoiceClaim.countDocuments(), 0);
    assert.equal(ok(await as(fin).post('/invoices/draft', { tripIds: [trip.id] })).drafted.length, 1);
  });

  test('a wholly credited invoice frees its trip and its load\'s price; a part credit does not (#263)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const { trip, invoice } = await approvedInvoice();
    const part = ok(await as(fin).post(`/invoices/${invoice.id}/credit-notes`, { reason: 'Waiting time', lines: [{ description: 'Waiting', qty: 1, unitPriceMinor: 100_00 }] }), 201);
    ok(await as(fin).post(`/invoices/${part.id}/approve`, { version: part.version }));
    assert.equal(ok(await as(fin).get('/invoices/unbilled-trips')).data.some((t: any) => t.id === trip.id), false, 'still billed after a part credit');

    const rest = ok(await as(fin).post(`/invoices/${invoice.id}/credit-notes`, { reason: 'Wrong customer', lines: [{ description: 'All of it', qty: 1, unitPriceMinor: 900_00 }] }), 201);
    ok(await as(fin).post(`/invoices/${rest.id}/approve`, { version: rest.version }));
    const now = ok(await as(fin).get(`/invoices/${invoice.id}`));
    assert.equal(now.openMinor, 0);
    assert.equal(now.creditedMinor, 1_000_00);
    assert.ok(ok(await as(fin).get('/invoices/unbilled-trips')).data.some((t: any) => t.id === trip.id), 'unbilled again');
    assert.equal(ok(await as(fin).post('/invoices/draft', { tripIds: [trip.id] })).drafted.length, 1, 'and it can be invoiced afresh');
  });

  test('a closed trip that can\'t be priced is put in front of Finance, and cleared once it is drafted (#350)', async () => {
    await switchBillingOn();
    const trip = await closedTrip();
    const note = await Message.findOne({ thread: 'queue:invoices', refId: `${trip.id}-invoice` }).lean<any>();
    assert.ok(note, 'Finance has it in its work');
    assert.match(note.text, /^No customer rate covers .+ Once that is put right, draft it from Billing\.$/);
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    ok(await as(fin).post('/invoices/draft', { tripIds: [trip.id] }));
    assert.equal((await Message.findById(note._id).lean<any>()).resolved, 'Invoice drafted');
  });

  test('a load carried for another customer is billed to that customer, not to the trip\'s (#266)', async () => {
    await switchBillingOn('on_demand');
    await customerRate({ basis: 'per_tonne', price: { amountMinor: 45_00, currencyId: ids.USD } });
    const other = await Party.findOne({ _id: { $ne: ids.zambezi }, roles: 'customer' }).lean<any>();
    assert.ok(other, 'the sample has a second customer');
    const trip = await closedTrip();
    await Consignment.updateOne({ _id: trip.loadId }, { $set: { customerId: other._id } });
    const rows = ok(await as(fin).get('/invoices/unbilled-trips')).data.filter((t: any) => t.id === trip.id);
    assert.deepEqual(rows.map((r: any) => r.customerId), [String(other._id)], 'only the customer whose load it was');
    assert.match(rows[0].problem, /^No customer rate covers/, 'priced at that customer\'s own rate');
  });

  test('a rate per litre at 20 °C is refused for litres measured without a temperature (#265)', async () => {
    await switchBillingOn('on_demand');
    await customerRate({ basis: 'per_litre_20', price: { amountMinor: 50, currencyId: ids.USD } });
    const trip = await closedTrip();
    // Litres with no figure at 20 °C (an older record, or goods measured only by volume).
    const strip = (v: any): any => (Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' && !(v instanceof Date) && v.constructor?.name === 'Object'
      ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'std20L' && k !== 'certStd20L').map(([k, x]) => [k, strip(x)])) : v);
    const raw = await Consignment.collection.findOne({ _id: new (await import('mongoose')).Types.ObjectId(trip.loadId) });
    await Consignment.collection.replaceOne({ _id: raw!._id }, strip(raw));
    const result = ok(await as(fin).post('/invoices/draft', { tripIds: [trip.id] }));
    assert.equal(result.drafted.length, 0);
    assert.match(result.skipped[0].reason, /needs litres at 20 °C/);
  });

  test('a line priced from an agreed amount keeps that amount exactly (#347)', () => {
    // 12.3456 t at 100.00 a tonne is 1,234.56; rounding the tonnes first would make it 1,234.60.
    const line = totalLine({ kind: 'freight', description: 'x', qty: 12.346, unitPriceMinor: 123_456 / 12.3456, amountMinor: 123_456, taxPercent: 16 }, false);
    assert.equal(line.amountMinor, 123_456);
    assert.equal(line.taxMinor, 19_753);
  });
});

describe('payments received', () => {
  test('the same invoice twice in one payment is refused with a plain message (#264)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const { invoice } = await approvedInvoice();
    const res = await pay({ date: '2026-02-01', amount: { amountMinor: 600_00, currencyId: ids.USD }, allocations: [{ invoiceId: invoice.id, amountMinor: 300_00 }, { invoiceId: invoice.id, amountMinor: 300_00 }] });
    assert.equal(res.status, 422);
    assert.match(JSON.stringify(res.body), /Each invoice once/);
  });

  test('a payment that fails part way leaves the invoice as it was and no receipt (#261)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await rate(21, '2026-02-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const { invoice } = await approvedInvoice();
    const insertMany = ExchangeDifference.insertMany;
    (ExchangeDifference as any).insertMany = async () => { throw new Error('The database went away'); };
    try {
      const res = await pay({ date: '2026-02-01', amount: { amountMinor: 600_00, currencyId: ids.USD }, allocations: [{ invoiceId: invoice.id, amountMinor: 600_00 }] });
      assert.equal(res.status, 500);
    } finally {
      (ExchangeDifference as any).insertMany = insertMany;
    }
    const now = ok(await as(fin).get(`/invoices/${invoice.id}`));
    assert.deepEqual([now.openMinor, now.baseOpenMinor, now.paidMinor, now.paymentState], [1_000_00, 20_000_00, 0, 'unpaid']);
    assert.equal(await CustomerPayment.countDocuments(), 0);
    // And the same payment goes through once the database is back.
    ok(await pay({ date: '2026-02-01', amount: { amountMinor: 600_00, currencyId: ids.USD }, allocations: [{ invoiceId: invoice.id, amountMinor: 600_00 }] }), 201);
  });

  test('a wrong payment is reversed: the invoice is owed again, its gain undone, and the statement shows both (#342, #268)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await rate(21, '2026-02-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const { invoice } = await approvedInvoice();
    // USD 1,200.00: 1,000.00 settles the invoice at a gain of ZMW 1,000.00, and 200.00 is held on account.
    const payment = ok(await pay({ date: '2026-02-01', amount: { amountMinor: 1_200_00, currencyId: ids.USD } }), 201);
    assert.equal(payment.unallocatedMinor, 200_00);
    let statement = ok(await as(fin).get(`/billing/statements/${ids.zambezi}?from=2026-01-01&to=2026-12-31&currencyId=${ids.USD}`));
    assert.equal(statement.closingMinor, -200_00, 'the 200.00 on account is the customer\'s, not lost');
    assert.equal(statement.onAccountMinor, 200_00);
    assert.match(statement.entries.at(-1).description, /^Payment against INV\/\d\d\/\d{4}, .*200.* on account$/);

    const refused = await as(fin).post(`/payments-received/${payment.id}/reverse`, { reason: ' ' });
    assert.equal(refused.status, 422, 'a reason is needed');
    const [first, second] = await Promise.all([
      as(fin).post(`/payments-received/${payment.id}/reverse`, { reason: 'Keyed to the wrong customer' }),
      as(fin).post(`/payments-received/${payment.id}/reverse`, { reason: 'Keyed to the wrong customer' }),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409], 'pressed twice, reversed once');
    const now = ok(await as(fin).get(`/invoices/${invoice.id}`));
    assert.deepEqual([now.openMinor, now.baseOpenMinor, now.paidMinor, now.paymentState], [1_000_00, 20_000_00, 0, 'unpaid']);
    assert.equal(now.payments[0].reverseReason, 'Keyed to the wrong customer');
    const differences = await ExchangeDifference.find({ invoiceId: invoice.id }).lean<any[]>();
    assert.equal(differences.reduce((s, d) => s + d.amountMinor, 0), 0, 'the realised gain is undone');

    // The reversal is dated the day it is made, so the statement runs to today, whatever year the tests run in.
    statement = ok(await as(fin).get(`/billing/statements/${ids.zambezi}?from=2026-01-01&to=${new Date().toISOString().slice(0, 10)}&currencyId=${ids.USD}`));
    assert.equal(statement.closingMinor, 1_000_00);
    assert.equal(statement.onAccountMinor, 0);
    assert.match(statement.entries.at(-1).description, /^Payment reversed: Keyed to the wrong customer$/);
  });

  test('ageing for a past day counts what was owed that day, not today (#267)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    const { invoice } = await approvedInvoice('2026-01-10');
    ok(await pay({ date: '2026-03-01', amount: { amountMinor: 1_000_00, currencyId: ids.USD }, allocations: [{ invoiceId: invoice.id, amountMinor: 1_000_00 }] }), 201);
    await approvedInvoice('2026-04-10');
    const owedOn = async (asOf: string) => ok(await as(fin).get(`/billing/ageing?asOf=${asOf}`)).totals.find((t: any) => t.currency === 'USD')?.totalMinor ?? 0;
    assert.equal(await owedOn('2026-02-28'), 1_000_00, 'the January invoice, unpaid at the end of February; the April one not yet raised');
    assert.equal(await owedOn('2026-03-31'), 0, 'paid in March');
    const statement = ok(await as(fin).get(`/billing/statements/${ids.zambezi}?from=2026-02-01&to=2026-02-28&currencyId=${ids.USD}`));
    const aged = Object.values(statement.ageing.amounts).reduce((s: number, v) => s + Number(v), 0);
    assert.equal(aged, statement.closingMinor, 'the ageing row agrees with the balance on the same statement');
  });
});

describe('period ends and the export', () => {
  test('a revaluation with a currency missing its rate books nothing and reverses nothing, and Finance is told (#343)', async () => {
    await switchBillingOn('on_demand');
    await rate(20, '2026-01-01');
    await customerRate({ basis: 'per_trip', price: { amountMinor: 1_000_00, currencyId: ids.USD } });
    await approvedInvoice('2026-01-10');
    ok(await as(fin).post('/billing/revaluations', { periodEnd: '2026-01-31' }), 201);
    const before = await ExchangeDifference.countDocuments();
    // Rates are looked up "on or before" the day, so take January's away to leave February's end without one.
    const { ExchangeRate } = await import('../src/modules/finance/models/exchangeRate.model.js');
    await ExchangeRate.deleteMany({});
    const res = await as(fin).post('/billing/revaluations', { periodEnd: '2026-02-28' });
    assert.equal(res.status, 422);
    assert.match(res.body.error.message, /^Open invoices were not revalued at .+: there is no USD rate for that day\. Add it under Exchange rates, then revalue again\.$/);
    assert.equal(await ExchangeDifference.countDocuments(), before, 'January\'s valuation is not reversed');
    assert.equal(ok(await as(fin).get('/billing/revaluations')).runs.length, 1, 'no run is recorded for February');
    assert.ok(await Message.exists({ thread: 'queue:invoices', refId: 'revalue-2026-02-28' }));
  });

  test('a cell that starts with a minus and a digit but is not a number is kept as text (#344)', () => {
    assert.equal(csvCell('-2+3+cmd|\' /C calc\'!A0'), '\'-2+3+cmd|\' /C calc\'!A0');
    assert.equal(csvCell('-1.50'), '-1.50');
    assert.equal(csvCell('12'), '12');
    assert.equal(csvCell('=SUM(A1)'), '\'=SUM(A1)');
    assert.equal(csvCell('Acme, Ltd'), '"Acme, Ltd"');
  });
});
