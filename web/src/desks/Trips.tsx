import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { useAreas } from "../api/areas";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowLeft,
  Bell,
  Check,
  FileText,
  MapPinned,
  Navigation,
  Plus,
  Search,
  Truck as TruckIcon,
  XCircle,
  UserRoundCog,
} from "lucide-react";
import { useApp } from "../store";
import { can, useMay } from "../api/session";
import { useMine } from "./mine";
import { byId, tripKm } from "../domain/calc";
import { activeTrip, onWhatsApp, placeName, routeLabel } from "../domain/helpers";
import { ACTOR_NAME, nextStep, stageIndex, stageTimes, visibleStages, waitingFor } from "../domain/turn";
import { isLoaded, onBoard, tripCns } from "../consignments/model";
import { TripConsignments } from "../consignments/TripConsignments";
import { ProfitLine, ProfitPanel } from "../consignments/ProfitPanel";
import type { Move, NextStep, StageId } from "../domain/turn";
import type { Action, Desk, Trip } from "../domain/types";
import { Avatar, Button, Empty, Field, Modal, Segmented } from "../ui/kit";
import { ago, day, hm, inBase, km, L, stamp } from "../ui/format";
import { useBusy } from "./useBusy";
import { CantDeliver, UndeliveredNote } from "./CantDeliver";
import { NewTrip } from "./NewTrip";
import { usePlacement } from "./usePlacement";
import { DriverMessages, StagePanel } from "./stages";
import { TripAside } from "./TripAside";
import { FirstTripSteps, OlderRecords, useFirstTrip } from "./firstTrip";
import { w, wl } from "../domain/words";

type Filter = "mine" | "active" | "closed";

/** A company with no trips yet (#116): what's missing first, or the way to start one. */
function NoTripsYet({ onNew }: { onNew?: () => void }) {
  const { data } = useApp();
  const readiness = useFirstTrip();
  if (readiness.data && !readiness.data.ready) return <FirstTripSteps intro={`add what a ${wl(data, "trip")} needs first.`} />;
  return onNew ? <Button tone="primary" onClick={onNew}>Start the first {wl(data, "trip")}</Button> : null;
}

