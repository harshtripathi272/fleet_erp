import { StopWork } from "../consignments/StopWork";
import { usePlacement } from "./usePlacement";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAreas } from "../api/areas";
import type { ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Check, CircleDollarSign, Clock, Droplets, FileText, Fuel, MapPin, Pause, Play, Plus, RotateCcw, Send, Trash2, Undo2, Upload } from "lucide-react";
import { useApp } from "../store";
import { can, useMay } from "../api/session";
import { byId, carriedIn, round, settledCash, cumulativeKm, driverBalance, fuelEstimate, fuelNow, funding, leg, legLoaded, measureFuel, toBase, tripFuelUsed, tripHours, tripKm, validateStops } from "../domain/calc";
import { activeTrip, onWhatsApp, placeName } from "../domain/helpers";
import { holdingStop, nextStep, type NextStep, type StageId } from "../domain/turn";
import { tripCns } from "../consignments/model";
import { useBusy } from "./useBusy";
import type { Expense,
  AppData,
  Consignment,
  Currency,
  DocKind,
  DriverDoc,
  FundRequest,
  RouteStop,
  StopKind,
  Trip,
} from "../domain/types";
import { Button, Empty, Field, Meter, Rows, Status } from "../ui/kit";
import { cash, day, fromLocalInput, hm, hoursText, km, L, localInput, num, stamp, inBase, baseLabel, baseCurrencyCode } from "../ui/format";
import { useDocImage } from "../docs/useDocImage";
import { ACCEPT, uploadFile } from "../api/files";
import { useSim } from "../tracking/sim";
import { MiniRoute } from "../tracking/MiniRoute";
import { StopsTimeline } from "./Trips";
import { w, wl } from "../domain/words";
import { AddNew } from "./firstTrip";

export function StagePanel({ trip, stage, step }: { trip: Trip; stage: StageId; step: NextStep }) {
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={stage}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -4 }}
        transition={{ duration: 0.16 }}
        className="stage"
      >
        {stage === "plan" && <PlanPanel trip={trip} />}
        {stage === "funding" && <FundingPanel trip={trip} step={step} />}
        {stage === "loading" && <LoadingPanel trip={trip} />}
        {stage === "transit" && <TransitPanel trip={trip} />}
        {stage === "offloading" && <OffloadingPanel trip={trip} />}
        {stage === "close" && <ClosePanel trip={trip} />}
        {stage === "settle" && <SettlePanel trip={trip} />}
      </motion.div>
    </AnimatePresence>
  );
}

/** Approve or reject an expense, with the fields the company asks at that step. */
export function ExpenseDecision({ expense }: { expense: Expense }) {
  const { run } = useApp();
  const company = usePlacement("expenses", "approve", expense.custom);
  // Finance says why (#281): the driver reads it in the app and on WhatsApp.
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  if (rejecting)
    return (
      <span className="inline-form">
        <input className="input" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why it isn't accepted, for the driver" aria-label="Reason for rejecting" />
        <Button size="sm" tone="danger" disabled={!reason.trim()} onClick={async () => { if (await run({ type: "expense.decide", id: expense.id, approve: false, reason: reason.trim() }, "Rejected. The driver is told why.")) setRejecting(false); }}>
          Reject
        </Button>
        <Button size="sm" tone="quiet" onClick={() => setRejecting(false)}>
          Back
        </Button>
      </span>
    );
  return (
    <span className="row-buttons">
      {company.block}
      <Button size="sm" tone="primary" disabled={!company.ready} onClick={() => run({ type: "expense.decide", custom: company.custom, id: expense.id, approve: true }, "Approved.")}>
        Approve
      </Button>
      <Button size="sm" tone="danger" onClick={() => setRejecting(true)}>
        Reject
      </Button>
    </span>
  );
}

/** A quantity in its unit: litres as everywhere else, other units with their symbol. */
const inUnit = (value: number, unit: string) => (unit === "L" ? L(value) : `${num(value, 0, 6)}\u00a0${unit}`);

export function Card({
  title,
  aside,
  children,
  tone,
}: {
  title?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  tone?: "mine" | "quiet";
}) {
  return (
    <section className={`card ${tone ? `card-${tone}` : ""}`}>
      {(title || aside) && (
        <header className="card-head">
          {title && <h3>{title}</h3>}
          {aside}
        </header>
      )}
      <div className="card-body">{children}</div>
    </section>
  );
}

/* ================= Plan ================= */

const KIND_LABEL: Record<StopKind, string> = {
  start: "Start",
  load: "Loading",
  via: "Border or stop",
  border: "Border",
  offload: "Offloading",
  end: "End",
};

