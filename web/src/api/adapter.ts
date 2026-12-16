import type {
  FreightRules,
  ActivityEvent, AppData, Consignment, Customer, Decision, Driver, DriverDoc, Expense, ExpenseCategory, FundRequest, Message, MsgButton,
  Nomination, Pairing, Place, Product, RouteTemplate, Settings, Settlement, Trailer, Trip, Truck, Unit,
} from "../domain/types";
import { setBaseCurrencyCode, setRegional, type Regional } from "../ui/format";
import { withRetired } from "../domain/calc";
import { DEFAULT_DESKS, DEFAULT_STAGES, DEFAULT_WORDS } from "../domain/words";
import { cnFrom, type Cn } from "../consignments/model";

/**
 * Maps API records onto the shape the desks were built against (`AppData` from the trip-flow mock), so
 * every screen keeps working while the records live in MongoDB. Masters are richer than the mock's:
 * vehicles are trucks, parties with the customer role are customers, money is minor units with a currency.
 */

// API records are plain JSON; the adapter reads the fields it needs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Rec = Record<string, any>;

/** Masters and reference lists, loaded once and refreshed after master edits. */
export interface Reference {
  me: { id: string; name: string; roles: string[]; permissions: { resource: string; actions: string[] }[] };
  company: Rec | null;
  /** The company's words, stages and desks (#73), from /meta/workspace. */
  workspace: Rec | null;
  currencies: Rec[];
  rates: Rec[];
  countries: Rec[];
  cities: Rec[];
  places: Rec[];
  borderPosts: Rec[];
  routes: Rec[];
  tripBudgets: Rec[];
  parties: Rec[];
  orderSources: Rec[];
  vehicles: Rec[];
  vehicleModels: Rec[];
  fuelNorms: Rec[];
  trailers: Rec[];
  trailerTypes: Rec[];
  pairings: Rec[];
  drivers: Rec[];
  branches: Rec[];
  products: Rec[];
  units: Rec[];
  categories: Rec[];
  paymentMethods: Rec[];
}

/** Trip-side records from `/operations/sync`, merged by id. */
export interface Operations {
  trips: Rec[];
  requests: Rec[];
  documents: Rec[];
  consignments: Rec[];
  expenses: Rec[];
  settlements: Rec[];
  nominations: Rec[];
  vehicleStates: Rec[];
  driverAccounts: Rec[];
  messages: Rec[];
  activity: Rec[];
  reads: { thread: string; at: string }[];
  /** What the first load left out: how far back it reaches, and each driver's balance from older records. */
  history?: { from: string; older: boolean; carried: Record<string, number> };
  /** Whether WhatsApp messages really go out, or are only shown on the simulated phone. */
  channels?: { whatsapp: "live" | "simulated" };
}

/** The records in use as the list, the rest kept beside it so old trips and statements still find them (#323). */
const split = <T extends { id: string }>(rows: Rec[], as: (r: Rec) => T) => withRetired(rows.filter((r) => r.status === "active").map(as), rows.filter((r) => r.status !== "active").map(as));
const index = (rows: Rec[]) => new Map(rows.map((r) => [String(r.id), r]));

/** The same rule as the API: the waiting level or any later one in the policy, or the fallback permission without a policy. */
function mayDecide(me: Reference["me"], approval?: Rec) {
  if (!approval?.levels?.length) return undefined;
  // As on the server (approvals.ts): the Owner can always decide.
  if (me.roles.includes("owner")) return true;
  const can = (resource: string) => me.permissions.some((p) => (p.resource === "*" || p.resource === resource) && (p.actions.includes("*") || p.actions.includes("create")));
  return (approval.levels as Rec[]).slice(approval.current ?? 0).some((l) =>
    l.fallbackResource ? can(l.fallbackResource) : l.approverUserId ? l.approverUserId === me.id : me.roles.includes(l.approverRoleKey));
}
/** Taking the final decision at once, as waiving a shortage does: the policy's last level decides. */
function mayDecideFinal(me: Reference["me"], approval?: Rec) {
  const last = (approval?.levels as Rec[] | undefined)?.at(-1);
  if (!last) return undefined;
  return mayDecide(me, { levels: [last], current: 0 });
}
const waitingLabel = (approval?: Rec) => approval?.levels?.[approval.current ?? 0]?.label as string | undefined;
const movedUpFrom = (approval?: Rec) => (approval?.levels as Rec[] | undefined)?.filter((l) => l.escalatedAt).at(-1)?.label as string | undefined;
const positive = (...values: unknown[]) => values.find((v): v is number => typeof v === "number" && v > 0);
const via = (v?: string): Decision["via"] => (v === "whatsapp" ? "WhatsApp" : "app");
const CHANNEL: Record<string, DriverDoc["channel"]> = { whatsapp: "WhatsApp", app: "App", operations: "Operations" };
const DEPOT_TYPES = new Set(["depot", "terminal", "refinery", "port", "fuel_station", "yard", "mine", "quarry", "plant", "factory", "warehouse"]);