export function TripsPage({
  tripId,
  stage,
  onSelect,
}: {
  tripId?: string;
  stage?: string;
  onSelect: (tripId: string | undefined, stage?: string) => void;
}) {
  const { data, role } = useApp();
  const may = useMay();
  const mineFor = useMine();
  const messages = useMessageTrips();
  const needsMe = (trip: Trip, step: NextStep) => activeOrUnsettled(trip) && (mineFor(trip, step) || messages.has(trip.id));
  const inTab = (tab: Filter, trip: Trip) => (tab === "closed" ? !activeOrUnsettled(trip) : activeOrUnsettled(trip) && (tab === "active" || needsMe(trip, nextStep(data, trip))));
  const selected = byId(data.trips, tripId);
  // The list opens on the tab that holds the open trip, so the two sides never disagree (#336).
  const tabFor = (trip: Trip | undefined, now: Filter): Filter => (!trip || inTab(now, trip) ? now : activeOrUnsettled(trip) ? "active" : "closed");
  const [filter, setFilter] = useState<Filter>(() => tabFor(selected, role === "owner" ? "active" : "mine"));
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const rows = useMemo(
    () =>
      data.trips
        .map((trip) => ({ trip, step: nextStep(data, trip) }))
        .sort((a, b) => b.trip.createdAt.localeCompare(a.trip.createdAt)),
    [data],
  );
  const counts = {
    mine: rows.filter((r) => needsMe(r.trip, r.step)).length,
    active: rows.filter((r) => activeOrUnsettled(r.trip)).length,
    closed: rows.filter((r) => !activeOrUnsettled(r.trip)).length,
  };
  const q = query.trim().toLowerCase();
  const matches = ({ trip }: (typeof rows)[number]) => {
    if (!q) return true;
    const truck = byId(data.trucks, trip.truckId);
    const driver = byId(data.drivers, trip.driverId);
    return [trip.no, truck?.plate, driver?.name, byId(data.customers, trip.customerId)?.name, routeLabel(data, trip)]
      .join(" ")
      .toLowerCase()
      .includes(q);
  };
  // A trip that leaves this tab while it is open (it was cancelled, or is someone else's turn now) stays in the list
  // until they move on, so the trip on the right is always the one marked on the left.
  const shown = rows.filter((r) => ((filter === "mine" ? needsMe(r.trip, r.step) : inTab(filter, r.trip)) || r.trip.id === selected?.id) && matches(r));
  const elsewhere = q && !shown.length ? rows.filter(matches) : [];
  // Opened from somewhere else (a message, the overview): the list goes to the tab that has it.
  const opened = useRef(tripId);
  useEffect(() => {
    if (tripId === opened.current) return;
    opened.current = tripId;
    if (selected) setFilter((now) => tabFor(selected, now));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId]);
  const pickTab = (tab: Filter) => {
    setFilter(tab);
    if (selected && !inTab(tab, selected)) onSelect(undefined);
  };
  useEffect(() => {
    if (!selected && shown[0] && window.innerWidth >= 1280) onSelect(shown[0].trip.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, shown[0]?.trip.id]);

  return (
    <div className={`trips ${selected ? "has-selection" : ""}`}>
      <section className="trip-list-pane">
        <div className="trip-list-tools">
          <Segmented<Filter>
            label="Filter trips"
            value={filter}
            onChange={pickTab}
            options={[
              { value: "mine", label: role === "owner" ? "Mine" : "Needs me", count: counts.mine },
              { value: "active", label: "Active", count: counts.active },
              { value: "closed", label: "Closed" },
            ]}
          />
          <div className="search">
            <Search size={16} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`${w(data, "truck")}, ${wl(data, "driver")}, ${wl(data, "trip")}, ${wl(data, "customer")}`} aria-label={`Search ${wl(data, "trip", true)}`} />
          </div>
          {may("trip.create") && (
            <Button tone="primary" onClick={() => setCreating(true)} className="new-trip-btn">
              <Plus /> New {wl(data, "trip")}
            </Button>
          )}
        </div>
        <div className="trip-list" role="list">
          {shown.map(({ trip, step }) => (
            <TripRow key={trip.id} trip={trip} step={step} selected={trip.id === selected?.id} onClick={() => onSelect(trip.id)} />
          ))}
          {!shown.length && (
            <Empty title={q ? `No ${wl(data, "trip", true)} match "${query.trim()}" here` : filter === "mine" ? "Nothing waiting on you" : `No ${wl(data, "trip", true)} here`}>
              {!data.trips.length && !data.history?.older ? <NoTripsYet onNew={may("trip.create") ? () => setCreating(true) : undefined} />
                : elsewhere.length ? <button className="link-btn" onClick={() => pickTab(activeOrUnsettled(elsewhere[0]!.trip) ? "active" : "closed")}>{elsewhere.length} found under {activeOrUnsettled(elsewhere[0]!.trip) ? "Active" : "Closed"}</button>
                : filter === "mine" && !q && <button className="link-btn" onClick={() => pickTab("active")}>See active {wl(data, "trip", true)}</button>}
            </Empty>
          )}
          {filter === "closed" && <OlderRecords what={`closed ${wl(data, "trip", true)}`} />}
        </div>
      </section>
      <section className="trip-detail-pane">
        <AnimatePresence mode="wait">
          {selected ? (
            <motion.div
              key={selected.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
            >
              <TripView trip={selected} stage={stage as StageId | undefined} onStage={(s) => onSelect(selected.id, s)} onBack={() => onSelect(undefined)} />
            </motion.div>
          ) : (
            <div className="trip-none">
              <Empty title={shown.length ? `Pick a ${wl(data, "trip")}` : `No ${wl(data, "trip")} to show`} />
            </div>
          )}
        </AnimatePresence>
      </section>
      <NewTrip open={creating} onClose={() => setCreating(false)} onCreated={(id) => onSelect(id, "funding")} />
    </div>
  );
}

const activeOrUnsettled = (trip: Trip) => !trip.cancelledAt && !trip.settlementId;

/** Trips with a message or photo from the driver waiting for this person to deal with it. */
export function useMessageTrips() {
  const { data } = useApp();
  const may = useMay();
  if (!may("doc.done")) return new Set<string>();
  return new Set(data.docs.filter((d) => d.kind === "other" && d.status === "new" && d.tripId).map((d) => d.tripId!));
}

function TripRow({ trip, step, selected, onClick }: { trip: Trip; step: NextStep; selected: boolean; onClick: () => void }) {
  const { data, me } = useApp();
  // Company → Freight, "Revenue and profit on the trips list", for people who may see profit (#296).
  const money = data.settings.freight.showProfitOnTripList && can(me, "trip-profit", "sensitive") && !trip.cancelledAt ? trip.profit : undefined;
  const message = useMessageTrips().has(trip.id);
  const truck = byId(data.trucks, trip.truckId);
  const driver = byId(data.drivers, trip.driverId);
  const current = stageIndex(step.stage, data);
  return (
    <button role="listitem" className={`trip-row ${selected ? "on" : ""}`} onClick={onClick}>
      <div className="trip-row-top">
        <span className="plate">{truck?.plate}</span>
        <Turn trip={trip} step={step} compact />
      </div>
      {message && <div className="trip-row-message">Message from the driver</div>}
      <div className="trip-row-route">{trip.stops.length ? routeLabel(data, trip) : "Route not set"}</div>
      <div className="trip-row-foot">
        <span className="trip-row-bar" aria-hidden>
          {visibleStages(data).map((s, i) => (
            <i key={s.id} className={i < current || step.actor === "done" ? "done" : i === current ? "now" : ""} />
          ))}
        </span>
        <span className="muted">{driver?.name ?? "No driver"}</span>
      </div>
      {money && (
        <div className="trip-row-money">
          <span>Revenue <b>{inBase(money.revenueBase)}</b></span>
          <span>Profit <b className={money.profitBase < 0 ? "profit-loss" : ""}>{inBase(money.profitBase)}</b></span>
          {money.status !== "final" && <span className="muted">so far</span>}
        </div>
      )}
    </button>
  );
}

export function Turn({ trip, step, compact }: { trip: Trip; step: NextStep; compact?: boolean }) {
  const { data } = useApp();
  const mine = useMine()(trip, step);
  if (step.actor === "done")
    return (
      <span className="turn turn-done">
        <Check size={13} /> {step.title}
      </span>
    );
  if (step.actor === "road")
    return (
      <span className="turn turn-road">
        {trip.waiting ? compact ? "Next for this truck" : step.title : <><Navigation size={12} /> {compact ? "On the road" : step.title}</>}
      </span>
    );
  if (mine)
    return <span className="turn turn-you">{compact ? "Your turn" : step.title}</span>;
  return (
    <span className={`turn turn-${step.actor}`}>
      {ACTOR_NAME[step.actor]}
      {!compact && step.since ? ` · ${ago(data, step.since)}` : ""}
    </span>
  );
}

function TripView({
  trip,
  stage,
  onStage,
  onBack,
}: {
  trip: Trip;
  stage?: StageId;
  onStage: (stage: StageId) => void;
  onBack: () => void;
}) {
  const { data, role, setOverlay, me } = useApp();
  const may = useMay();
  const step = nextStep(data, trip);
  const truck = byId(data.trucks, trip.truckId)!;
  const trailer = byId(data.trailers, trip.trailerId);
  const driver = byId(data.drivers, trip.driverId);
  const customer = byId(data.customers, trip.customerId);
  const nomination = byId(data.nominations, trip.nominationId);
  const product = byId(data.products, trip.productId);
  const selectedStage = stage ?? step.stage;
  const panelRef = useRef<HTMLDivElement>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [driverOpen, setDriverOpen] = useState(false);
  const [cantDeliverOpen, setCantDeliverOpen] = useState(false);
  // Opening a trip lands on Stages, as before; Consignments is beside it (design 3.11.2).
  const [view, setView] = useState<"stages" | "consignments" | "money">("stages");
  // The Money tab is the trip's revenue and profit, for people who may see profit (design 3.11.8).
  const seesProfit = can(me, "trip-profit", "sensitive");
  const cns = tripCns(data.cns, trip.id);
  // On the truck and not delivered, and nothing already waiting for the owner.
  const carrying = activeTrip(trip) && cns.some(onBoard);
  const writeOffWaits = data.consignments.some((c) => c.tripId === trip.id && c.writeOff?.status === "pending");
  const route = byId(data.routes, trip.routeId);
  const mayCantDeliver = carrying && !writeOffWaits && data.settings.loadedTripOutcomes.length > 0 && may("trip.undelivered")
    && me.roles.some((r) => ["owner", "admin", ...data.settings.loadedTripRoles].includes(r));
  const focus = (s: StageId) => {
    onStage(s);
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  return (
    <article className="trip-view">
      <button className="back-link" onClick={onBack}>
        <ArrowLeft size={16} /> Trips
      </button>
      <header className="trip-head">
        <div className="trip-head-main">
          <h2>{trip.stops.length ? routeLabel(data, trip) : `New ${wl(data, "trip")}`}</h2>
          <div className="trip-head-meta">
            <span className="mono">{trip.no}</span>
            <span>{customer?.name}</span>
            {route && route.name !== routeLabel(data, trip) && <span>Route: {route.name}</span>}
            {nomination && <span>{nomination.no}</span>}
          </div>
          <div className="trip-chips">
            <span className="chip">
              <TruckIcon size={15} /> <b>{truck.plate}</b>
              {trailer && <span className="muted">+ {trailer.plate}</span>}
            </span>
            {driver && (
              <span className="chip">
                <Avatar name={driver.name} size={20} /> {driver.name}
              </span>
            )}
            {product && <span className="chip">{product.name}</span>}
            {trip.stops.length > 0 && <span className="chip muted">{km(tripKm(trip))}</span>}
          </div>
        </div>
        <div className="trip-head-actions">
          <Button onClick={() => setOverlay({ document: { kind: "trip-sheet", id: trip.id } })}>
            <FileText /> {w(data, "tripSheet")}
          </Button>
          {trip.dispatchedAt && !trip.endedAt && data.settings.stopBeforeLoading && !cns.some(isLoaded) && may("trip.stop") && (
            <button className="icon-btn with-label" onClick={() => setStopOpen(true)}>
              <XCircle size={18} />
              <span>Stop {wl(data, "trip")}</span>
            </button>
          )}
          {trip.dispatchedAt && !trip.endedAt && !trip.cancelledAt && may("trip.update") && (
            <button className="icon-btn with-label" onClick={() => setDriverOpen(true)}>
              <UserRoundCog size={18} />
              <span>Change {wl(data, "driver")}</span>
            </button>
          )}
          {mayCantDeliver && (
            <button className="icon-btn with-label" onClick={() => setCantDeliverOpen(true)}>
              <XCircle size={18} />
              <span>Can't deliver</span>
            </button>
          )}
          {!trip.dispatchedAt && !trip.cancelledAt && !carrying && may("trip.cancel") && (
            <button className="icon-btn with-label" onClick={() => setCancelOpen(true)}>
              <XCircle size={18} />
              <span>Cancel {wl(data, "trip")}</span>
            </button>
          )}
        </div>
      </header>

      {seesProfit && <ProfitLine trip={trip} onOpen={() => setView("money")} />}
      <div className="seg-tabs trip-tabs" role="tablist" aria-label={`${w(data, "trip")} views`}>
        <button role="tab" aria-selected={view === "stages"} className={view === "stages" ? "on" : ""} onClick={() => setView("stages")}>Stages</button>
        <button role="tab" aria-selected={view === "consignments"} className={view === "consignments" ? "on" : ""} onClick={() => setView("consignments")}>
          {w(data, "consignment", true)}{cns.length ? <span className="muted"> {cns.length}</span> : null}
        </button>
        {seesProfit && <button role="tab" aria-selected={view === "money"} className={view === "money" ? "on" : ""} onClick={() => setView("money")}>Money</button>}
      </div>
      {view === "consignments" ? (
        <TripConsignments trip={trip} />
      ) : view === "money" && seesProfit ? (
        <ProfitPanel trip={trip} />
      ) : (
        <>
          <Stepper trip={trip} step={step} selected={selectedStage} onSelect={onStage} />
          <NextStepBar trip={trip} step={step} onGo={focus} viewing={selectedStage} />
          {trip.stopReason && !trip.undelivered && <p className="drawer-note">Stopped before loading: {trip.stopReason}</p>}
          <HeldAtStop trip={trip} onOpen={focus} />
          <UndeliveredNote trip={trip} />

          <div className="trip-body">
            <div className="trip-main" ref={panelRef}>
              <DriverMessages trip={trip} />
              <StagePanel trip={trip} stage={selectedStage} step={step} />
            </div>
            <TripAside trip={trip} />
          </div>
        </>
      )}
      <CancelTrip trip={trip} open={cancelOpen} onClose={() => setCancelOpen(false)} />
      {stopOpen && <StopTrip trip={trip} onClose={() => setStopOpen(false)} />}
      {driverOpen && <ChangeDriver trip={trip} onClose={() => setDriverOpen(false)} />}
      {cantDeliverOpen && <CantDeliver trip={trip} onClose={() => setCantDeliverOpen(false)} />}
    </article>
  );
}

function Stepper({
  trip,
  step,
  selected,
  onSelect,
}: {
  trip: Trip;
  step: NextStep;
  selected: StageId;
  onSelect: (stage: StageId) => void;
}) {
  const { data } = useApp();
  const mine = useMine()(trip, step);
  const times = stageTimes(data, trip);
  const stages = visibleStages(data);
  const current = step.actor === "done" ? stages.length : stageIndex(step.stage, data);
  return (
    <ol className="stepper" aria-label="Trip stages">
      {stages.map((s, i) => {
        const state = i < current ? "done" : i === current ? (mine ? "mine" : "now") : "next";
        return (
          <li key={s.id} className={`step step-${state} ${selected === s.id ? "selected" : ""}`}>
            <button onClick={() => onSelect(s.id)} aria-current={selected === s.id ? "step" : undefined}>
              <span className="step-dot">{state === "done" ? <Check size={12} strokeWidth={3} /> : null}</span>
              <span className="step-label">{s.label}</span>
              <span className="step-time">{times[s.id] ? day(times[s.id]) : state === "now" || state === "mine" ? "Now" : ""}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function NextStepBar({ trip, step, onGo, viewing }: { trip: Trip; step: NextStep; onGo: (stage: StageId) => void; viewing: StageId }) {
  const leaving = usePlacement("trips", "dispatch", trip.custom, ["create"]);
  const tracking = useAreas()("tracking");
  const { data, run, setOverlay } = useApp();
  const may = useMay();
  const mine = useMine()(trip, step);
  const actor = step.actor;
  const inline = mine && step.move === "dispatch";
  const target: StageId = step.move === "settle" || step.move === "expenses" ? "settle" : step.stage;
  const showGo = mine && (inline || viewing !== target);
  // The driver sends the paper, but whoever may record it can also type it in: nobody has to wait for a photo.
  const mayType = actor === "driver" && activeTrip(trip) && may(step.stage === "loading" ? "load.record" : "delivery.record") && viewing !== step.stage;
  const [busy, act] = useBusy();
  const verb: Partial<Record<NextStep["move"], string>> = {
    plan: "Open the plan",
    request: "Open funding",
    approve: "Open funding",
    "owner-approve": "Open funding",
    issue: "Open funding",
    dispatch: "Dispatch",
    "confirm-load": "Open loading",
    "confirm-delivery": "Open offloading",
    "place-drop": "Open offloading",
    refusal: "Open offloading",
    shortage: "Open offloading",
    end: "Open close",
    expenses: "Open settlement",
    settle: "Open settlement",
  };
  const go = () => {
    if (step.move === "dispatch") void act(() => run({ type: "trip.dispatch", tripId: trip.id, custom: leaving.custom }, `${byId(data.trucks, trip.truckId)?.plate} is on its way.`));
    else onGo(target);
  };
  const canRemind =
    !mine && may("trip.remind") && (actor === "finance" || actor === "owner" || actor === "driver");
  return (
    <section className={`next next-${mine ? "mine" : actor}`} aria-live="polite">
      <div className="next-who">
        {actor === "done" ? (
          <span className="next-icon done"><Check size={18} /></span>
        ) : actor === "road" ? (
          <span className="next-icon road"><Navigation size={17} /></span>
        ) : (
          <Avatar
            name={actor === "driver" ? byId(data.drivers, trip.driverId)?.name ?? "Driver" : data.settings.people[actor as Desk]}
            tone={mine ? "brass" : actor === "driver" ? "sky" : "pine"}
            size={38}
          />
        )}
      </div>
      <div className="next-text">
        <strong>{mine || actor === "done" || actor === "road" ? step.title : step.waiting}</strong>
        <span className="next-label">
          {mine ? "Your turn" : actor === "done" ? "Complete" : actor === "road" ? (trip.waiting ? "Next for this truck" : "On the road") : waitingFor(data, actor)}
          {step.since && actor !== "done" && <span className="muted"> · {ago(data, step.since)}</span>}
        </span>
        {step.detail && <span className="next-detail">{step.detail}</span>}
        {step.move === "dispatch" && leaving.block}
      </div>
      <div className="next-actions">
        {showGo && verb[step.move] && (
          <Button tone={inline ? "brass" : "secondary"} size="lg" busy={busy} disabled={step.move === "dispatch" && !leaving.ready} onClick={go}>
            {verb[step.move]}
          </Button>
        )}
        {actor === "road" && tracking && trip.dispatchedAt && (
          <Button size="lg" onClick={() => setOverlay({ tracking: trip.id })}>
            <MapPinned /> Track
          </Button>
        )}
        {mayType && (
          <Button size="lg" onClick={() => onGo(step.stage)}>{step.stage === "loading" ? "Record the loading" : "Record the delivery"}</Button>
        )}
        {canRemind && (
          <Button size="lg" busy={busy} onClick={() => void act(() => run({ type: "trip.remind", tripId: trip.id }, actor === "driver" ? `Reminder written to the driver. ${onWhatsApp(data, "It went out on WhatsApp.")}` : `${ACTOR_NAME[actor]} is reminded.`))}>
            <Bell /> Remind
          </Button>
        )}
        {actor === "done" && (
          <Button size="lg" onClick={() => setOverlay({ document: { kind: "trip-sheet", id: trip.id } })}>
            <FileText /> {w(data, "tripSheet")}
          </Button>
        )}
      </div>
    </section>
  );
}

/**
 * What holds the truck when the next step can't say it: everything is recorded at a stop, but a paper or a rate the
 * company asks for before leaving is missing. The office sees why the next arrival is refused, and where to fix it.
 */
function HeldAtStop({ trip, onOpen }: { trip: Trip; onOpen: (stage: StageId) => void }) {
  const { data } = useApp();
  const on = Boolean(trip.dispatchedAt) && activeTrip(trip);
  const gate = useQuery({
    queryKey: ["trip-gate", trip.id, tripCns(data.cns, trip.id).map((c) => c.version).join()], enabled: on,
    queryFn: () => api<{ gate: { index: number; reason: string; why: string } | null }>(`/trips/${trip.id}/gate`).catch(() => null),
  });
  const held = on ? gate.data?.gate : undefined;
  if (!held || (held.why !== "document" && held.why !== "rate")) return null;
  const stop = trip.stops[held.index];
  const stage: StageId = stop?.kind === "offload" ? "offloading" : "loading";
  return (
    <p className="drawer-note held-note">
      <span>The truck can't go on from {placeName(data, stop?.placeId)} yet: {held.reason}</span>
      {held.why === "document" && <button className="link-btn" onClick={() => onOpen(stage)}>Open {stage}</button>}
    </p>
  );
}

/** A relief driver takes over on the road (#102). The trip and its cash are theirs from now; both drivers are told. */
function ChangeDriver({ trip, onClose }: { trip: Trip; onClose: () => void }) {
  const { data, run } = useApp();
  const taken = new Set(data.trips.filter((t) => activeTrip(t) && t.id !== trip.id).map((t) => t.driverId));
  const [driverId, setDriverId] = useState("");
  const [reason, setReason] = useState("");
  const current = byId(data.drivers, trip.driverId);
  const [busy, act] = useBusy();
  return (
    <Modal open title={`Change the ${wl(data, "driver")} of ${trip.no}`} onClose={onClose}
      footer={<><Button tone="quiet" onClick={onClose}>Cancel</Button><Button tone="primary" busy={busy} disabled={!driverId || !reason.trim()} onClick={() => void act(async () => (await run({ type: "trip.driver", tripId: trip.id, driverId, reason: reason.trim() }, `Driver changed. ${onWhatsApp(data, "Both drivers are told on WhatsApp.")}`)) && onClose())}>Change {wl(data, "driver")}</Button></>}>
      <div className="form-stack">
        <p className="muted">{current?.name ?? "The driver"} hands over the truck. The new driver takes the trip and its cash from now. If {current?.name.split(" ")[0] ?? "the first driver"} keeps any cash, Finance adds it as a line on the next settlement.</p>
        <Field label={`New ${wl(data, "driver")}`}>
          <select value={driverId} onChange={(e) => setDriverId(e.target.value)}>
            <option value="">Choose…</option>
            {data.drivers.filter((d) => d.id !== trip.driverId && !taken.has(d.id)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <Field label="Why"><input value={reason} placeholder="Taken ill at Nakonde" onChange={(e) => setReason(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

/** A trip that left but will never load: close it where the truck is now, and free the truck and driver. */
function StopTrip({ trip, onClose }: { trip: Trip; onClose: () => void }) {
  const { data, run } = useApp();
  const reached = [...trip.stops].reverse().find((s) => s.arrivedAt) ?? trip.stops[0];
  const [reason, setReason] = useState("");
  const [placeId, setPlaceId] = useState(reached?.placeId ?? "");
  const [fuel, setFuel] = useState("");
  const tank = byId(data.trucks, trip.truckId)?.tankL ?? 0;
  const tooMuch = tank > 0 && Number(fuel) > tank;
  const ready = reason.trim() && fuel !== "" && Number(fuel) >= 0 && !tooMuch;
  const [busy, act] = useBusy();
  return (
    <Modal
      open
      title={`Stop ${trip.no}?`}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" onClick={onClose}>Keep trip</Button>
          <Button tone="danger" busy={busy} disabled={!ready} onClick={() => void act(async () => (await run({ type: "trip.stop", tripId: trip.id, reason: reason.trim(), closingFuelL: Number(fuel), placeId: placeId || undefined }, `${w(data, "trip")} stopped. The ${wl(data, "truck")} and ${wl(data, "driver")} are free.`)) && onClose())}>
            Stop {wl(data, "trip")}
          </Button>
        </>
      }
    >
      <div className="form-stack">
        <p className="muted">Nothing was loaded. Open money requests are cancelled; cash already paid stays with the driver for settlement.</p>
        <Field label="Reason">
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Customer cancelled the order" autoFocus />
        </Field>
        <Field label="Where the truck is now">
          <select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
            {data.places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
        <Field label="Fuel in the tank (L)" hint={tooMuch ? <span className="bad">The tank holds {L(tank)}.</span> : undefined}>
          <input type="number" min={0} value={fuel} onChange={(e) => setFuel(e.target.value)} inputMode="numeric" />
        </Field>
      </div>
    </Modal>
  );
}

function CancelTrip({ trip, open, onClose }: { trip: Trip; open: boolean; onClose: () => void }) {
  const { data, run } = useApp();
  const [reason, setReason] = useState("");
  const [busy, act] = useBusy();
  const paid = data.requests.filter((r) => r.tripId === trip.id && r.kind === "cash" && r.status === "issued");
  return (
    <Modal
      open={open}
      title={`Cancel ${trip.no}?`}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" onClick={onClose}>
            Keep trip
          </Button>
          <Button
            tone="danger"
            busy={busy}
            disabled={!reason.trim()}
            onClick={() => void act(async () => (await run({ type: "trip.cancel", tripId: trip.id, reason }, `${w(data, "trip")} cancelled.`)) && onClose())}
          >
            Cancel {wl(data, "trip")}
          </Button>
        </>
      }
    >
      <div className="form-stack">
        <p className="muted">Its {wl(data, "consignment", true)} and open money requests are cancelled too.{paid.length ? " The advance already paid stays with the driver and goes on their next settlement." : ""}</p>
        <Field label="Reason">
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Customer postponed" autoFocus />
        </Field>
      </div>
    </Modal>
  );
}

export function StopsTimeline({ trip }: { trip: Trip }) {
  const { data } = useApp();
  const at = trip.tracking?.km ?? 0;
  let cum = 0;
  return (
    <ol className="stops">
      {trip.stops.map((stop, index) => {
        cum += stop.legKm;
        const reached = Boolean(stop.arrivedAt);
        const here = reached && !stop.leftAt && !trip.endedAt && index < trip.stops.length;
        return (
          <li key={stop.id} className={`stop ${reached ? "reached" : ""} ${here ? "here" : ""} kind-${stop.kind}`}>
            <span className="stop-dot" />
            <div>
              <strong>{placeName(data, stop.placeId)}</strong>
              <span className="muted">
                {stop.kind === "start"
                  ? "Start"
                  : stop.kind === "load"
                    ? "Loading"
                    : stop.kind === "offload"
                      ? "Offloading"
                      : stop.kind === "end"
                        ? "End"
                        : data.places.find((p) => p.id === stop.placeId)?.kind === "border"
                          ? "Border"
                          : "On the way"}
                {index > 0 && stop.legKm > 0 ? ` · ${km(stop.legKm)}` : ""}
              </span>
            </div>
            <span className="stop-time">
              {stop.arrivedAt ? `${day(stop.arrivedAt)}, ${hm(stop.arrivedAt)}${stop.arrivedVia === "simulator" ? " · simulated" : ""}` : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export { stamp };
