import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { issueButtons } from '../src/modules/operations/funding.service.js';
import { api, bearer, find, loadSample, resetDatabase, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

/**
 * Settlements, advances and approvals from the sweep of money issues: one post per driver at a time (#231), approval
 * on all the money a settlement settles (#230), the company's recovery rules (#258), its settlement period (#297), its
 * advance policy (#257), the administrator approving (#197), policies that do nothing refused (#255), and payment
 * buttons beyond three (#229). Each test is a transporter's day, on the sample company.
 */
let owner: Session, ops: Session, fin: Session, admin: Session;
const ids: Record<string, string> = {};

const as = (s: Session) => ({
  get: (path: string, query: Record<string, unknown> = {}) => api().get(`/api/v1${path}`).query(query).set(bearer(s)),
  post: (path: string, body: unknown = {}) => api().post(`/api/v1${path}`).set(bearer(s)).send(body as object),
  put: (path: string, body: unknown) => api().put(`/api/v1${path}`).set(bearer(s)).send(body as object),
});
const ok = <T = any>(res: { status: number; body: any }, status = 200): T => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data as T;
};
const message = (res: { body: any }) => String(res.body.error?.message ?? '');

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  owner = await signUp('Owner');
  await loadSample(owner);
  ops = await userWithRole(owner, 'operations', 'Olivia Ops');
  fin = await userWithRole(owner, 'finance', 'Felix Finance');
  admin = await userWithRole(owner, 'admin', 'Ada Admin');
  const lookups: Array<[string, string, string]> = [
    ['zambezi', 'parties', 'Zambezi'], ['v1', 'vehicles', 'ALC 4821'], ['t1', 'trailers', 'TAC 7821'], ['d1', 'drivers', 'Joseph'],
    ['routeDar', 'routes', 'DAR-LSK'], ['depot', 'places', 'LSK-DEPOT'], ['diesel', 'products', 'DIESEL-50'], ['ZMW', 'currencies', 'ZMW'],
    ['pmCash', 'payment-methods', 'CASH'], ['pmDepot', 'payment-methods', 'DEPOT'], ['finance', 'roles', 'finance'], ['owner', 'roles', 'owner'],
  ];
  for (const [key, master, search] of lookups) ids[key] = (await find(owner, master, search)).id;
});

const settle = (s: Session, body: Record<string, unknown>) => as(s).post('/settlements', { driverId: ids.d1, tripIds: [], cashMinor: 0, ...body });
const against = (amountMinor: number, kind = 'fine', label = 'Speeding fine') => ({ kind, label, amountMinor, toDriver: false });
const toDriver = (amountMinor: number, label = 'Long-haul bonus') => ({ kind: 'bonus', label, amountMinor, toDriver: true });

async function policy(subject: string, ownerFromMinor: number, code = `P-${subject}`.toUpperCase().slice(0, 20)) {
  return ok(await as(owner).post('/approval-policies', {
    code, name: `${subject} approvals`, subject, currencyId: ids.ZMW,
    levels: [
      { level: 1, minAmountMinor: 0, approverRoleId: ids.finance, channels: ['app'] },
      { level: 2, minAmountMinor: ownerFromMinor, approverRoleId: ids.owner, channels: ['app'] },
    ],
  }), 201);
}

async function newTrip() {
  ok(await as(ops).put(`/vehicle-states/${ids.v1}`, { placeId: ids.depot, fuelL: 200 }));
  return ok(await as(ops).post('/trips', {
    customerId: ids.zambezi, vehicleId: ids.v1, driverId: ids.d1, trailerId: ids.t1, routeId: ids.routeDar,
    plannedStart: '2026-11-03T06:00:00.000Z', productId: ids.diesel,
  }), 201);
}