export function toAppData(ref: Reference, ops: Operations): AppData {
  const currencies = index(ref.currencies);
  // No base currency yet: amounts say so ("set a base currency") rather than assume one.
  const base = currencies.get(String(ref.company?.baseCurrencyId)) ?? { id: "", code: "", minorUnits: 2 };
  setBaseCurrencyCode(base.code);
  setRegional(ref.company?.effectiveRegional as Partial<Regional> | undefined);
  const baseUnits = 10 ** Number(base.minorUnits ?? 2);
  const toMajor = (minor: number | undefined, currencyId?: string) => (minor ?? 0) / 10 ** Number(currencies.get(String(currencyId ?? base.id))?.minorUnits ?? 2);
  const baseMajor = (minor: number | undefined) => (minor ?? 0) / baseUnits;
  const codeOf = (currencyId?: string) => String(currencies.get(String(currencyId))?.code ?? base.code);
  const latestRate = (from: string, to: string) => ref.rates.filter((r) => r.baseCurrencyId === from && r.quoteCurrencyId === to && r.status === "active").sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)))[0]?.rate as number | undefined;
  /** Base units for one unit of a currency, from the exchange-rates master (either direction); none when no rate exists. */
  const rateToBase = (currencyId: string) => {
    if (currencyId === base.id) return 1;
    const direct = latestRate(currencyId, base.id);
    if (direct) return direct;
    const inverse = latestRate(base.id, currencyId);
    return inverse ? 1 / inverse : undefined;
  };
  const fx: Record<string, number> = Object.fromEntries(ref.currencies.flatMap((c) => { const rate = rateToBase(String(c.id)); return rate ? [[String(c.code), rate]] : []; }));
  /** Base-currency amount of a money value; NaN (shown as "—") when there is no rate, rather than a guess. */
  const inBase = (money?: Rec) => {
    if (!money) return 0;
    const major = toMajor(money.amountMinor, money.currencyId);
    const rate = rateToBase(String(money.currencyId ?? base.id));
    return rate ? major * rate : Number.NaN;
  };

  const cities = index(ref.cities);
  const countries = index(ref.countries);
  const waits = new Map(ref.borderPosts.map((b) => [String(b.placeId), Number(b.typicalWaitHours ?? 0)]));
  const places: Place[] = ref.places.map((p) => {
    const city = cities.get(String(p.cityId ?? p.address?.cityId));
    return {
      id: p.id, name: p.name, country: String(countries.get(String(city?.countryId))?.name ?? ""),
      lat: p.location?.lat ?? 0, lng: p.location?.lng ?? 0,
      kind: p.type === "border" ? "border" : DEPOT_TYPES.has(p.type) ? "depot" : "city",
      haltHours: p.type === "border" ? waits.get(p.id) ?? 0 : 0,
    };
  });

  const asCustomer = (p: Rec): Customer => {
    const contact = (p.contacts ?? []).find((c: Rec) => c.isPrimary) ?? p.contacts?.[0];
    return { id: p.id, name: p.name, contact: contact?.name ?? "", phone: contact?.whatsapp ?? contact?.phone ?? "" };
  };
  const customers: Customer[] = ref.parties.filter((p) => (p.roles ?? []).includes("customer")).map(asCustomer);
  const parties: Customer[] = ref.parties.filter((p) => p.status !== "inactive" && p.status !== "archived").map(asCustomer);

  const accounts = new Map(ops.driverAccounts.map((a) => [String(a.driverId), a]));
  const asDriver = (d: Rec): Driver => {
    const account = accounts.get(d.id);
    return {
      id: d.id, name: d.name, phone: d.whatsapp ?? d.phone ?? "", licence: d.licence?.number ?? "",
      openingBalanceBase: inBase(d.openingBalance),
      carriedBase: baseMajor(ops.history?.carried?.[d.id]),
      settleRequestedAt: account?.settleRequestedAt, settleRequestedBy: account?.settleRequestedByDesk,
    };
  };
  const drivers = split(ref.drivers, asDriver);

  const models = index(ref.vehicleModels);
  const states = new Map(ops.vehicleStates.map((s) => [String(s.vehicleId), s]));
  const branches = index(ref.branches);
  const asTruck = (v: Rec): Truck => {
    const model = models.get(String(v.modelId));
    const norm = ref.fuelNorms.find((n) => n.status === "active" && v.modelId && n.vehicleModelId === v.modelId) ?? ref.fuelNorms.find((n) => n.status === "active" && n.vehicleTypeId === v.vehicleTypeId);
    const state = states.get(v.id);
    return {
      id: v.id, plate: v.registrationNumber, model: model?.name ?? "",
      placeId: state?.placeId ?? branches.get(String(v.homeBranchId))?.placeId ?? "",
      fuelL: Number(state?.fuelL ?? 0),
      tankL: positive(v.tankCapacityL, model?.tankCapacityL) ?? 0,
      emptyKmpl: positive(v.kmPerLEmpty, model?.kmPerLEmpty, norm?.kmPerLEmpty) ?? 0,
      loadedKmpl: positive(v.kmPerLLoaded, model?.kmPerLLoaded, norm?.kmPerLLoaded) ?? 0,
      reservePct: Number(norm?.reservePercent ?? ref.company?.operations?.defaultFuelReservePercent ?? 6),
      capacityT: positive(v.payloadKg) ? v.payloadKg / 1000 : undefined,
      driverId: ref.drivers.find((d) => d.status === "active" && d.assignedVehicleId === v.id)?.id,
      trailerId: v.currentTrailerId,
    };
  };
  const trucks = split(ref.vehicles, asTruck);

  const trailerTypes = index(ref.trailerTypes);
  const asTrailer = (t: Rec): Trailer => ({
    id: t.id, plate: t.registrationNumber, type: trailerTypes.get(String(t.trailerTypeId))?.name ?? "Trailer",
    capacity: positive(t.capacityL) ?? (positive(t.capacityKg) ?? 0) / 1000, unit: positive(t.capacityL) ? "L" : "t",
    capacityKg: positive(t.capacityKg), capacityL: positive(t.capacityL),
  });
  const trailers = split(ref.trailers, asTrailer);
  const pairings: Pairing[] = ref.pairings.map((p) => ({ id: p.id, truckId: p.vehicleId, trailerId: p.trailerId, from: p.from, to: p.to }));

  const asRouteTemplate = (r: Rec): RouteTemplate => {
    const budget = ref.tripBudgets.find((b) => b.routeId === r.id && b.status === "active");
    return {
      id: r.id, name: r.name,
      stops: (r.stops ?? []).map((s: Rec) => ({ placeId: s.placeId, kind: s.kind })),
      legKm: (r.stops ?? []).map((s: Rec) => Number(s.legKm ?? 0)),
      cashBudgetBase: r.cashBudget ? inBase(r.cashBudget) : budget?.totalCashMinor ? inBase({ amountMinor: budget.totalCashMinor, currencyId: budget.currencyId }) : 0,
      fuelBudgetL: r.fuelBudgetL ?? budget?.fuelL,
    };
  };
  const routes = split(ref.routes, asRouteTemplate);

  const units = index(ref.units);
  const asProduct = (p: Rec): Product => {
    const symbol = String(units.get(String(p.unitId))?.symbol ?? units.get(String(p.unitId))?.code ?? "t");
    const price = p.shortagePricePerUnit as Rec | undefined;
    return {
      id: p.id, name: p.name, groupId: p.groupId, kind: p.volumeCorrected ? "fuel" : "general",
      measure: p.volumeCorrected ? "volume" : units.get(String(p.unitId))?.dimension === "mass" ? "weighed" : "counted",
      unit: p.volumeCorrected ? "L" : symbol,
      decimals: Number(units.get(String(p.unitId))?.decimals ?? 2),
      shortagePct: p.shortageAllowancePercent,
      shortagePricePerL: price ? inBase(price) : undefined,
    };
  };
  const products = split(ref.products, asProduct);
  const asExpenseCategory = (c: Rec): ExpenseCategory => ({ id: c.id, name: c.name });
  const categories = split(ref.categories, asExpenseCategory);

  /* ---------- Trip-side records ---------- */

  const trips: Trip[] = ops.trips.map((t) => ({
    id: t.id, version: t.version, no: t.number, nominationId: t.nominationId, customerId: t.customerId, truckId: t.vehicleId,
    driverId: t.driverId, trailerId: t.trailerId, routeId: t.routeId,
    stops: (t.stops ?? []).map((s: Rec) => ({ id: String(s.id ?? s._id), placeId: s.placeId, kind: s.kind, legKm: s.legKm, legHours: s.legHours, arrivedAt: s.arrivedAt, arrivedVia: s.arrivedVia, leftAt: s.leftAt })),
    productId: t.productId, plannedQty: t.plannedQty, plannedStart: t.plannedStart,
    fuelBudgetL: t.fuelBudgetL ?? 0, cashBudgetBase: baseMajor(t.cashBudget?.amountMinor), openingFuelL: t.openingFuelL ?? 0,
    createdAt: t.createdAt, dispatchedAt: t.dispatchedAt, endedAt: t.endedAt, closingFuelL: t.closingFuelL, stopReason: t.stopReason, custom: t.custom, undelivered: t.undelivered, transferredToTripId: t.transferredToTripId, transferredFromTripId: t.transferredFromTripId, cancelledAt: t.cancelledAt, settleAfterCancel: t.settleAfterCancel,
    startsAfterTripId: t.startsAfterTripId ?? undefined, waiting: Boolean(t.startsAfterTripId) && t.active === false && !t.cancelledAt && !t.endedAt,
    tracking: t.tracking ? { km: t.tracking.km ?? 0, speed: t.tracking.speed ?? 0, heading: t.tracking.heading ?? 0, at: t.tracking.at, source: t.tracking.source } : undefined,
    settlementId: t.settlementId,
    stages: (t.stages ?? []).map((s: Rec) => ({ code: s.code, name: s.name, completesOn: s.completesOn, completedAt: s.completedAt })),
    stage: t.stage ?? null,
    profit: t.profit ? { status: t.profit.status, revenueBase: baseMajor(t.profit.revenueMinor), profitBase: baseMajor(t.profit.profitMinor) } : undefined,
  })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const requests: FundRequest[] = ops.requests.map((r) => ({
    id: r.id, no: r.number, tripId: r.tripId, kind: r.kind,
    amount: r.kind === "fuel" ? r.litres : toMajor(r.amount?.amountMinor, r.amount?.currencyId),
    currency: r.kind === "fuel" ? base.code : codeOf(r.amount?.currencyId),
    suggested: r.kind === "fuel" ? r.suggested : baseMajor(r.suggested),
    reason: r.reason,
    // A request past its first approval level shows as the mock's second ("owner") step.
    custom: r.custom,
    status: r.status === "pending" && (r.approval?.current ?? 0) > 0 ? "owner" : r.status,
    waitingOn: r.status === "pending" ? waitingLabel(r.approval) : undefined,
    mayDecide: r.status === "pending" ? mayDecide(ref.me, r.approval) : undefined,
    movedUpFrom: r.status === "pending" ? movedUpFrom(r.approval) : undefined,
    level: r.approval?.levels?.length > 1 ? { current: (r.approval.current ?? 0) + 1, of: r.approval.levels.length } : undefined,
    trail: (r.trail ?? []).map((d: Rec) => ({ role: d.desk === "viewer" ? "operations" : d.desk, what: d.what, at: d.at, note: d.note, via: via(d.via) })),
    medium: r.medium, reference: r.reference, station: r.station, issuedAt: r.issuedAt,
    fxAtIssue: r.kind === "cash" && r.rate && r.rate !== 1 ? r.rate : undefined, createdAt: r.createdAt,
  })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const docs: DriverDoc[] = ops.documents.map((d) => ({
    id: d.id, tripId: d.tripId, driverId: d.driverId, kind: d.kind, channel: CHANNEL[d.channel] ?? "Operations", note: d.note,
    file: d.file ? { name: d.file.name, mime: d.file.mime, fileId: d.file.fileId, sampleId: d.file.sampleId, dataUrl: d.file.dataUrl } : undefined,
    read: d.reading ? { ...d.reading, currency: d.reading.currencyCode } : undefined,
    simulated: Boolean(d.simulated),
    status: d.status, recordRef: d.recordRef, returnReason: d.returnReason, at: d.at,
    consignmentId: d.consignmentId ?? undefined, legId: d.legId ?? undefined, documentTypeId: d.documentTypeId ?? undefined,
  })).sort((a, b) => a.at.localeCompare(b.at));

  // Consignments come in the shape of #135 (lines, legs, papers, revenue). `cns` is that shape for the consignment
  // screens; `consignments` keeps the one-load shape the stage panels read, for the ones loaded so far.
  const partyById = new Map(ref.parties.map((p) => [String(p.id), p] as const));
  const partyName = (id: unknown) => (id ? (partyById.get(String(id))?.name as string | undefined) : undefined);
  const partyPhone = (id: unknown) => (id ? ((partyById.get(String(id))?.phone ?? partyById.get(String(id))?.contacts?.[0]?.phone) as string | undefined) : undefined);
  const cns: Cn[] = ops.consignments.map((c) => cnFrom(c, partyName, partyPhone));
  const contactName = (v: unknown, partyId: unknown) => (typeof v === "string" ? v : (v as Rec | null)?.name ?? partyName(partyId));
  const asLoad = (c: Rec): Consignment => ({
    id: c.id, no: c.number, tripId: c.tripId, productId: c.productId, invoiceNo: c.invoiceNo ?? "",
    consignor: contactName(c.consignor, c.consignorPartyId ?? c.customerId) ?? "—", consignee: contactName(c.consignee, c.consigneePartyId) ?? "",
    custom: c.custom,
    loadedAt: c.loadedAt, loadDocId: c.loadDocId, load: c.load,
    delivered: c.delivered ? { ...c.delivered, at: c.delivered.at, podNo: c.delivered.podNo, docId: c.delivered.docId } : undefined,
    shortage: c.shortage ? {
      unit: c.shortage.unit ?? "L",
      loaded20L: c.shortage.loaded20L, delivered20L: c.shortage.delivered20L, lossL: c.shortage.lossL, allowancePct: c.shortage.allowancePercent,
      allowanceL: c.shortage.allowanceL, netShortL: c.shortage.netShortL,
      pricePerL: c.shortage.pricePerL ? Math.round(inBase(c.shortage.pricePerL) * 100) / 100 : 0,
      amountBase: baseMajor(c.shortage.baseAmountMinor), status: c.shortage.status, decidedAt: c.shortage.decidedAt, note: c.shortage.note,
      mayWaive: c.shortage.status === "pending" ? mayDecideFinal(ref.me, c.shortage.approval) : undefined,
    } : undefined,
    writeOff: c.writeOff ? {
      status: c.writeOff.status, carrier: c.writeOff.carrier, amountBase: baseMajor(c.writeOff.baseAmountMinor), reason: c.writeOff.reason,
      requestedByName: c.writeOff.requestedByName, decidedAt: c.writeOff.decidedAt, note: c.writeOff.note,
    } : undefined,
  });
  const byLoading = (a: Consignment, b: Consignment) => String(a.loadedAt ?? "").localeCompare(String(b.loadedAt ?? ""));
  const consignments: Consignment[] = ops.consignments.filter((c) => c.load).map(asLoad).sort(byLoading);
  // Every consignment with a shortage, one-load or with lines and legs (#283, #285): what Finance decides and the driver is charged.
  const shortages: Consignment[] = ops.consignments.filter((c) => c.shortage).map((c) => asLoad({ ...c, load: c.load ?? { qty: c.shortage.loaded20L ?? 0, unit: c.shortage.unit ?? "L" } })).sort(byLoading);

  const expenses: Expense[] = ops.expenses.map((e) => ({
    custom: e.custom,
    id: e.id, no: e.number, tripId: e.tripId, driverId: e.driverId, categoryId: e.categoryId,
    amount: toMajor(e.amount?.amountMinor, e.amount?.currencyId), currency: codeOf(e.amount?.currencyId), amountBase: baseMajor(e.baseAmountMinor),
    receiptNo: e.receiptNo, docId: e.docId, note: e.note, status: e.status,
    waitingOn: e.status === "pending" ? waitingLabel(e.approval) : undefined, mayDecide: e.status === "pending" ? mayDecide(ref.me, e.approval) : undefined,
    movedUpFrom: e.status === "pending" ? movedUpFrom(e.approval) : undefined,
    recordedBy: e.recordedByDesk === "viewer" ? "operations" : e.recordedByDesk,
    decidedAt: e.decidedAt, reason: e.reason, at: e.at,
  })).sort((a, b) => a.at.localeCompare(b.at));

  const settlements: Settlement[] = ops.settlements.map((s) => ({
    id: s.id, no: s.number, driverId: s.driverId, tripIds: s.tripIds, from: s.from, to: s.to,
    openingBase: baseMajor(s.openingMinor), advancesBase: baseMajor(s.advancesMinor), expensesBase: baseMajor(s.expensesMinor),
    custom: s.custom, shortagesBase: baseMajor(s.shortagesMinor), writeOffsBase: baseMajor(s.writeOffsMinor ?? 0), cashBase: baseMajor(s.cashMinor), closingBase: baseMajor(s.closingMinor), note: s.note, postedAt: s.postedAt,
    lines: (s.lines ?? []).map((l: Rec) => ({ id: l.id ?? l._id, kind: l.kind, label: l.label, amountBase: baseMajor(l.amountMinor), toDriver: Boolean(l.toDriver), reason: l.reason, recoveryKind: l.recoveryKind })),
    early: Boolean(s.early),
    paidVia: s.paidVia ?? undefined, reversedAt: s.reversedAt ?? undefined, reverseReason: s.reverseReason ?? undefined,
  })).sort((a, b) => a.postedAt.localeCompare(b.postedAt));

  const sources = index(ref.orderSources);
  const nominations: Nomination[] = ops.nominations.map((n) => ({
    custom: n.custom,
    id: n.id, version: n.version, no: n.number, customerId: n.customerId, source: sources.get(String(n.orderSourceId))?.name ?? "Direct", orderSourceId: n.orderSourceId,
    reference: n.reference, loadingPlaceId: n.loadingPlaceId, productId: n.productId, qtyPerTruck: n.qtyPerTruck,
    requiredDate: String(n.requiredDate).slice(0, 10), trucks: (n.trucks ?? []).map((t: Rec) => ({ truckId: t.vehicleId, driverId: t.driverId })),
    status: n.status, note: n.note, createdAt: n.createdAt, sentAt: n.sentAt, acceptedAt: n.acceptedAt, tripIds: n.tripIds ?? [],
  })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const button = (b: Rec): MsgButton => ({ ...b, action: b.action ? { ...b.action, ...(b.action.via ? { via: via(b.action.via) } : {}) } : undefined }) as MsgButton;
  const messages: Message[] = ops.messages.map((m) => ({
    id: m.id, thread: m.thread, from: m.from, text: m.text ?? "", title: m.title, rows: m.rows, attachment: m.attachment,
    buttons: m.buttons?.map(button), resolved: m.resolved, refId: m.refId, at: m.at,
  })).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const events: ActivityEvent[] = ops.activity.map((e) => ({ id: e.id, at: e.at, tripId: e.tripId, role: e.desk === "viewer" ? "operations" : e.desk, text: e.text }))
    .sort((a, b) => a.at.localeCompare(b.at));

  const hq = ref.branches.find((b) => b.type === "head_office");
  const desks = ref.me.roles;
  const named = (desk: string, fallback: string) => (desks.includes(desk) || (desk === "owner" && desks.includes("admin")) ? ref.me.name : fallback);
  return {
    version: 4,
    history: ops.history ? { from: ops.history.from, older: ops.history.older } : undefined,
    settings: {
      company: ref.company?.brand?.productName ?? ref.company?.tradingName ?? ref.company?.legalName ?? "",
      office: hq?.name ?? "",
      officeAddress: hq?.address
        ? [hq.address.line1, hq.address.line2, cities.get(String(hq.address.cityId))?.name].filter(Boolean).join(", ")
        : undefined,
      fx,
      roadDistanceFactor: Number(ref.company?.operations?.roadDistanceFactor ?? 1.28),
      averageSpeedKmh: Number(ref.company?.operations?.averageSpeedKmh ?? 62),
      shortageAllowancePct: Number(ref.company?.operations?.defaultShortageAllowancePercent ?? 0.3),
      whatsappLive: ops.channels?.whatsapp === "live",
      stopBeforeLoading: ref.company?.operations?.stopBeforeLoading !== false,
      settlementPeriod: ref.company?.operations?.settlementPeriod ?? "any",
      cargoKinds: ref.company?.operations?.cargoKinds ?? ["volume", "weighed", "counted"],
      loadedTripOutcomes: ref.company?.operations?.loadedTripOutcomes ?? ["return", "transfer", "write_off"],
      writeOffCarriers: ref.company?.operations?.writeOffCarriers ?? ["driver", "company", "insurance"],
      writeOffDefaultCarrier: ref.company?.operations?.writeOffDefaultCarrier ?? "company",
      loadedTripRoles: ref.company?.operations?.loadedTripRoles ?? ["operations"],
      writeOffNeedsOwner: ref.company?.operations?.writeOffNeedsOwner !== false,
      freight: freightRules((ref.company?.effectiveFreight ?? ref.company?.freight ?? {}) as Rec),
      words: (ref.workspace?.words as Settings["words"] | undefined) ?? DEFAULT_WORDS,
      stages: (ref.workspace?.stages as Settings["stages"] | undefined)?.map((s) => ({ key: s.key, name: s.name, on: s.on })) ?? DEFAULT_STAGES,
      desks: (ref.workspace?.desks as Settings["desks"] | undefined) ?? DEFAULT_DESKS,
      clockOffsetMs: 0,
      seq: {},
      people: { owner: named("owner", "Owner"), operations: named("operations", "Operations"), finance: named("finance", "Finance") },
    },
    places, customers, parties, drivers, trucks, trailers, pairings, routes, products, categories,
    nominations, trips, requests, docs, consignments, shortages, cns, expenses, settlements, messages, events,
    reads: Object.fromEntries(ops.reads.map((r) => [r.thread, r.at])),
    paymentMethods: ref.paymentMethods.filter((m) => m.status === "active").map((m) => ({ id: m.id, name: m.name, kind: m.kind, forFuel: Boolean(m.forFuel), forCash: m.forCash !== false, referenceRequired: m.referenceRequired !== false })),
    orderSources: ref.orderSources.filter((o) => o.status === "active").map((o) => ({ id: o.id, name: o.name, referenceRequired: Boolean(o.referenceRequired) })),
    currencies: ref.currencies.filter((c) => c.status === "active").map((c) => ({ id: c.id, code: c.code, minorUnits: Number(c.minorUnits ?? 2) })),
    baseCurrency: { id: base.id, code: base.code, minorUnits: Number(base.minorUnits ?? 2) },
  };
}

const WORK = /^(queue|role|user):/;

/**
 * A desk's phone shows every work thread the person sees (the API sends only those their permissions
 * allow) under the desk's name; contact threads stay as they are.
 */
export function forDesk(data: AppData, desk: string): AppData {
  const workReads = Object.entries(data.reads).filter(([thread]) => WORK.test(thread)).map(([, at]) => at);
  return {
    ...data,
    messages: data.messages.map((m) => (WORK.test(m.thread) ? { ...m, thread: desk, realThread: m.thread } : m)),
    reads: { ...data.reads, [desk]: workReads.sort().at(-1) ?? "" },
  };
}

/** Company → Freight as the screens read it. The server sends every key (`effectiveFreight`); an older one sends only what was changed. */
export function freightRules(f: Rec): FreightRules {
  return {
    consignmentBy: f.consignmentBy === "dispatch" ? "dispatch" : "loading",
    maxConsignmentsPerTrip: Number(f.maxConsignmentsPerTrip ?? 0),
    consigneeMustBeParty: Boolean(f.consigneeMustBeParty),
    consigneePhoneRequired: Boolean(f.consigneePhoneRequired),
    capacityCheck: f.capacityCheck === "warn" || f.capacityCheck === "off" ? f.capacityCheck : "refuse",
    capacityTolerancePercent: Number(f.capacityTolerancePercent ?? 0),
    lateSplit: f.lateSplit === "always" || f.lateSplit === "never" ? f.lateSplit : "by_type",
    stopsEditableOnRoad: f.stopsEditableOnRoad !== false,
    manualPriceNeedsReason: f.manualPriceNeedsReason !== false,
    ownRateNeedsApproval: Boolean(f.ownRateNeedsApproval),
    showProfitOnTripList: Boolean(f.showProfitOnTripList),
    tripsWithoutCargo: Boolean(f.tripsWithoutCargo),
  };
}