function PlanPanel({ trip }: { trip: Trip }) {
  const { data, run } = useApp();
  const may = useMay();
  const editable = !trip.dispatchedAt && activeTrip(trip) && may("trip.update");
  const truck = byId(data.trucks, trip.truckId)!;
  const initial = () => ({
    driverId: trip.driverId ?? "",
    trailerId: trip.trailerId ?? "",
    customerId: trip.customerId,
    plannedStart: localInput(trip.plannedStart),
    productId: trip.productId ?? "",
    plannedQty: trip.plannedQty ? String(trip.plannedQty) : "",
    routeId: trip.routeId ?? "",
    stops: trip.stops.map((s) => ({ placeId: s.placeId, kind: s.kind })) as RouteStop[],
    fuelBudgetL: String(trip.fuelBudgetL),
    cashBudgetBase: String(trip.cashBudgetBase),
  });
  // The form is based on one version of the trip. While nobody is editing it follows the trip;
  // once someone edits, their changes stay, and saving sends the version they started from, so a
  // save over another person's is refused instead of overwriting it.
  const [base, setBase] = useState(() => ({ version: trip.version, form: initial() }));
  const [form, setForm] = useState(base.form);
  const dirty = JSON.stringify(form) !== JSON.stringify(base.form);
  const reload = () => {
    const fresh = initial();
    setBase({ version: trip.version, form: fresh });
    setForm(fresh);
  };
  const baseTripId = useRef(trip.id);
  useEffect(() => {
    if (!dirty || trip.id !== baseTripId.current) reload();
    baseTripId.current = trip.id;
  }, [trip.id, trip.version, dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<ReturnType<typeof initial>>) => setForm((f) => ({ ...f, ...patch }));
  const busyDrivers = new Set(data.trips.filter((t) => activeTrip(t) && t.id !== trip.id).map((t) => t.driverId));
  const busyTrailers = new Set(data.trips.filter((t) => activeTrip(t) && t.id !== trip.id).map((t) => t.trailerId));
  const stopsProblem = validateStops(form.stops, data.settings.freight);
  // Behind another trip, it starts where that one ends; otherwise where the truck is (#102).
  const before = trip.waiting ? byId(data.trips, trip.startsAfterTripId) : undefined;
  const startAt = before?.stops.at(-1)?.placeId ?? truck.placeId;
  const [busy, act] = useBusy();
  const preview = useMemo(() => {
    if (stopsProblem) return undefined;
    const stops = form.stops.map((s, i) => {
      const prev = form.stops[i - 1];
      const l = prev ? leg(data, prev.placeId, s.placeId, trip) : { km: 0, hours: 0 };
      return { ...s, id: String(i), legKm: l.km, legHours: l.hours };
    });
    return { stops, fuel: fuelEstimate({ stops }, truck) };
  }, [data, form.stops, stopsProblem, truck]);
  const route = byId(data.routes, form.routeId);
  const useRoute = (id: string) => {
    const r = byId(data.routes, id);
    if (!r) return set({ routeId: "" });
    const stops = !startAt || r.stops[0].placeId === startAt ? r.stops : [{ placeId: startAt, kind: "start" as const }, ...r.stops.slice(1)];
    const f = fuelEstimate({ stops: stops.map((s, i) => ({ ...s, id: String(i), legKm: i ? leg(data, stops[i - 1].placeId, s.placeId).km : 0, legHours: 0 })) }, truck);
    set({ routeId: id, stops, fuelBudgetL: String(r.fuelBudgetL ?? f), cashBudgetBase: String(r.cashBudgetBase) });
  };
  const save = async () => {
    const saved = await run(
      {
        type: "trip.update",
        tripId: trip.id,
        version: base.version,
        driverId: form.driverId,
        trailerId: form.trailerId,
        customerId: form.customerId,
        plannedStart: fromLocalInput(form.plannedStart),
        productId: form.productId,
        plannedQty: Number(form.plannedQty) || 0,
        routeId: form.routeId,
        stops: form.stops,
        fuelBudgetL: Number(form.fuelBudgetL),
        cashBudgetBase: Number(form.cashBudgetBase),
      },
      "Plan saved.",
    );
    // Saved: follow the trip again, so the next version from the server replaces the form.
    if (saved) setBase((b) => ({ ...b, form }));
    // Refused because someone else saved first: show their plan, so the person can redo their change on it.
    else if (trip.version !== base.version) reload();
  };
  if (!editable)
    return (
      <div className="stack">
        <Card title="Plan">
          <Rows
            rows={[
              ["Customer", byId(data.customers, trip.customerId)?.name],
              ["Truck", `${truck.plate} · ${truck.model}`],
              ["Trailer", byId(data.trailers, trip.trailerId)?.plate ?? "None"],
              ["Driver", byId(data.drivers, trip.driverId)?.name ?? "—"],
              ["Planned start", stamp(trip.plannedStart)],
              ["Cargo", byId(data.products, trip.productId)?.name ?? "On the loading invoice"],
              ["Distance", `${km(tripKm(trip))} · about ${hoursText(tripHours(trip))} driving`],
              ["Fuel budget", L(trip.fuelBudgetL)],
              ["Cash budget", inBase(trip.cashBudgetBase)],
            ]}
          />
        </Card>
        <Card title="Route">
          <StopsTimeline trip={trip} />
        </Card>
      </div>
    );
  return (
    <div className="stack">
      <Card title="Assignment">
        <div className="grid-3">
          <Field label="Truck">
            <input value={before ? `${truck.plate} · after ${before.no}, from ${placeName(data, startAt)}` : `${truck.plate} · at ${placeName(data, truck.placeId)}`} disabled />
          </Field>
          <Field label="Driver">
            <select value={form.driverId} onChange={(e) => set({ driverId: e.target.value })}>
              <option value="">Choose driver</option>
              {data.drivers
                .filter((d) => !busyDrivers.has(d.id) || d.id === trip.driverId)
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.id === truck.driverId ? " · usual driver" : ""}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Trailer">
            <select value={form.trailerId} onChange={(e) => set({ trailerId: e.target.value })}>
              <option value="">No trailer</option>
              {data.trailers
                .filter((t) => !busyTrailers.has(t.id) || t.id === trip.trailerId)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.plate} · {t.type}
                    {t.id === truck.trailerId ? " · paired" : ""}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Customer">
            <select value={form.customerId} disabled={Boolean(trip.nominationId)} onChange={(e) => set({ customerId: e.target.value })}>
              {data.customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Leaves">
            <input type="datetime-local" value={form.plannedStart} onChange={(e) => set({ plannedStart: e.target.value })} />
          </Field>
          <Field label="Cargo">
            <select value={form.productId} onChange={(e) => set({ productId: e.target.value })}>
              <option value="">From the invoice</option>
              {data.products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Card>
      <Card
        title="Route"
        aside={
          <select className="input route-pick" value={form.routeId} onChange={(e) => useRoute(e.target.value)} aria-label="Route template">
            <option value="">Custom stops</option>
            {data.routes.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        }
      >
        <StopEditor stops={form.stops} onChange={(stops) => set({ stops, routeId: route && JSON.stringify(stops) === JSON.stringify(route.stops) ? form.routeId : "" })} startLocked={startAt} trip={trip} />
        {preview ? (
          <div className="route-summary">
            <MiniRoute stops={preview.stops} height={120} />
            <div className="route-numbers">
              <div>
                <span>Distance</span>
                <strong>{km(preview.stops.reduce((s, x) => s + x.legKm, 0))}</strong>
              </div>
              <div>
                <span>Loaded</span>
                <strong>{km(preview.stops.reduce((s, x, i) => s + (legLoaded(preview.stops, i) ? x.legKm : 0), 0))}</strong>
              </div>
              <div>
                <span>Fuel estimate</span>
                <strong>{L(preview.fuel)}</strong>
              </div>
            </div>
          </div>
        ) : (
          <p className="form-problem">{stopsProblem}</p>
        )}
      </Card>
      <Card title="Budget">
        <div className="grid-2">
          <Field label="Fuel" hint={preview ? `${truck.emptyKmpl} km/L empty, ${truck.loadedKmpl} km/L loaded gives ${L(preview.fuel)}` : undefined}>
            <span className="suffix">
              <input type="number" min={0} value={form.fuelBudgetL} onChange={(e) => set({ fuelBudgetL: e.target.value })} />
              <span>L</span>
            </span>
          </Field>
          <Field label="Driver cash" hint={route ? `${route.name} standard` : undefined}>
            <span className="suffix">
              <input type="number" min={0} value={form.cashBudgetBase} onChange={(e) => set({ cashBudgetBase: e.target.value })} />
              <span>{baseLabel()}</span>
            </span>
          </Field>
        </div>
      </Card>
      <AnimatePresence>
        {dirty && (
          <motion.div className="savebar" initial={{ y: 16, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 16, opacity: 0 }}>
            <span>Unsaved changes</span>
            <Button tone="quiet" onClick={() => setForm(initial())}>
              <RotateCcw /> Undo
            </Button>
            {(stopsProblem || !form.driverId) && <span className="bad">{!form.driverId ? `Choose the ${wl(data, "driver")}.` : stopsProblem}</span>}
            <Button tone="primary" busy={busy} disabled={Boolean(stopsProblem) || !form.driverId} onClick={() => void act(save)}>
              Save plan
            </Button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function StopEditor({
  stops,
  onChange,
  startLocked,
  trip,
}: {
  stops: RouteStop[];
  onChange: (stops: RouteStop[]) => void;
  startLocked?: string;
  /** When re-planning a trip: its own distances for the legs it already has. */
  trip?: Trip;
}) {
  const { data } = useApp();
  const patch = (index: number, p: Partial<RouteStop>) => onChange(stops.map((s, i) => (i === index ? { ...s, ...p } : s)));
  const add = () => {
    const at = Math.max(1, stops.length - 1);
    onChange([...stops.slice(0, at), { placeId: "", kind: "via" }, ...stops.slice(at)]);
  };
  return (
    <div className="stop-editor">
      {stops.map((stop, i) => {
        const prev = stops[i - 1];
        const l = prev && stop.placeId && prev.placeId ? leg(data, prev.placeId, stop.placeId, trip) : undefined;
        const fixedKind = i === 0 || i === stops.length - 1;
        return (
          <div className={`stop-row kind-${stop.kind}`} key={i}>
            <span className="stop-row-dot" aria-hidden />
            <select
              className="input stop-kind"
              value={stop.kind}
              disabled={fixedKind}
              aria-label={`Stop ${i + 1} type`}
              onChange={(e) => patch(i, { kind: e.target.value as StopKind })}
            >
              {(fixedKind ? [stop.kind] : (["load", "via", "border", "offload"] as StopKind[])).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
            <select
              className="input stop-place"
              value={stop.placeId}
              disabled={i === 0 && Boolean(startLocked)}
              aria-label={`Stop ${i + 1} place`}
              onChange={(e) => patch(i, { placeId: e.target.value })}
            >
              <option value="">Choose place</option>
              {data.places.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <span className="stop-leg">
              {l ? (
                <>
                  <b>{km(l.km)}</b> {l.km ? hoursText(l.hours) : ""}
                  {l.km > 0 && <em className={legLoaded(stops, i) ? "loaded" : "empty"}>{legLoaded(stops, i) ? "Loaded" : "Empty"}</em>}
                </>
              ) : (
                ""
              )}
            </span>
            {!fixedKind ? (
              <button className="icon-btn with-label" aria-label={`Remove stop ${i + 1}`} onClick={() => onChange(stops.filter((_, j) => j !== i))}>
                <Trash2 size={16} />
                <span>Remove</span>
              </button>
            ) : (
              <span />
            )}
          </div>
        );
      })}
      <button className="add-stop" onClick={add}>
        <Plus size={16} /> Add a stop
      </button>
    </div>
  );
}

/* ================= Funding ================= */

function FundingPanel({ trip, step }: { trip: Trip; step: NextStep }) {
  const { data, run } = useApp();
  const may = useMay();
  const f = funding(data, trip);
  // Settled: the statement's own figures, so cash handed back never reads as money owed.
  const settled = settledCash(data, trip);
  // Nothing more to ask for once the trip is over.
  const over = activeTrip(trip) ? "" : trip.cancelledAt ? "Cancelled" : "Ended";
  const requests = data.requests.filter((r) => r.tripId === trip.id).slice().reverse();
  const canRequest = may("request.create") && activeTrip(trip) && Boolean(trip.driverId) && trip.stops.length > 0;
  const driver = byId(data.drivers, trip.driverId);
  const truck = byId(data.trucks, trip.truckId)!;
  // "Covered" only once it is in the tank or the driver's hands; asked for isn't paid (#203, #233).
  const asked = (kind: "fuel" | "cash") => {
    const waits = requests.filter((r) => r.kind === kind && ["pending", "owner", "approved"].includes(r.status));
    return !waits.length ? "" : waits.every((r) => r.status === "approved") ? (kind === "fuel" ? "Approved, waiting to be issued" : "Approved, waiting to be paid") : "Asked for, waiting for approval";
  };
  const [asking, ask] = useBusy();
  const both = canRequest && !trip.dispatchedAt && f.fuel.suggested > 0 && f.cash.suggested > 0;
  const mine = step.move === "request" && may("request.create");
  return (
    <div className="stack">
      {both && (
        <div className={`quick ${mine ? "quick-mine" : ""}`}>
          <span>
            Request <b>{L(f.fuel.suggested)}</b> of fuel and a <b>{inBase(f.cash.suggested)}</b> advance, as budgeted
          </span>
          <Button
            tone="primary"
            busy={asking}
            onClick={() => void ask(async () => {
              const base = data.baseCurrency?.code ?? "";
              if (await run({ type: "request.create", tripId: trip.id, kind: "fuel", amount: f.fuel.suggested, currency: base }))
                await run({ type: "request.create", tripId: trip.id, kind: "cash", amount: f.cash.suggested, currency: base }, "Both sent for approval.");
            })}
          >
            <Send /> Request both
          </Button>
        </div>
      )}
      <div className="fund-grid">
        <FundCard
          icon={<Fuel size={18} />}
          title="Fuel"
          unit="L"
          budget={f.fuel.budget}
          rows={[
            ["Budget", L(f.fuel.budget)],
            [trip.waiting ? "In the tank when planned" : "In the tank before fuelling", L(f.fuel.onTruck)],
            ["Issued", L(f.fuel.issued)],
            ["Waiting", L(f.fuel.open)],
          ]}
          parts={[
            { value: f.fuel.onTruck, tone: "base", label: "In the tank before fuelling" },
            { value: f.fuel.issued, tone: "issued", label: "Issued" },
            { value: f.fuel.open, tone: "open", label: "Waiting" },
          ]}
          suggested={over ? 0 : f.fuel.suggested}
          suggestionText={over ? over : f.fuel.suggested ? `Top up ${L(f.fuel.suggested)}` : asked("fuel") || f.fuel.budget > 0 ? asked("fuel") || "Covered" : "No budget worked out: the truck has no fuel use figures. Ask for what it needs."}
          canRequest={canRequest}
          kind="fuel"
          trip={trip}
          max={Number.isFinite(f.fuel.room) ? f.fuel.room : undefined}
        />
        <FundCard
          icon={<CircleDollarSign size={18} />}
          title="Driver cash"
          unit={data.baseCurrency?.code ?? ""}
          budget={f.cash.budget}
          rows={settled ? [
            ["Budget", inBase(f.cash.budget)],
            [settled.opening >= 0 ? "Brought forward" : "Brought forward, owed to the driver", inBase(Math.abs(settled.opening))],
            [`Paid on this ${wl(data, "trip")}`, inBase(settled.paid)],
            [settled.returned >= 0 ? `Returned in ${settled.no}` : `Paid to the driver in ${settled.no}`, inBase(Math.abs(settled.returned))],
            [settled.closing >= 0 ? `Carried forward after ${settled.no}` : "Carried forward, owed to the driver", inBase(Math.abs(settled.closing))],
          ] : [
            ["Budget", inBase(f.cash.budget)],
            [f.cash.holds >= 0 ? `${driver?.name.split(" ")[0] ?? "Driver"} already holds` : "Company owes the driver", inBase(Math.abs(f.cash.holds))],
            [`Paid on this ${wl(data, "trip")}`, inBase(f.cash.issued)],
            ["Waiting", inBase(f.cash.open)],
          ]}
          parts={[
            { value: Math.max(0, f.cash.holds), tone: "base", label: "Holds" },
            { value: f.cash.issued, tone: "issued", label: "Paid" },
            { value: f.cash.open, tone: "open", label: "Waiting" },
          ]}
          suggested={over ? 0 : f.cash.suggested}
          suggestionText={settled ? `Settled in ${settled.no}` : over ? over : f.cash.suggested ? `Advance ${inBase(f.cash.suggested)}` : asked("cash") || f.cash.budget > 0 ? asked("cash") || "Covered" : "No budget worked out for this route. Ask for what the driver needs."}
          canRequest={canRequest}
          kind="cash"
          trip={trip}
        />
      </div>
      {requests.length > 0 && (
        <Card title="Requests">
          <div className="req-list">
            {requests.map((r) => (
              <RequestRow key={r.id} request={r} />
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

function FundCard({
  icon,
  title,
  unit,
  budget,
  rows,
  parts,
  suggested,
  suggestionText,
  canRequest,
  kind,
  trip,
  max,
}: {
  icon: ReactNode;
  title: string;
  unit: string;
  budget: number;
  rows: [string, string][];
  parts: { value: number; tone: string; label: string }[];
  suggested: number;
  suggestionText: string;
  canRequest: boolean;
  kind: "fuel" | "cash";
  trip: Trip;
  max?: number;
}) {
  const { data, run } = useApp();
  const company = usePlacement("fund-requests", "ask");
  const [amount, setAmount] = useState(String(suggested || ""));
  const [currency, setCurrency] = useState<Currency>((data.baseCurrency?.code ?? "") as Currency);
  const [reason, setReason] = useState("");
  const [extra, setExtra] = useState(false);
  useEffect(() => {
    setAmount(String(suggested || ""));
  }, [suggested]);
  const value = Number(amount);
  const inBase = kind === "cash" ? toBase(data, value, currency) : value;
  // A currency with no exchange rate can't be compared with the budget or approved: say so instead of guessing.
  const noRate = kind === "cash" && value > 0 && !Number.isFinite(inBase);
  const over = budget > 0 && inBase > suggested + 0.001;
  const full = kind === "fuel" && max !== undefined && value > max;
  const [busy, act] = useBusy();
  const submit = async () => {
    if (await run({ type: "request.create", custom: company.custom, tripId: trip.id, kind, amount: value, currency: kind === "fuel" ? data.baseCurrency?.code ?? "" : currency, reason }, "Sent for approval.")) setReason("");
  };
  return (
    <section className="card fund-card">
      <header className="card-head">
        <h3>
          <span className="fund-icon">{icon}</span>
          {title}
        </h3>
        <span className={`fund-suggest ${suggestionText === "Covered" || suggestionText.startsWith("Settled") ? "ok" : ""}`}>{suggestionText}</span>
      </header>
      <div className="card-body">
        <Meter total={budget} parts={parts} />
        <Rows rows={rows} />
        {canRequest && !suggested && !extra && (
          <button className="fund-more" onClick={() => setExtra(true)}>
            <Plus size={15} /> Ask for more
          </button>
        )}
        {canRequest && (suggested > 0 || extra) && (
          <div className="fund-form">
            <div className="fund-inputs">
              <span className="suffix amount">
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={max}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  aria-label={`${title} amount`}
                />
                {kind === "fuel" ? (
                  <span>{unit}</span>
                ) : (
                  <select className="currency" value={currency} onChange={(e) => setCurrency(e.target.value as Currency)} aria-label="Currency">
                    {(data.currencies ?? []).map((c) => <option key={c.id}>{c.code}</option>)}
                  </select>
                )}
              </span>
              <Button tone="primary" busy={busy} disabled={!(value > 0) || noRate || full || (over && !reason.trim()) || !company.ready} onClick={() => void act(submit)}>
                <Send /> Request
              </Button>
            </div>
            {full && <p className="form-problem" role="alert">The tank can take {L(max!)} more.</p>}
            {noRate && <p className="signin-error" role="alert">No exchange rate for {currency}. Add one under Masters → Exchange rates.</p>}
            <AnimatePresence>
              {over && value > 0 && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="over">
                  <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why more than the budget?" />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}
      </div>
    </section>
  );
}

function RequestRow({ request }: { request: FundRequest }) {
  const { data, run } = useApp();
  const may = useMay();
  const [mode, setMode] = useState<"reject" | "pay" | null>(null);
  const [note, setNote] = useState("");
  // The company's payment methods that suit the request.
  const fuelKinds = ["fuel_card", "fuel_voucher", "own_depot"];
  const methods = (data.paymentMethods ?? []).filter((m) => (request.kind === "fuel" ? m.forFuel || fuelKinds.includes(m.kind) : m.forCash && !fuelKinds.includes(m.kind))).map((m) => m.name);
  const media = methods.length ? methods : request.kind === "fuel" ? ["Own depot", "Fuel card", "Voucher"] : ["Cash", "Bank transfer"];
  const [medium, setMedium] = useState(media[0]);
  const [reference, setReference] = useState("");
  const amount = request.kind === "fuel" ? L(request.amount) : cash(request.amount, request.currency);
  // Who may decide comes from the company's approval policy (worked out by the API's rule).
  const canDecide = (request.status === "pending" || request.status === "owner") && Boolean(request.mayDecide);
  const canPay = request.status === "approved" && may("request.issue");
  const approving = usePlacement("fund-requests", "approve", request.custom);
  const paying = usePlacement("fund-requests", "pay", request.custom);
  const canCancel = ["pending", "owner", "approved"].includes(request.status) && may("request.cancel");
  const status: Record<FundRequest["status"], [string, "ok" | "wait" | "bad" | "info" | "mute"]> = {
    pending: [`With ${request.waitingOn ?? "the approver"}`, "wait"],
    owner: [`With ${request.waitingOn ?? "the next approver"}${request.level ? ` (${request.level.current} of ${request.level.of})` : ""}`, "wait"],
    approved: ["Approved, to pay", "info"],
    issued: [request.kind === "fuel" ? "Issued" : "Paid", "ok"],
    rejected: ["Rejected", "bad"],
    cancelled: ["Cancelled", "mute"],
  };
  const chain = [
    { label: "Operations", done: true },
    { label: "Approval", done: request.trail.some((t) => t.what === "approved" || t.what === "sent to owner") || request.status === "issued" },
    ...(request.level && request.level.of > 1 ? [{ label: "Next approval", done: ["approved", "issued"].includes(request.status) }] : []),
    { label: request.kind === "fuel" ? "Issued" : "Paid", done: request.status === "issued" },
  ];
  const [label, tone] = status[request.status];
  const [busy, act] = useBusy();
  // Fuel for a trip still waiting behind another goes in once the truck is back, or it would count on the wrong trip.
  const of = byId(data.trips, request.tripId);
  const notYet = request.kind === "fuel" && Boolean(of?.waiting);
  return (
    <div className={`req req-${request.status}`}>
      <div className="req-main">
        <span className={`req-kind ${request.kind}`}>{request.kind === "fuel" ? <Droplets size={16} /> : <CircleDollarSign size={16} />}</span>
        <div className="req-text">
          <strong className="num">{amount}</strong>
          <span className="muted">
            <span className="mono">{request.no}</span>
            {request.medium ? ` · ${[request.medium, request.reference].filter(Boolean).join(" ")}` : ""}
            {request.reason ? ` · ${request.reason}` : ""}
            {request.movedUpFrom ? ` · ${request.movedUpFrom} did not decide in time` : ""}
          </span>
        </div>
        <Status tone={tone}>{label}</Status>
      </div>
      {!["rejected", "cancelled"].includes(request.status) && (
        <ol className="chain" aria-label="Approval chain">
          {chain.map((c, i) => (
            <li key={i} className={c.done ? "done" : ""}>
              <i>{c.done && <Check size={10} strokeWidth={3} />}</i>
              {c.label}
            </li>
          ))}
        </ol>
      )}
      {request.status === "rejected" && <p className="req-note">{request.trail.at(-1)?.note}</p>}
      {(canDecide || canPay || canCancel) && (
        <div className="req-actions">
          {canDecide && !mode && (
            <>
              {approving.block}
              <Button tone="primary" size="sm" busy={busy} disabled={!approving.ready} onClick={() => void act(() => run({ type: "request.decide", custom: approving.custom, id: request.id, approve: true }, request.level && request.level.current < request.level.of ? "Approved. Sent for the next approval." : "Approved."))}>
                <Check /> Approve
              </Button>
              <Button tone="danger" size="sm" onClick={() => setMode("reject")}>
                Reject
              </Button>
            </>
          )}
          {canPay && notYet && <span className="muted">Issue it once {byId(data.trips, of?.startsAfterTripId)?.no ?? "the trip before this one"} ends and the {wl(data, "truck")} is back.</span>}
          {canPay && !notYet && !mode && (
            <Button tone="primary" size="sm" onClick={() => setMode("pay")}>
              {request.kind === "fuel" ? "Issue fuel" : "Pay advance"}
            </Button>
          )}
          {canCancel && !mode && (
            <Button tone="quiet" size="sm" busy={busy} onClick={() => void act(() => run({ type: "request.cancel", id: request.id }, "Request cancelled."))}>
              <Undo2 /> Cancel
            </Button>
          )}
          {mode === "reject" && (
            <div className="inline-form">
              <input className="input" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason" />
              <Button tone="danger" size="sm" busy={busy} disabled={!note.trim()} onClick={() => void act(async () => (await run({ type: "request.decide", id: request.id, approve: false, note }, "Rejected.")) && setMode(null))}>
                Reject
              </Button>
              <Button tone="quiet" size="sm" onClick={() => setMode(null)}>
                Back
              </Button>
            </div>
          )}
          {mode === "pay" && (
            <div className="inline-form">
              <select className="input" value={medium} onChange={(e) => setMedium(e.target.value)} aria-label="Paid by">
                {media.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
              <input className="input" value={reference} onChange={(e) => setReference(e.target.value)} placeholder={`Reference, e.g. ${request.kind === "fuel" ? "FV-20931" : "AM-7731-2290"}`} />
              {paying.block}
              <Button
                tone="primary"
                size="sm"
                busy={busy}
                disabled={!reference.trim() || !paying.ready}
                onClick={() => void act(async () =>
                  (await run(
                    { type: "request.issue", custom: paying.custom, id: request.id, medium, reference, station: request.kind === "fuel" ? placeName(data, byId(data.trips, request.tripId)?.stops[0]?.placeId) : undefined },
                    `${request.kind === "fuel" ? "Fuel issued." : "Advance paid."} ${onWhatsApp(data, "The driver is told on WhatsApp.")}`,
                  )) && setMode(null))
                }
              >
                Confirm
              </Button>
              <Button tone="quiet" size="sm" onClick={() => setMode(null)}>
                Back
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ================= Documents ================= */

export function DocPhoto({ doc, size = "md" }: { doc: DriverDoc; size?: "sm" | "md" }) {
  const { setOverlay } = useApp();
  const { src, pdf } = useDocImage(doc);
  const body = pdf
    ? <span className="doc-photo-pdf"><FileText size={size === "sm" ? 18 : 28} /><span>{doc.file?.name}</span></span>
    : src ? <img src={src} alt={doc.file?.name ?? "Document"} loading="lazy" /> : <span className="doc-photo-none">{doc.note}</span>;
  return (
    <span className="doc-photo-wrap">
      {pdf && src
        ? <a className={`doc-photo doc-photo-${size}`} href={src} target="_blank" rel="noreferrer" aria-label="Open PDF">{body}</a>
        : <button className={`doc-photo doc-photo-${size}`} onClick={() => setOverlay({ document: { kind: "photo", id: doc.id } })} aria-label="Open photo">{body}</button>}
      {doc.simulated && <span className="sim-tag">Simulated</span>}
    </span>
  );
}

export function DocHeader({ doc }: { doc: DriverDoc }) {
  const { data } = useApp();
  const driver = byId(data.drivers, doc.driverId);
  return (
    <div className="doc-head">
      <strong>
        {doc.simulated
          ? `Simulated: ${driver?.name.split(" ")[0]}'s phone${doc.kind === "other" ? "" : " (sample picture, generated figures)"}`
          : doc.channel === "Operations" ? "Filed by the office" : `${driver?.name.split(" ")[0]} sent this ${doc.channel === "App" ? "from the driver app" : `on ${doc.channel}`}`}
      </strong>
      <span className="muted">{stamp(doc.at)}</span>
      {doc.status === "recorded" && <Status tone="ok">Recorded · {doc.recordRef}</Status>}
      {doc.status === "returned" && <Status tone="bad">Returned · {doc.returnReason}</Status>}
      {doc.status === "new" && <Status tone="wait">To check</Status>}
    </div>
  );
}

/** Messages and photos from the driver on this trip that wait for someone in the office (a breakdown, a question). */
export function DriverMessages({ trip }: { trip: Trip }) {
  const { data, run } = useApp();
  const may = useMay();
  const waiting = data.docs.filter((d) => d.tripId === trip.id && d.kind === "other" && d.status === "new");
  if (!waiting.length) return null;
  const driver = byId(data.drivers, trip.driverId);
  return (
    <Card title={`From ${driver?.name ?? "the driver"}`} tone="mine">
      <div className="stack">
        {waiting.map((doc) => (
          <div key={doc.id} className="driver-message">
            {doc.file && <DocPhoto doc={doc} size="sm" />}
            <div className="driver-message-text">
              <DocHeader doc={doc} />
              <p>{doc.note || "A photo, with no message."}</p>
              {may("doc.done") && (
                <div className="row-actions">
                  <Button size="sm" tone="primary" onClick={() => run({ type: "doc.done", docId: doc.id }, "Done. It no longer waits on the desk.")}>
                    <Check /> Done
                  </Button>
                  <ReturnDoc doc={doc} />
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

export function ReturnDoc({ doc }: { doc: DriverDoc }) {
  const { data, run } = useApp();
  const [busy, act] = useBusy();
  const may = useMay();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!may("doc.return")) return null;
  if (!open)
    return (
      <Button tone="quiet" size="sm" onClick={() => setOpen(true)}>
        <Undo2 /> Ask again
      </Button>
    );
  return (
    <div className="inline-form">
      <input className="input" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What's wrong? e.g. photo is blurred" />
      <Button size="sm" busy={busy} disabled={!reason.trim()} onClick={() => void act(async () => (await run({ type: "doc.return", docId: doc.id, reason }, `Sent back to the driver. ${onWhatsApp(data, "They have it on WhatsApp.")}`)) && setOpen(false))}>
        Send
      </Button>
    </div>
  );
}

/** The office uploads the real document (a photo or PDF) for the driver; a person then types the figures from it. */
export function UploadDoc({ trip, kind, label }: { trip: Trip; kind: DocKind; label: string }) {
  const { run, toast } = useApp();
  const may = useMay();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const choose = async (file: File | undefined) => {
    if (!file || !trip.driverId) return;
    setBusy(true);
    try {
      const stored = await uploadFile(file);
      await run({ type: "doc.send", driverId: trip.driverId, tripId: trip.id, kind, channel: "Operations", file: { name: stored.name, mime: stored.mime, fileId: stored.id } }, "Uploaded. Type the figures from it.");
    } catch (err) {
      toast(err instanceof Error ? err.message : "The upload failed.", "error");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };
  if (!may("doc.send")) return null;
  return (
    <>
      <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => void choose(e.target.files?.[0])} />
      <Button busy={busy} onClick={() => input.current?.click()}>
        <Upload /> {label}
      </Button>
    </>
  );
}

/* ================= Loading ================= */

/** Every load names a product, so with none yet the form says so and offers to add one, rather than failing. */
function MeasureForm(props: Parameters<typeof MeasureFormForm>[0]) {
  const { data } = useApp();
  if (!data.products.length) return <div className="stack"><p className="form-problem">No products yet. Every load names what it carries, so add one first.</p><AddNew master="products" what="product" /></div>;
  return <MeasureFormForm {...props} />;
}

function MeasureFormForm({
  trip,
  doc,
  onDone,
}: {
  trip: Trip;
  doc?: DriverDoc;
  onDone?: () => void;
}) {
  const { data, run } = useApp();
  const read = doc?.read ?? {};
  const [productId, setProductId] = useState(read.productId ?? trip.productId ?? data.products[0]!.id);
  const product = byId(data.products, productId)!;
  const [docNo, setDocNo] = useState(read.docNo ?? "");
  const [consignor, setConsignor] = useState(read.consignor ?? "");
  const [consignee, setConsignee] = useState(read.consignee ?? byId(data.customers, trip.customerId)?.name ?? "");
  const [qty, setQty] = useState(String(read.ambientL ?? read.qty ?? ""));
  const [temp, setTemp] = useState(read.tempC != null ? String(read.tempC) : "");
  const [density, setDensity] = useState(read.density != null ? String(read.density) : "");
  const [cert, setCert] = useState("");
  const [ticketNo, setTicketNo] = useState("");
  const [gross, setGross] = useState("");
  const [tare, setTare] = useState("");
  const fuel = product.kind === "fuel";
  const weighed = product.measure === "weighed";
  const tareWrong = gross !== "" && tare !== "" && Number(tare) >= Number(gross);
  const net = gross !== "" && tare !== "" && !tareWrong ? round(Number(gross) - Number(tare), product.decimals) : undefined;
  const quantity = weighed ? net : qty === "" ? undefined : Number(qty);
  const company = usePlacement("consignments", "loading");
  // Only the kinds of cargo the company carries, and always the product already on this trip.
  const offered = data.products.filter((p) => data.settings.cargoKinds.includes(p.measure) || p.id === productId);
  const measure = fuel && qty && temp && density ? measureFuel(product, { ambientL: Number(qty), tempC: Number(temp), density: Number(density) }) : undefined;
  const [busy, act] = useBusy();
  // What is still missing, in words beside the button: a button that is off never has to be guessed at (#202, #207).
  const truck = byId(data.trucks, trip.truckId);
  const trailer = byId(data.trailers, trip.trailerId);
  const limit = quantity != null && data.settings.freight.capacityCheck === "refuse" ? overLimit(data, product, quantity, truck, trailer) : undefined;
  const missing = !docNo.trim() ? "Enter the invoice number."
    : tareWrong ? "The tare must be less than the gross."
      : !(Number(quantity) > 0) ? (weighed ? "Enter the gross and the tare from the weighbridge ticket." : "Enter the quantity.")
        : fuel && (!temp || !density) ? "Enter the temperature and the density."
          : undefined;
  const submit = async () => {
    const common = {
      custom: company.custom,
      qty: quantity ?? 0,
      ...(weighed ? { gross: Number(gross), tare: Number(tare), ticketNo: ticketNo.trim() || undefined } : {}),
      ambientL: fuel ? Number(qty) : undefined,
      tempC: fuel ? Number(temp) : undefined,
      density: fuel ? Number(density) : undefined,
      certStd20L: cert ? Number(cert) : undefined,
      docId: doc?.id,
    };
    const ok = await run({ type: "load.record", tripId: trip.id, productId, invoiceNo: docNo, consignor, consignee, ...common }, `Loading recorded. ${onWhatsApp(data, "The driver is told on WhatsApp.")}`);
    if (ok) onDone?.();
  };
  return (
    <div className="measure">
      <div className="grid-3">
        <Field label="Product">
          <select value={productId} onChange={(e) => setProductId(e.target.value)}>
            {offered.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Invoice no.">
          <input value={docNo} onChange={(e) => setDocNo(e.target.value)} />
        </Field>
        <Field label="Consignor">
          <input value={consignor} onChange={(e) => setConsignor(e.target.value)} />
        </Field>
        <Field label="Consignee">
          <input value={consignee} onChange={(e) => setConsignee(e.target.value)} />
        </Field>
        {weighed ? (
          <>
            <Field label="Weighbridge ticket no.">
              <input value={ticketNo} onChange={(e) => setTicketNo(e.target.value)} />
            </Field>
            <Field label="Gross">
              <span className="suffix">
                <input type="number" inputMode="decimal" value={gross} onChange={(e) => setGross(e.target.value)} />
                <span>{product.unit}</span>
              </span>
            </Field>
            <Field label="Tare" hint={tareWrong ? <span className="bad">More than the gross.</span> : undefined}>
              <span className="suffix">
                <input type="number" inputMode="decimal" value={tare} onChange={(e) => setTare(e.target.value)} />
                <span>{product.unit}</span>
              </span>
            </Field>
          </>
        ) : (
          <Field label={fuel ? "Observed litres" : `Quantity (${product.unit})`}>
            <input type="number" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
          </Field>
        )}
        {fuel && (
          <>
            <Field label="Temperature">
              <span className="suffix">
                <input type="number" inputMode="decimal" step="0.1" value={temp} onChange={(e) => setTemp(e.target.value)} />
                <span>°C</span>
              </span>
            </Field>
            <Field label="Density">
              <span className="suffix">
                <input type="number" inputMode="decimal" step="0.1" value={density} onChange={(e) => setDensity(e.target.value)} />
                <span>kg/m³</span>
              </span>
            </Field>
            <Field label="Certificate at 20 °C" hint="Only if the terminal printed one">
              <span className="suffix">
                <input type="number" inputMode="decimal" value={cert} onChange={(e) => setCert(e.target.value)} placeholder="Optional" />
                <span>L</span>
              </span>
            </Field>
          </>
        )}
      </div>
      {measure && (
        <div className="calc-strip" aria-live="polite">
          <span>
            {num(Number(qty))} L × <b>{measure.vcf?.toFixed(5)}</b> correction
          </span>
          <ArrowRight size={15} />
          <strong>{L(cert ? Number(cert) : measure.std20L)} at 20 °C</strong>
        </div>
      )}
      {company.block}
      {weighed && quantity != null && (
        <div className="calc-strip" aria-live="polite"><strong>{inUnit(quantity, product.unit)} net</strong></div>
      )}
      {limit && <p className="form-problem" role="alert">{limit}</p>}
      <div className="measure-actions">
        {doc && <ReturnDoc doc={doc} />}
        {missing && <span className="muted measure-missing">{missing}</span>}
        <Button tone="primary" size="lg" busy={busy} disabled={Boolean(missing) || Boolean(limit) || !company.ready} onClick={() => void act(submit)}>
          <Check /> Confirm loading
        </Button>
      </div>
    </div>
  );
}

/** Why this load can't go on this truck, with the limits the server checks; undefined when it can, or nothing is set. */
function overLimit(data: AppData, product: { unit: string; kind: string }, qty: number, truck?: { plate: string; capacityT?: number }, trailer?: { plate: string; capacityKg?: number; capacityL?: number }) {
  const tolerance = 1 + data.settings.freight.capacityTolerancePercent / 100;
  const unit = product.unit.toLowerCase();
  if (unit === "l") return trailer?.capacityL && qty > trailer.capacityL * tolerance ? `${trailer.plate} holds ${L(trailer.capacityL)}. Enter less, or use a bigger trailer.` : undefined;
  const kg = unit === "t" ? qty * 1000 : unit === "kg" ? qty : undefined;
  const limits = [truck?.capacityT ? { kg: truck.capacityT * 1000, plate: truck.plate } : undefined, trailer?.capacityKg ? { kg: trailer.capacityKg, plate: trailer.plate } : undefined].filter((x): x is { kg: number; plate: string } => Boolean(x)).sort((a, b) => a.kg - b.kg);
  return kg !== undefined && limits[0] && kg > limits[0].kg * tolerance ? `${limits[0].plate} carries ${num(limits[0].kg / 1000, 0, 2)}\u00a0t. Enter less, or use a bigger truck.` : undefined;
}

function LoadingPanel({ trip }: { trip: Trip }) {
  const { data } = useApp();
  // A trip whose consignments have their pickups on its stops is loaded stop by stop (#135, design 3.11.4).
  if (tripCns(data.cns, trip.id).some((c) => c.legs.some((l) => l.kind === "pickup"))) return <StopWork trip={trip} kind="pickup" />;
  return <OneLoad trip={trip} />;
}

/** One load with no consignment yet: today's form, which makes the consignment as it records the loading. */
function OneLoad({ trip }: { trip: Trip }) {
  const { data } = useApp();
  const may = useMay();
  const [manual, setManual] = useState(false);
  const load = trip.stops.find((s) => s.kind === "load");
  const docs = data.docs.filter((d) => d.tripId === trip.id && d.kind === "loading").slice().reverse();
  const open = docs.find((d) => d.status === "new");
  const ops = may("load.record");
  if (!trip.dispatchedAt)
    return (
      <Card>
        <Empty title={`Loading at ${placeName(data, load?.placeId)}`}>
          <span>Opens once the truck is dispatched.</span>
        </Empty>
      </Card>
    );
  return (
    <div className="stack">
      <Card
        title={placeName(data, load?.placeId)}
        aside={load?.arrivedAt ? <Status tone="ok">Arrived {stamp(load.arrivedAt)}</Status> : <Status tone="info">On the way</Status>}
      >
        {open ? (
          <div className="doc-review">
            <DocPhoto doc={open} />
            <div className="doc-review-form">
              <DocHeader doc={open} />
              {ops ? <MeasureForm key={open.id} trip={trip} doc={open} /> : <p className="muted">Operations is checking it.</p>}
            </div>
          </div>
        ) : manual && ops ? (
          <MeasureForm trip={trip} onDone={() => setManual(false)} />
        ) : (
          <div className="waiting">
            <Clock className="waiting-icon" size={18} aria-hidden />
            <div>
              <strong>{load?.arrivedAt ? "Waiting for the loading invoice" : `Arriving at ${placeName(data, load?.placeId)}`}</strong>
              <span className="muted">The driver sends a photo from the driver app, or you upload it here.</span>
            </div>
            {(ops || may("doc.send")) && (
              <div className="waiting-actions">
                <UploadDoc trip={trip} kind="loading" label="Upload the invoice" />
                {ops && (
                  <Button tone="quiet" onClick={() => setManual(true)}>
                    Type it without a photo
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </Card>
      {docs.filter((d) => d !== open && d.status !== "recorded").length > 0 && (
        <Card title="Earlier photos" tone="quiet">
          {docs
            .filter((d) => d !== open && d.status !== "recorded")
            .map((d) => (
              <div key={d.id} className="doc-line">
                <DocPhoto doc={d} size="sm" />
                <DocHeader doc={d} />
              </div>
            ))}
        </Card>
      )}
    </div>
  );
}

/* ================= Transit ================= */

function TransitPanel({ trip }: { trip: Trip }) {
  const tracking = useAreas()("tracking");
  const { data, run, setOverlay, me } = useApp();
  const may = useMay();
  const sim = useSim();
  const total = tripKm(trip);
  const at = trip.tracking?.km ?? 0;
  const cum = cumulativeKm(trip);
  const nextIndex = cum.findIndex((k, i) => i > 0 && !trip.stops[i].arrivedAt);
  const next = trip.stops[nextIndex];
  const remainingKm = next ? cum[nextIndex] - at : 0;
  const eta = next ? new Date(Date.now() + data.settings.clockOffsetMs + (remainingKm / (data.settings.averageSpeedKmh || 62)) * 36e5).toISOString() : undefined;
  const receipts = data.docs.filter((d) => d.tripId === trip.id && (d.kind === "expense" || d.kind === "fuel"));
  const running = sim.tripId === trip.id && sim.running;
  const ops = may("trip.arrive");
  // The stop with a pickup or drop still to record holds the truck; every stop up to it can be marked from the desk (#282).
  const holding = holdingStop(data, trip);
  const blocked = holding >= 0 && nextIndex > holding;
  const [busy, act] = useBusy();
  if (!trip.dispatchedAt)
    return (
      <Card>
        <Empty title="Not on the road yet" />
      </Card>
    );
  return (
    <div className="stack">
      <Card
        title="Live"
        aside={tracking ? (
          <Button size="sm" onClick={() => setOverlay({ tracking: trip.id })}>
            <MapPin /> Open map
          </Button>
        ) : undefined}
      >
        <div className="progress-line" aria-label={`${Math.round(at)} of ${Math.round(total)} km`}>
          <div className="progress-track">
            <motion.span className="progress-fill" animate={{ width: `${(at / Math.max(total, 1)) * 100}%` }} transition={{ type: "spring", stiffness: 90, damping: 20 }} />
            {cum.map((k, i) => (i > 0 && i < cum.length - 1 ? <i key={i} style={{ left: `${(k / Math.max(total, 1)) * 100}%` }} className={trip.stops[i].arrivedAt ? "hit" : ""} /> : null))}
          </div>
          <div className="progress-ends">
            <span>{placeName(data, trip.stops[0].placeId)}</span>
            <span>{placeName(data, trip.stops.at(-1)?.placeId)}</span>
          </div>
        </div>
        <div className="live-stats">
          <div>
            <span>Covered</span>
            <strong>{km(at)}</strong>
          </div>
          <div>
            <span>Speed</span>
            <strong>{activeTrip(trip) ? `${Math.round(trip.tracking?.speed ?? 0)} km/h` : "Parked"}</strong>
            {trip.tracking?.source === "simulator" && <span className="sim-tag">Simulated position</span>}
          </div>
          <div>
            <span>Next</span>
            <strong>{next ? placeName(data, next.placeId) : "Arrived"}</strong>
          </div>
          <div>
            <span>ETA</span>
            <strong>{eta && activeTrip(trip) ? `${day(eta)}, ${hm(eta)}` : "—"}</strong>
          </div>
          <div>
            <span>Fuel now, estimated</span>
            <strong>{L(fuelNow(data, trip))}</strong>
          </div>
        </div>
        {ops && activeTrip(trip) && (
          <div className="sim-row">
            {me.simulators && (
              <Button tone={running ? "secondary" : "primary"} onClick={() => (running ? sim.stop() : sim.start(trip.id))}>
                {running ? <Pause /> : <Play />} {running ? "Pause" : "Simulate drive"}
              </Button>
            )}
            {next && !running && !blocked && (
              <Button tone={me.simulators ? "quiet" : "secondary"} busy={busy} onClick={() => void act(() => run({ type: "trip.arrive", tripId: trip.id, stopId: next.id }, `Marked at ${placeName(data, next.placeId)}.`))}>
                Mark at {placeName(data, next.placeId)}
              </Button>
            )}
            {next && !running && blocked && !(sim.note && sim.tripId === trip.id) && <span className="muted">{nextStep(data, trip).waiting}. The truck goes on once that is recorded.</span>}
            {sim.note && sim.tripId === trip.id && <span className="muted">{sim.note}</span>}
          </div>
        )}
      </Card>
      <Card title="Stops">
        <StopsTimeline trip={trip} />
      </Card>
      {receipts.length > 0 && (
        <Card title="Receipts from the road">
          {receipts.map((d) => (
            <div key={d.id} className="doc-line">
              <DocPhoto doc={d} size="sm" />
              <div className="doc-line-text">
                <strong>{d.read?.amount ? cash(d.read.amount, d.read.currency ?? baseCurrencyCode()) : "Receipt"}</strong>
                <span className="muted">
                  {byId(data.categories, d.read?.categoryId)?.name} · {stamp(d.at)}
                </span>
              </div>
              <ReceiptStatus doc={d} />
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

function ReceiptStatus({ doc }: { doc: DriverDoc }) {
  const { data } = useApp();
  const expense = data.expenses.find((e) => e.docId === doc.id);
  if (doc.status === "returned") return <Status tone="bad">Returned</Status>;
  if (!expense) return <Status tone="wait">With Finance</Status>;
  return expense.status === "approved" ? <Status tone="ok">Approved</Status> : expense.status === "rejected" ? <Status tone="bad">Rejected</Status> : <Status tone="wait">With Finance</Status>;
}

/* ================= Offloading ================= */

function OffloadingPanel({ trip }: { trip: Trip }) {
  const { data } = useApp();
  // Drops on the trip's stops are recorded stop by stop (#135, design 3.11.5); the shortage card follows each consignment.
  if (tripCns(data.cns, trip.id).some((c) => c.legs.some((l) => l.kind === "drop"))) {
    return (
      <div className="stack">
        <StopWork trip={trip} kind="drop" />
        {(data.shortages ?? data.consignments).filter((c) => c.tripId === trip.id && c.shortage).map((c) => <ShortageCard key={c.id} consignment={c} />)}
      </div>
    );
  }
  return (
    <Card>
      <Empty title={`Offloading at ${placeName(data, trip.stops.find((s) => s.kind === "offload")?.placeId)}`}>
        <span>Opens after loading.</span>
      </Empty>
    </Card>
  );
}

export function ShortageCard({ consignment }: { consignment: Consignment }) {
  const { data, run } = useApp();
  const may = useMay();
  const s = consignment.shortage!;
  const fuel = s.unit === "L";
  // Which consignment, goods and drop it is for: a trip with three shows three of these (#102).
  const cn = data.cns.find((c) => c.id === consignment.id);
  const lastDrop = cn?.legs.filter((l) => l.kind === "drop" && l.placeId).at(-1);
  const named = [consignment.no, byId(data.products, consignment.productId)?.name, lastDrop?.placeId ? `to ${placeName(data, lastDrop.placeId)}` : consignment.consignee].filter(Boolean).join(" · ");
  // What the customer refused at a drop (#102): it arrived, so it isn't a transit loss, but it isn't delivered either.
  const refused = (cn?.legs ?? []).filter((l) => l.kind === "drop" && l.status === "done").flatMap((l) => l.actual ?? [])
    .reduce((sum, m) => sum + (m.accepted !== undefined && m.accepted < m.qty ? m.qty - m.accepted : 0), 0);
  const amount = (value: number) => inUnit(value, s.unit);
  const [note, setNote] = useState("");
  const [waiving, setWaiving] = useState(false);
  const finance = may("shortage.decide");
  // Charging needs the permission; waiving follows the shortage-waiver policy (the permission without one).
  const mayWaive = s.mayWaive ?? finance;
  // Short beyond the allowance with nothing to charge it at (#102): said, not shown as within the allowance.
  const unpriced = s.netShortL > 0 && !s.pricePerL;
  return (
    <Card
      title={`${fuel ? "Fuel reconciliation" : "Reconciliation"}${named ? ` · ${named}` : ""}`}
      tone={s.status === "pending" && (finance || mayWaive) ? "mine" : undefined}
      aside={
        s.status === "none" && unpriced ? (
          <Status tone="wait">No shortage price</Status>
        ) : s.status === "none" ? (
          <Status tone="ok">Within allowance</Status>
        ) : s.status === "pending" ? (
          <Status tone="wait">With Finance</Status>
        ) : s.status === "charged" ? (
          <Status tone="bad">Charged to driver</Status>
        ) : (
          <Status tone="mute">Waived</Status>
        )
      }
    >
      <table className="recon">
        <tbody>
          <tr>
            <td>{fuel ? "Loaded at 20 °C" : "Loaded"}</td>
            <td className="num">{amount(s.loaded20L)}</td>
          </tr>
          <tr>
            <td>{fuel ? "Delivered at 20 °C" : "Delivered"}</td>
            <td className="num">− {amount(s.delivered20L)}</td>
          </tr>
          <tr className="sub">
            <td>Transit loss</td>
            <td className="num">{amount(s.lossL)}</td>
          </tr>
          <tr>
            <td>Allowance {s.allowancePct}%</td>
            <td className="num">− {amount(s.allowanceL)}</td>
          </tr>
          <tr className="sub">
            <td>Net shortage</td>
            <td className="num">{amount(s.netShortL)}</td>
          </tr>
          {unpriced ? (
            <tr className="total">
              <td colSpan={2}>Nothing to charge: these goods have no shortage price. To charge a shortage like this, set one on the goods or in a shortage policy.</td>
            </tr>
          ) : (
            <tr className="total">
              <td>
                At {inBase(s.pricePerL)} per {fuel ? "litre" : s.unit}
              </td>
              <td className="num">{inBase(s.amountBase)}</td>
            </tr>
          )}
        </tbody>
      </table>
      {refused > 0 && (
        <p className="over-note">
          The customer refused {amount(refused)} at the drop. It arrived, so it isn't counted as a transit loss, and the customer isn't charged for it. What happens to it is decided under Offloading.
        </p>
      )}
      {s.status === "pending" && (finance || mayWaive) && (
        <div className="req-actions">
          {!waiving ? (
            <>
              {finance && (
                <Button tone="primary" onClick={() => run({ type: "shortage.decide", consignmentId: consignment.id, charge: true }, "Charged to the driver's account.")}>
                  Charge {inBase(s.amountBase)}
                </Button>
              )}
              {mayWaive && (
                <Button tone="quiet" onClick={() => setWaiving(true)}>
                  Waive
                </Button>
              )}
            </>
          ) : (
            <div className="inline-form">
              <input className="input" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why waive it?" />
              <Button disabled={!note.trim()} onClick={() => run({ type: "shortage.decide", consignmentId: consignment.id, charge: false, note }, "Shortage waived.")}>
                Waive
              </Button>
            </div>
          )}
        </div>
      )}
      {s.note && <p className="req-note">{s.note}</p>}
    </Card>
  );
}

/* ================= Close ================= */

function ClosePanel({ trip }: { trip: Trip }) {
  const { data, run } = useApp();
  const may = useMay();
  const truck = byId(data.trucks, trip.truckId)!;
  const estimate = Math.round(fuelNow(data, trip) / 5) * 5;
  // Typed from the gauge, never filled in with our own estimate, which would be recorded as if someone had read it (#209).
  const [closing, setClosing] = useState("");
  const cns = tripCns(data.cns, trip.id);
  const open = cns.filter((c) => c.legs.some((l) => l.status === "planned"));
  const undecided = cns.filter((c) => (c.refusals ?? []).some((r) => r.status === "to_decide"));
  const delivered = cns.length ? cns.some((c) => c.legs.some((l) => l.kind === "pickup" && l.status === "done")) && !open.length && !undecided.length : data.settings.freight.tripsWithoutCargo && Boolean(trip.dispatchedAt);
  const issued = data.requests.filter((r) => r.tripId === trip.id && r.kind === "fuel" && r.status === "issued").reduce((s, r) => s + r.amount, 0);
  const had = trip.openingFuelL + issued;
  const typed = closing !== "" && Number(closing) >= 0 ? Number(closing) : undefined;
  const used = typed === undefined ? undefined : had - typed;
  const tooMuch = typed !== undefined && truck.tankL > 0 && typed > truck.tankL;
  const ops = may("trip.end");
  const closingFields = usePlacement("trips", "close", trip.custom);
  const [busy, act] = useBusy();
  const against = (litres: number) => {
    const over = litres - trip.fuelBudgetL;
    return trip.fuelBudgetL > 0 ? <span className={over > 0 ? "bad" : "ok"}>{over === 0 ? "On budget" : `${L(Math.abs(over))} ${over > 0 ? "over" : "under"} budget`}</span> : "No budget set";
  };
  if (trip.endedAt) {
    const actual = tripFuelUsed(data, trip) ?? 0;
    const next = data.trips.find((t) => activeTrip(t) && t.truckId === trip.truckId && t.id !== trip.id);
    return (
      <Card title={trip.stopReason ? "Closed early" : `Ended at ${placeName(data, trip.stops.at(-1)?.placeId)}`} aside={<Status tone="ok">{stamp(trip.endedAt)}</Status>}>
        <Rows
          rows={[
            ["Distance", km(trip.stopReason ? trip.tracking?.km ?? 0 : tripKm(trip))],
            ["In the tank before fuelling", L(trip.openingFuelL)],
            ["Fuel issued", L(issued)],
            ["Fuel left", L(trip.closingFuelL)],
            ["Fuel used", actual > 0 ? `${L(actual)} · ${num((trip.stopReason ? trip.tracking?.km ?? 0 : tripKm(trip)) / actual, 2)} km/L` : L(actual)],
            ["Against budget", against(actual)],
            ["Truck", next ? `${truck.plate} is on ${next.no}` : `${truck.plate} is free at ${placeName(data, truck.placeId)}`],
          ]}
        />
      </Card>
    );
  }
  if (!delivered)
    return (
      <Card>
        <Empty title={`Close the ${wl(data, "trip")} after delivery`}>
          {trip.dispatchedAt && open.length > 0 && <span>Still to record: {open.map((c) => c.number).join(", ")}.</span>}
          {undecided.length > 0 && <span>Say what happens to what was refused on {undecided.map((c) => c.number).join(", ")} first, under Offloading.</span>}
        </Empty>
      </Card>
    );
  return (
    <Card title={`End at ${placeName(data, trip.stops.at(-1)?.placeId)}`} tone={ops ? "mine" : undefined}>
      <div className="close-grid">
        <Field label="Fuel left in the tank" hint={tooMuch ? <span className="bad">The tank holds {L(truck.tankL)}.</span> : `Read it off the gauge.${estimate > 0 ? ` From ${km(tripKm(trip))} driven we would expect about ${L(estimate)}.` : ""}`}>
          <span className="suffix">
            <input type="number" min={0} inputMode="numeric" value={closing} onChange={(e) => setClosing(e.target.value)} disabled={!ops} />
            <span>L</span>
          </span>
        </Field>
        <div className="fuel-check">
          <Rows
            rows={[
              ["In the tank before fuelling, and issued", L(had)],
              ["Used", used === undefined ? "—" : L(used)],
              ["Budget", used === undefined ? L(trip.fuelBudgetL) : <>{L(trip.fuelBudgetL)} · {against(used)}</>],
            ]}
          />
        </div>
      </div>
      {used !== undefined && used < 0 && !tooMuch && <p className="over-note">That is more than was in the tank and issued. Check the figure, or record the fuel bought on the road first.</p>}
      {ops && closingFields.block}
      {ops && (
        <div className="measure-actions">
          {typed === undefined && <span className="muted measure-missing">Enter the fuel left in the tank.</span>}
          <Button tone="primary" size="lg" busy={busy} disabled={typed === undefined || tooMuch || !closingFields.ready} onClick={() => void act(() => run({ type: "trip.end", custom: closingFields.custom, tripId: trip.id, closingFuelL: typed! }, `${w(data, "trip")} ended at ${placeName(data, trip.stops.at(-1)?.placeId)}.`))}>
            <Check /> End {wl(data, "trip")} and free the {wl(data, "truck")}
          </Button>
        </div>
      )}
    </Card>
  );
}

/* ================= Settlement ================= */

/** A line that adds to or takes from what the driver holds. */
const signed = (value: number) => (value < 0 ? `− ${inBase(-value)}` : value > 0 ? `+ ${inBase(value)}` : inBase(0));

function SettlePanel({ trip }: { trip: Trip }) {
  const { data, run, nav } = useApp();
  const may = useMay();
  const driver = byId(data.drivers, trip.driverId);
  const settlement = byId(data.settlements, trip.settlementId);
  const advances = data.requests.filter((r) => r.tripId === trip.id && r.kind === "cash" && r.status === "issued");
  const expenses = data.expenses.filter((e) => e.tripId === trip.id);
  const receipts = data.docs.filter((d) => d.tripId === trip.id && (d.kind === "expense" || d.kind === "fuel") && d.status === "new");
  // Charged shortages on every consignment of the trip, one load or several (#283), as the posted statement counts them.
  const shortage = (data.shortages ?? data.consignments).filter((c) => c.tripId === trip.id && c.shortage?.status === "charged");
  const adv = advances.reduce((s, r) => s + toBase(data, r.amount, r.currency, r.fxAtIssue), 0);
  const exp = expenses.filter((e) => e.status === "approved").reduce((s, e) => s + e.amountBase, 0);
  const sh = shortage.reduce((s, c) => s + c.shortage!.amountBase, 0);
  const finance = may("settlement.post");
  const statement = settledCash(data, trip);
  const first = driver?.name.split(" ")[0] ?? w(data, "driver");
  return (
    <div className="stack">
      <Card title="This trip's cash" aside={settlement ? <Status tone="ok">Settled in {settlement.no}</Status> : trip.endedAt ? <Status tone="wait">Next statement</Status> : undefined}>
        <table className="recon">
          <tbody>
            <tr>
              <td>Advances paid</td>
              <td className="num">{inBase(adv)}</td>
            </tr>
            <tr>
              <td>Approved expenses</td>
              <td className="num">− {inBase(exp)}</td>
            </tr>
            {sh > 0 && (
              <tr>
                <td>Fuel shortage charged</td>
                <td className="num">+ {inBase(sh)}</td>
              </tr>
            )}
            {statement ? (
              <>
                {statement.charged !== sh && (
                  <tr>
                    <td>Other charges to {first}</td>
                    <td className="num">+ {inBase(statement.charged - sh)}</td>
                  </tr>
                )}
                <tr className="sub">
                  <td>To settle from this {wl(data, "trip")}</td>
                  <td className="num">{inBase(statement.thisTrip)}</td>
                </tr>
                {statement.opening !== 0 && (
                  <tr>
                    <td>Brought forward{statement.opening < 0 ? `, owed to ${first}` : ""}</td>
                    <td className="num">{signed(statement.opening)}</td>
                  </tr>
                )}
                {statement.otherTrips !== 0 && (
                  <tr>
                    <td>Other {wl(data, "trip", true)} in {statement.no}</td>
                    <td className="num">{signed(statement.otherTrips)}</td>
                  </tr>
                )}
                {statement.typed !== 0 && (
                  <tr>
                    <td>Allowances and deductions in {statement.no}</td>
                    <td className="num">{signed(statement.typed)}</td>
                  </tr>
                )}
                <tr>
                  <td>{statement.returned >= 0 ? `Returned by ${first}` : `Paid to ${first}`}</td>
                  <td className="num">{signed(-statement.returned)}</td>
                </tr>
                <tr className="total">
                  <td>{statement.closing > 0 ? `${first} still holds` : statement.closing < 0 ? `Company owes ${first}` : "Carried forward"}</td>
                  <td className="num">{inBase(Math.abs(statement.closing))}</td>
                </tr>
              </>
            ) : (
              <tr className="total">
                <td>{adv - exp + sh >= 0 ? `Left with ${first}` : `Company owes ${first}`} from this {wl(data, "trip")}</td>
                <td className="num">{inBase(Math.abs(adv - exp + sh))}</td>
              </tr>
            )}
          </tbody>
        </table>
        {driver && (
          <div className="settle-foot">
            <span className="muted">
              {driver.name}'s whole account now: <b className="num">{inBase(driverBalance(data, driver.id))}</b>
            </span>
            {finance && trip.endedAt && !settlement && (
              <Button tone="primary" onClick={() => nav({ view: "settle", driverId: driver.id })}>
                Open statement <ArrowRight />
              </Button>
            )}
            {!finance && may("settlement.request") && trip.endedAt && !settlement && (
              <Button disabled={Boolean(driver.settleRequestedAt)} onClick={() => run({ type: "settlement.request", driverId: driver.id }, "Finance is asked.")}>
                {driver.settleRequestedAt ? "Finance asked" : "Ask Finance to settle"}
              </Button>
            )}
            {settlement && (
              <Button onClick={() => nav({ view: "statement", driverId: driver.id })}>View statement</Button>
            )}
          </div>
        )}
      </Card>
      {(expenses.length > 0 || receipts.length > 0) && (
        <Card title="Expenses">
          {receipts.map((d) => (
            <ReceiptReview key={d.id} doc={d} />
          ))}
          {expenses.map((e) => (
            <div key={e.id} className="doc-line">
              {e.docId && byId(data.docs, e.docId) ? <DocPhoto doc={byId(data.docs, e.docId)!} size="sm" /> : <span className="doc-photo doc-photo-sm blank" />}
              <div className="doc-line-text">
                <strong>
                  {byId(data.categories, e.categoryId)?.name} · <span className="num">{cash(e.amount, e.currency)}</span>
                </strong>
                <span className="muted">
                  <span className="mono">{e.no}</span> · {stamp(e.at)}
                  {e.movedUpFrom ? ` · ${e.movedUpFrom} did not decide in time` : ""}
                </span>
              </div>
              {e.status === "pending" && e.mayDecide ? (
                <ExpenseDecision expense={e} />
              ) : (
                <Status tone={e.status === "approved" ? "ok" : e.status === "rejected" ? "bad" : "wait"}>{e.status === "approved" ? "Approved" : e.status === "rejected" ? "Rejected" : "With Finance"}</Status>
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

export function ReceiptReview({ doc }: { doc: DriverDoc }) {
  const { data, run, me } = useApp();
  const may = useMay();
  const read = doc.read ?? {};
  const [categoryId, setCategoryId] = useState(read.categoryId ?? data.categories[0]?.id ?? "");
  const [amount, setAmount] = useState(String(read.amount ?? ""));
  const [currency, setCurrency] = useState<Currency>(read.currency ?? ((data.baseCurrency?.code ?? "") as Currency));
  const finance = may("expense.record");
  // Recording approves it too for someone who approves expenses; otherwise it waits for whoever does.
  const approves = can(me, "expense-approvals", "create");
  const company = usePlacement("expenses", approves ? "approve" : "submit", undefined, approves ? ["submit"] : []);
  const driver = byId(data.drivers, doc.driverId);
  return (
    <div className="receipt-review">
      <DocPhoto doc={doc} />
      <div className="receipt-form">
        <div className="doc-head">
          <strong>{driver?.name}</strong>
          <span className="muted">
            {byId(data.trips, doc.tripId)?.no ?? "No trip"} · {stamp(doc.at)} · read from photo
          </span>
        </div>
        <div className="grid-3">
          <Field label="Type">
            <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} disabled={!finance}>
              {data.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Amount">
            <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={!finance} />
          </Field>
          <Field label="Currency">
            <select value={currency} onChange={(e) => setCurrency(e.target.value as Currency)} disabled={!finance}>
              {(data.currencies ?? []).map((c) => <option key={c.id}>{c.code}</option>)}
            </select>
          </Field>
        </div>
        {finance && company.block}
        {finance ? (
          <div className="row-buttons">
            <ReturnDoc doc={doc} />
            <Button
              tone="primary"
              disabled={!(Number(amount) > 0) || !company.ready}
              onClick={() =>
                run(
                  { type: "expense.record", custom: company.custom, driverId: doc.driverId, tripId: doc.tripId, categoryId, amount: Number(amount), currency, receiptNo: read.docNo, docId: doc.id },
                  approves ? "Approved. It's off the driver's balance." : "Recorded. It waits for approval.",
                )
              }
            >
              <Check /> {approves ? "Approve" : "Record"} {Number(amount) > 0 ? cash(Number(amount), currency) : ""}
            </Button>
          </div>
        ) : (
          <Status tone="wait">With Finance</Status>
        )}
      </div>
    </div>
  );
}

export type { AppData };