describe('settlements', () => {
  test('#231: two people posting the same driver\'s settlement at once: one posts, the driver is not credited twice', async () => {
    // Joseph carries 3,000 from a fine; two Finance desks each take the 3,000 back at the same moment.
    ok(await settle(fin, { lines: [against(3_000_00)] }), 201);
    const results = await Promise.all([settle(fin, { cashMinor: 3_000_00 }), settle(fin, { cashMinor: 3_000_00 })]);
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.body)));
    const refused = results.find((r) => r.status !== 201)!;
    assert.ok([409, 422].includes(refused.status));
    assert.match(message(refused), /being posted by someone else|No more can be returned/);
    assert.equal(ok(await as(fin).get(`/driver-accounts/${ids.d1}`)).balanceMinor, 0, 'the account is clear, not 3,000 in the driver\'s favour');
  });

  test('#230: the approval follows all the money settled, not only the cash handed over', async () => {
    await policy('settlement', 5_000_00);
    // Small ones stay with Finance.
    ok(await settle(fin, { lines: [toDriver(500_00)] }), 201);
    // A 6,000 charge with no cash changing hands is not a small settlement: Finance may not post it alone.
    const refused = await settle(fin, { lines: [against(6_000_00, 'correction', 'Missing tarpaulin')] });
    assert.equal(refused.status, 403);
    assert.match(message(refused), /needs/);
    ok(await settle(owner, { lines: [against(6_000_00, 'correction', 'Missing tarpaulin')] }), 201);
    // Joseph now owes 5,500: a small line on top is still a settlement of 5,500.
    assert.equal((await settle(fin, { lines: [toDriver(100_00)] })).status, 403);
  });

  test('#258: recovery rules cap what one settlement recovers, and their approval is needed', async () => {
    // Without a rule for fines, any fine is recovered, as before.
    ok(await settle(fin, { lines: [against(900_00)] }), 201);
    ok(await settle(fin, { cashMinor: 900_00 }), 201);
    ok(await as(owner).post('/recovery-rules', { code: 'FINES', name: 'Traffic fines', kind: 'fine', maxAmountPerSettlement: { amountMinor: 500_00, currencyId: ids.ZMW }, requiresApproval: false }), 201);
    const capped = await settle(fin, { lines: [against(600_00)] });
    assert.equal(capped.status, 422);
    assert.match(message(capped), /Fines are limited to .*500.* a settlement \(Traffic fines\)\. This one recovers .*600/);
    const line = ok(await settle(fin, { lines: [against(400_00)] }), 201).lines[0];
    assert.equal(line.recoveryKind, 'fine');

    // A loan repayment is limited to a share of what the settlement pays the driver, and needs the owner above 1,000.
    const approval = await policy('driver_recovery', 1_000_00);
    ok(await as(owner).post('/recovery-rules', { code: 'LOANS', name: 'Staff loans', kind: 'loan', maxPercentPerSettlement: 30, requiresApproval: true, approvalPolicyId: approval.id }), 201);
    const share = await settle(fin, { lines: [toDriver(2_000_00), against(700_00, 'repayment', 'Loan repayment')] });
    assert.equal(share.status, 422);
    assert.match(message(share), /Loan repayments are limited to 30% of what a settlement pays the driver/);
    ok(await settle(fin, { lines: [toDriver(5_000_00), against(900_00, 'repayment', 'Loan repayment')] }), 201);
    const big = await settle(fin, { lines: [toDriver(5_000_00), against(1_200_00, 'repayment', 'Loan repayment')] });
    assert.equal(big.status, 403);
    assert.match(message(big), /Recovering .*1,200.* as staff loans needs/);
    ok(await settle(owner, { lines: [toDriver(5_000_00), against(1_200_00, 'repayment', 'Loan repayment')] }), 201);
  });

  test('#297: with a weekly settlement period, settling again within the week is only on purpose', async () => {
    ok(await settle(fin, { lines: [toDriver(100_00)] }), 201);
    // Any time (the default): a second settlement the same day posts.
    ok(await settle(fin, { lines: [toDriver(100_00)] }), 201);
    const company = ok(await as(owner).get('/company'));
    ok(await as(owner).put('/company', { version: company.version, operations: { settlementPeriod: 'weekly' } }));
    const account = ok(await as(fin).get(`/driver-accounts/${ids.d1}`));
    assert.equal(account.settlementPeriod, 'weekly');
    assert.ok(account.nextDueAt, 'the next settlement date is shown');
    const early = await settle(fin, { lines: [toDriver(100_00)] });
    assert.equal(early.status, 422);
    assert.match(message(early), /is settled each week; the next settlement is due on .*To settle now, choose Settle early\./);
    const posted = ok(await settle(fin, { lines: [toDriver(100_00)], early: true }), 201);
    assert.equal(posted.early, true);
  });
});

