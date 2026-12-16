import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { useHeldTrucks } from "../api/areas";
import { can } from "../api/session";
import { useApp } from "../store";
import { Button, Modal } from "../ui/kit";
import { byId, driverBalance, fleetNow } from "../domain/calc";
import { activeTrip } from "../domain/helpers";
import { nextStep, queueFor, stageIndex, visibleStages } from "../domain/turn";
import { FleetMap } from "../tracking/FleetMap";
import { ago, L, inBase } from "../ui/format";
import { wl } from "../domain/words";
import { Card } from "./stages";
import { Approval } from "./Finance";
import { FirstTripSteps, useFirstTrip } from "./firstTrip";

/** Until the company has been through the set-up, a line says so to whoever can do it. */
function SetUpPrompt() {
  const { me } = useApp();
  // Only an owner can finish the set-up, so only an owner is asked to.
  const allowed = can(me, "company", "update") && me.roles.includes("owner");
  const ready = useFirstTrip();
  const status = useQuery({ queryKey: ["setup-status"], enabled: allowed, staleTime: 60_000, retry: false, queryFn: () => api<{ finished: boolean; started: boolean }>("/setup-kit/status") });
  if (!allowed || !status.data || status.data.finished) return null;
  return (
    <div className="set-up-prompt">
      <span>{status.data.started ? "The company's set-up isn't finished. Your answers are saved." : "This company hasn't been set up yet: its country and currency, name, brand, people and services."}{ready.data?.needsSetUp && " Trips and money need a currency, which it adds."}</span>
      <Button tone="primary" onClick={() => { location.hash = "#set-up"; }}>{status.data.started ? "Carry on setting up" : "Set up the company"}</Button>
    </div>
  );
}

export function Overview() {
  const { data, nav } = useApp();
  const held = useHeldTrucks();
  const [trucksOpen, setTrucksOpen] = useState(false);
  const active = data.trips.filter(activeTrip);
  const onRoad = active.filter((t) => t.dispatchedAt);
  const owner = data.requests.filter((r) => r.status === "owner" && r.mayDecide);
  const weekAgo = new Date(Date.now() + data.settings.clockOffsetMs - 7 * 864e5).toISOString();
  const fuelWeek = data.requests.filter((r) => r.kind === "fuel" && r.status === "issued" && (r.issuedAt ?? "") > weekAgo).reduce((s, r) => s + r.amount, 0);
  const cashOut = data.drivers.reduce((s, d) => s + Math.max(0, driverBalance(data, d.id)), 0);
  const byStage = visibleStages(data).map((s) => ({
    ...s,
    trips: data.trips.filter((t) => !t.cancelledAt && !t.settlementId && nextStep(data, t).stage === s.id),
  }));
  const max = Math.max(1, ...byStage.map((s) => s.trips.length));
  // One list per thing a truck can be doing; together they are every truck, so the counts always add up.
  const fleet = fleetNow(data, held);
  const groups = [
    { name: "Moving", short: "moving", trucks: fleet.moving, always: true },
    { name: `Waiting to leave on a planned ${wl(data, "trip")}`, short: "planned", trucks: fleet.waiting },
    { name: "Held in the workshop", short: "in the workshop", trucks: fleet.workshop },
    { name: "Free", short: "free", trucks: fleet.free, always: true },
  ].filter((g) => g.always || g.trucks.length);
  const waiting = { operations: queueFor(data, "operations").length, finance: queueFor(data, "finance").length };
  return (
    <div className="desk overview">
      <SetUpPrompt />
      <FirstTripSteps setUpAbove />
      <div className="kpis">
        <div className="kpi">
          <span>On the road</span>
          <strong className="num">{onRoad.length}</strong>
        </div>
        <div className="kpi">
          <span>Planned</span>
          <strong className="num">{active.length - onRoad.length}</strong>
        </div>
        <div className="kpi">
          <span>Cash with drivers</span>
          <strong className="num">{inBase(cashOut)}</strong>
        </div>
        <div className="kpi">
          <span>Fuel issued, 7 days</span>
          <strong className="num">{L(fuelWeek)}</strong>
        </div>
      </div>
      {owner.length > 0 && (
        <Card title={`Needs your approval (${owner.length})`}>
          <div className="approvals">
            {owner.map((r) => (
              <Approval key={r.id} request={r} picked={false} />
            ))}
          </div>
        </Card>
      )}
      <div className="overview-grid">
        <Card title="Fleet now" aside={<button className="link-btn fleet-count" onClick={() => setTrucksOpen(true)}>{groups.map((g) => `${g.trucks.length} ${g.short}`).join(" · ")}</button>}>
          <FleetMap onTrip={(id) => nav({ tripId: id })} />
        </Card>
        <Card title="Where trips are">
          <div className="stage-bars">
            {byStage.map((s) => (
              <div key={s.id} className="stage-bar">
                <span>{s.label}</span>
                <span className="stage-bar-track">
                  <i style={{ width: `${(s.trips.length / max) * 100}%` }} />
                </span>
                <b className="num">{s.trips.length}</b>
              </div>
            ))}
          </div>
          <div className="desk-waits">
            <div>
              <span>Operations has</span>
              <strong>{waiting.operations} to do</strong>
            </div>
            <div>
              <span>Finance has</span>
              <strong>{waiting.finance} to do</strong>
            </div>
          </div>
        </Card>
      </div>
      <Card title="Latest">
        <ol className="feed">
          {data.events
            .slice(-12)
            .reverse()
            .map((e) => {
              const trip = byId(data.trips, e.tripId);
              return (
                <li key={e.id}>
                  <span className={`act-dot act-${e.role}`} aria-hidden />
                  <span className="feed-text">
                    {trip && <b className="plate-sm">{byId(data.trucks, trip.truckId)?.plate}</b>} {e.text}
                  </span>
                  <span className="muted">{ago(data, e.at)}</span>
                  {trip && (
                    <button className="icon-btn with-label" aria-label={`Open ${trip.no}`} onClick={() => nav({ tripId: trip.id })}>
                      <span>Open</span>
                      <ArrowRight size={15} />
                    </button>
                  )}
                </li>
              );
            })}
        </ol>
      </Card>
      <Modal open={trucksOpen} title={`${data.trucks.length} truck${data.trucks.length === 1 ? "" : "s"}`} onClose={() => setTrucksOpen(false)} width={520}>
        <div className="fleet-groups">
          {groups.map((g) => (
            <section key={g.name}>
              <h4>{g.name} <span className="muted num">{g.trucks.length}</span></h4>
              {g.trucks.length > 0 && (
                <ul>
                  {g.trucks.map((t) => {
                    const trips = active.filter((x) => x.truckId === t.id).sort((a, b) => Number(Boolean(b.dispatchedAt)) - Number(Boolean(a.dispatchedAt)));
                    return (
                      <li key={t.id}>
                        <b className="plate-sm">{t.plate}</b>
                        <span className="muted">
                          {trips.length ? trips.map((x, i) => (
                            <button key={x.id} className="link-btn" onClick={() => nav({ tripId: x.id })}>{x.no}{i > 0 || (!x.dispatchedAt && trips.length > 1) ? " next" : ""}</button>
                          )) : byId(data.places, t.placeId)?.name ?? "Place not recorded"}
                          {held.has(t.id) && ` · ${held.get(t.id)}`}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}
        </div>
      </Modal>
    </div>
  );
}

export { stageIndex };