describe('advances and approvals', () => {
  test('#257: the advance policy sets the most per advance, the cash a driver may already hold, and how it is paid', async () => {
    // The sample's policy: at most 20,000 an advance, 2,000 held from earlier trips, paid in cash or Airtel Money.
    const trip = await newTrip();
    const tooMuch = await as(ops).post('/fund-requests', { tripId: trip.id, kind: 'cash', amount: { amountMinor: 20_001_00, currencyId: ids.ZMW } });
    assert.equal(tooMuch.status, 422);
    assert.match(message(tooMuch), /An advance is at most .*20,000.* \(Advance from route budget\)/);
    const cash = ok(await as(ops).post('/fund-requests', { tripId: trip.id, kind: 'cash', amount: { amountMinor: 1_000_00, currencyId: ids.ZMW } }), 201);
    ok(await as(fin).post(`/fund-requests/${cash.id}/decide`, { approve: true }));
    const byDepot = await as(fin).post(`/fund-requests/${cash.id}/issue`, { paymentMethodId: ids.pmDepot, reference: 'DP-9' });
    assert.ok(byDepot.status >= 400, 'own depot fuel is not a way to pay an advance');
    ok(await as(fin).post(`/fund-requests/${cash.id}/issue`, { paymentMethodId: ids.pmCash }));

    // Joseph still carries 3,000 from before: no more advances on another trip until he is settled.
    ok(await settle(fin, { lines: [against(3_000_00)] }), 201);
    await as(ops).post(`/trips/${trip.id}/cancel`, { reason: 'Customer called it off' });
    const next = ok(await as(ops).post('/trips', {
      customerId: ids.zambezi, vehicleId: ids.v1, driverId: ids.d1, trailerId: ids.t1, routeId: ids.routeDar,
      plannedStart: '2026-11-10T06:00:00.000Z', productId: ids.diesel,
    }), 201);
    const held = await as(ops).post('/fund-requests', { tripId: next.id, kind: 'cash', amount: { amountMinor: 500_00, currencyId: ids.ZMW } });
    assert.equal(held.status, 422, JSON.stringify(held.body));
    assert.match(message(held), /still holds .* from earlier trips, more than the .*2,000.* Settle .* first\./);
  });

  test('#197: the administrator may approve what waits on Finance', async () => {
    const trip = await newTrip();
    const cash = ok(await as(ops).post('/fund-requests', { tripId: trip.id, kind: 'cash', amount: { amountMinor: 1_000_00, currencyId: ids.ZMW } }), 201);
    const decided = ok(await as(admin).post(`/fund-requests/${cash.id}/decide`, { approve: true }));
    assert.equal(decided.status, 'approved');

    // What the company keeps for the Owner (advances from 10,000 here) stays the Owner's.
    const large = ok(await as(ops).post('/fund-requests', { tripId: trip.id, kind: 'cash', amount: { amountMinor: 12_500_00, currencyId: ids.ZMW }, reason: 'Clearing fees' }), 201);
    const byAdmin = await as(admin).post(`/fund-requests/${large.id}/decide`, { approve: true });
    assert.ok(byAdmin.status >= 400 || byAdmin.body.data.status !== 'approved', 'an administrator does not decide for the Owner');
    assert.equal(ok(await as(owner).post(`/fund-requests/${large.id}/decide`, { approve: true })).status, 'approved');
  });

  test('#255: a trip budget approval policy, which nothing would use, is refused with the reason', async () => {
    const res = await as(owner).post('/approval-policies', {
      code: 'TRIP-BUDGET', name: 'Trip budgets', subject: 'trip_budget', currencyId: ids.ZMW,
      levels: [{ level: 1, minAmountMinor: 0, approverRoleId: ids.finance, channels: ['app'] }],
    });
    assert.equal(res.status, 422);
    assert.match(message(res), /trip budget/i);
    // Driver recovery policies do take effect (see #258 above), so they are accepted.
    await policy('driver_recovery', 1_000_00);
  });

  test('#229: with more than three ways to pay, the buttons offer two and open the request for the rest', async () => {
    for (const code of ['CARD-A', 'CARD-B', 'VOUCHER']) {
      ok(await as(owner).post('/payment-methods', { code, name: `Fuel ${code.toLowerCase()}`, kind: code === 'VOUCHER' ? 'fuel_voucher' : 'fuel_card', forFuel: true, forCash: false, referenceRequired: false }), 201);
    }
    const buttons = await issueButtons({ _id: '0123456789abcdef01234567', kind: 'fuel', number: 'FR/26/0007', tripId: '0123456789abcdef01234568' });
    assert.equal(buttons.length, 3);
    assert.equal(buttons.filter((b) => b.action).length, 2);
    assert.equal(buttons[2]!.label, 'Another way');
    // Up to three, each gets its own button, as before.
    const cash = await issueButtons({ _id: '0123456789abcdef01234567', kind: 'cash', number: 'FR/26/0008', tripId: '0123456789abcdef01234568', amount: { amountMinor: 100, currencyId: ids.ZMW } });
    assert.deepEqual(cash.map((b) => b.label), ['Airtel Money', 'Cash']);
  });
});
