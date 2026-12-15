import { usePlacement } from "./usePlacement";
import { useMemo, useState } from "react";
import { Check, MessageCircle, Pencil, Plus, Send, Truck as TruckIcon, X } from "lucide-react";
import { useApp } from "../store";
import { useMay } from "../api/session";
import { byId, leg } from "../domain/calc";
import { activeTrip, firstName, onWhatsApp, placeName } from "../domain/helpers";
import { useBusy } from "./useBusy";
import { nextStep } from "../domain/turn";
import type { AppData, Nomination } from "../domain/types";
import { Avatar, Button, Drawer, Empty, Field, Modal, Segmented, Status, SwitchField } from "../ui/kit";
import { AddNew, FirstTripSteps } from "./firstTrip";
import { ago, day, hoursText, km, localDate, num } from "../ui/format";
import { Turn } from "./Trips";
import { w, wl } from "../domain/words";

const STEPS = ["draft", "sent", "accepted", "converted"] as const;
const STEP_LABEL = { draft: "Draft", sent: "With customer", accepted: "Accepted", converted: "" };

/** The default "Loading at": the first place a truck can load at (not a border). */
const firstLoadingPlace = (data: AppData) => data.places.find((p) => p.kind !== "border")?.id ?? "";
/** The default order source: the company's first one. */
const firstSource = (data: AppData) => data.orderSources?.[0]?.name ?? "Direct";

export function Nominations() {
  const { data } = useApp();
  const may = useMay();
  const [editing, setEditing] = useState<Nomination | "new" | null>(null);
  const [converting, setConverting] = useState<Nomination | null>(null);
  const [filter, setFilter] = useState<"open" | "done">("open");
  const list = data.nominations
    .filter((n) => (filter === "open" ? !["converted", "cancelled"].includes(n.status) : ["converted", "cancelled"].includes(n.status)))
    .slice()
    .reverse();
  return (
    <div className="desk">
      <div className="desk-tools">
        <Segmented
          label={w(data, "nomination", true)}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "open", label: "Open", count: data.nominations.filter((n) => !["converted", "cancelled"].includes(n.status)).length },
            { value: "done", label: "Done" },
          ]}
        />
        {may("nomination.save") && (
          <Button tone="primary" onClick={() => setEditing("new")}>
            <Plus /> New {wl(data, "nomination")}
          </Button>
        )}
      </div>
      <div className="nom-list">
        {list.map((n) => (
          <NominationCard key={n.id} n={n} onEdit={() => setEditing(n)} onConvert={() => setConverting(n)} />
        ))}
        {!list.length && (
          <Empty title={filter === "open" ? "No open nominations" : "Nothing here yet"}>
            {!data.nominations.length && <FirstTripSteps intro={`add what a ${wl(data, "nomination")} needs: ${wl(data, "customer", true)}, places and ${wl(data, "truck", true)}.`} />}
          </Empty>
        )}
      </div>
      <NominationForm open={editing !== null} editing={editing === "new" ? undefined : editing ?? undefined} onClose={() => setEditing(null)} />
      {/* A fresh form for each nomination: a route picked for one never carries into the next (#284). */}
      <Convert key={converting?.id ?? "none"} n={converting} onClose={() => setConverting(null)} />
    </div>
  );
}

function NominationCard({ n, onEdit, onConvert }: { n: Nomination; onEdit: () => void; onConvert: () => void }) {
  const { data, run, setOverlay } = useApp();
  const may = useMay();
  const customer = byId(data.customers, n.customerId)!;
  const product = byId(data.products, n.productId);
  const at = STEPS.indexOf(n.status as (typeof STEPS)[number]);
  const ops = may("nomination.send");
  const [cancelling, setCancelling] = useState(false);
  const [busy, act] = useBusy();
  return (
    <article className={`nom nom-${n.status}`}>
      <header className="nom-head">
        <div>
          <h3>{customer.name}</h3>
          <span className="muted">
            <span className="mono">{n.no}</span> · {n.source}
            {n.reference ? ` · ${n.reference}` : ""} · created {ago(data, n.createdAt)} ago
          </span>
        </div>
        {n.status !== "cancelled" ? (
          <ol className="nom-steps" aria-label="Progress">
            {STEPS.map((s, i) => (
              <li key={s} className={i < at ? "done" : i === at ? "now" : ""}>
                <i>{i < at && <Check size={10} strokeWidth={3} />}</i>
                {s === "converted" ? `${w(data, "trip", true)} created` : STEP_LABEL[s]}
              </li>
            ))}
          </ol>
        ) : (
          <Status tone="mute">Cancelled</Status>
        )}
      </header>
      <div className="nom-facts">
        <div>
          <span>Loading at</span>
          <strong>{placeName(data, n.loadingPlaceId)}</strong>
        </div>
        <div>
          <span>Needed</span>
          <strong>{day(n.requiredDate)}</strong>
        </div>
        <div>
          <span>Cargo</span>
          <strong>
            {product?.name ?? "To confirm"}
            {n.qtyPerTruck ? ` · ${num(n.qtyPerTruck, 0, 3)} ${product?.unit ?? ""} each` : ""}
          </strong>
        </div>
        <div>
          <span>Trucks</span>
          <strong>{n.trucks.length}</strong>
        </div>
      </div>
      {n.status === "converted" ? (
        <div className="nom-trips">
          {n.tripIds.map((id) => {
            const t = byId(data.trips, id);
            if (!t) return null;
            return (
              <div key={id} className="nom-trip">
                <TruckIcon size={15} />
                <b>{byId(data.trucks, t.truckId)?.plate}</b>
                <span className="mono muted">{t.no}</span>
                <Turn trip={t} step={nextStep(data, t)} compact />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="nom-trucks">
          {n.trucks.map((t) => {
            const truck = byId(data.trucks, t.truckId);
            const driver = byId(data.drivers, t.driverId ?? truck?.driverId);
            return (
              <span key={t.truckId} className="chip">
                <TruckIcon size={14} /> <b>{truck?.plate}</b> <span className="muted">{driver?.name ?? "Driver to confirm"}</span>
              </span>
            );
          })}
        </div>
      )}
      {n.note && <p className="nom-note">{n.note}</p>}
      {(ops || (n.status === "accepted" && may("nomination.convert"))) && !["converted", "cancelled"].includes(n.status) && (
        <footer className="nom-actions">
          {ops && (n.status === "draft" || n.status === "sent") && (
            <Button tone="quiet" size="sm" onClick={onEdit}>
              <Pencil /> Edit
            </Button>
          )}
          {ops && (
            <Button tone="quiet" size="sm" onClick={() => setCancelling(true)}>
              <X /> Cancel
            </Button>
          )}
          <span className="spacer" />
          {ops && n.status === "draft" && (
            <Button tone="primary" busy={busy} onClick={() => void act(() => run({ type: "nomination.send", id: n.id }, `Marked as sent to ${customer.name}. ${onWhatsApp(data, "They have it on WhatsApp.")}`))}>
              <Send /> Send to {firstName(customer.contact.trim()) || customer.name}
            </Button>
          )}
          {ops && n.status === "sent" && (
            <>
              <Button onClick={() => setOverlay({ phone: true })}>
                <MessageCircle /> See chat
              </Button>
              <Button tone="primary" busy={busy} onClick={() => void act(() => run({ type: "nomination.accept", id: n.id }, "Marked accepted."))}>
                <Check /> Customer accepted
              </Button>
            </>
          )}
          {n.status === "accepted" && may("nomination.convert") && (
            <Button tone="brass" onClick={onConvert}>
              Create {n.trucks.length} trip{n.trucks.length === 1 ? "" : "s"}
            </Button>
          )}
        </footer>
      )}
      {cancelling && <CancelNomination n={n} customer={customer.name} onClose={() => setCancelling(false)} />}
    </article>
  );
}

/** Asked first, with why; a customer who already has the nomination is told, unless the office says otherwise (#371). */
function CancelNomination({ n, customer, onClose }: { n: Nomination; customer: string; onClose: () => void }) {
  const { data, run } = useApp();
  const known = n.status !== "draft";
  const [reason, setReason] = useState("");
  const [tell, setTell] = useState(known);
  const [busy, act] = useBusy();
  const cancel = async () => {
    if (await run({ type: "nomination.cancel", id: n.id, reason, tellCustomer: known && tell }, `${w(data, "nomination")} cancelled.${known && tell ? ` ${onWhatsApp(data, `${customer} is told on WhatsApp.`)}` : ""}`)) onClose();
  };
  return (
    <Modal open title={`Cancel ${n.no}?`} onClose={onClose}
      footer={<><Button tone="quiet" onClick={onClose}>Keep it</Button><Button tone="danger" busy={busy} onClick={() => void act(cancel)}>Cancel {wl(data, "nomination")}</Button></>}>
      <div className="form-stack">
        <p className="muted">{n.trucks.length === 1 ? `This frees its ${wl(data, "truck")}` : `This frees its ${n.trucks.length} ${wl(data, "truck", true)}`} for other work.{known ? ` ${customer} already has this ${wl(data, "nomination")}.` : ""}</p>
        <Field label="Reason" hint={known && tell ? `${customer} sees this.` : "Optional"}><input value={reason} autoFocus placeholder="No trucks free that day" onChange={(e) => setReason(e.target.value)} /></Field>
        {known && <SwitchField label={`Tell ${customer}`} hint="A message on their chat that it is cancelled, with the reason." checked={tell} onChange={setTell} />}
      </div>
    </Modal>
  );
}

function NominationForm({ open, editing, onClose }: { open: boolean; editing?: Nomination; onClose: () => void }) {
  const company = usePlacement("nominations", "create", editing?.custom);
  const { data, run } = useApp();
  const now = new Date(Date.now() + data.settings.clockOffsetMs).toISOString();
  const [customerId, setCustomerId] = useState(editing?.customerId ?? (data.customers.length === 1 ? data.customers[0]!.id : ""));
  const [source, setSource] = useState<Nomination["source"]>(editing?.source ?? firstSource(data));
  const [reference, setReference] = useState(editing?.reference ?? "");
  const referenceNeeded = Boolean(data.orderSources?.find((o) => o.name === source)?.referenceRequired);
  const [loadingPlaceId, setLoading] = useState(editing?.loadingPlaceId ?? firstLoadingPlace(data));
  const [productId, setProductId] = useState(editing?.productId ?? "");
  const [qty, setQty] = useState(editing?.qtyPerTruck ? String(editing.qtyPerTruck) : "");
  const [date, setDate] = useState(editing?.requiredDate ?? localDate(new Date(Date.parse(now) + 864e5).toISOString()));
  const [picked, setPicked] = useState<string[]>(editing?.trucks.map((t) => t.truckId) ?? []);
  const [note, setNote] = useState(editing?.note ?? "");
  const key = `${open}-${editing?.id}`;
  const [lastKey, setLastKey] = useState(key);
  const [version, setVersion] = useState(editing?.version);
  if (key !== lastKey) {
    setLastKey(key);
    setVersion(editing?.version);
    setCustomerId(editing?.customerId ?? (data.customers.length === 1 ? data.customers[0]!.id : ""));
    setSource(editing?.source ?? firstSource(data));
    setReference(editing?.reference ?? "");
    setLoading(editing?.loadingPlaceId ?? firstLoadingPlace(data));
    setProductId(editing?.productId ?? "");
    setQty(editing?.qtyPerTruck ? String(editing.qtyPerTruck) : "");
    setDate(editing?.requiredDate ?? localDate(new Date(Date.parse(now) + 864e5).toISOString()));
    setPicked(editing?.trucks.map((t) => t.truckId) ?? []);
    setNote(editing?.note ?? "");
  }
  const busy = new Set(data.trips.filter(activeTrip).map((t) => t.truckId));
  const held = new Set(
    data.nominations.filter((n) => ["draft", "sent", "accepted"].includes(n.status) && n.id !== editing?.id).flatMap((n) => n.trucks.map((t) => t.truckId)),
  );
  const trucks = useMemo(
    () =>
      data.trucks
        .map((t) => ({ truck: t, away: leg(data, t.placeId, loadingPlaceId), busy: busy.has(t.id), held: held.has(t.id) }))
        .sort((a, b) => Number(a.busy || a.held) - Number(b.busy || b.held) || a.away.km - b.away.km),
    [data, loadingPlaceId, busy, held],
  );
  const [saving, act] = useBusy();
  const missing = !customerId ? `Choose the ${wl(data, "customer")}.` : !loadingPlaceId ? "Choose where it loads." : referenceNeeded && !reference.trim() ? "Add the reference number."
    : !date ? "Choose the day it is needed." : !picked.length ? `Pick at least one ${wl(data, "truck")}.` : !company.ready ? "Fill in the company's required fields." : undefined;
  const save = async () => {
    if (
      await run(
        {
          type: "nomination.save",
          custom: company.custom,
          id: editing?.id,
          version,
          customerId,
          source,
          reference,
          loadingPlaceId,
          productId: productId || undefined,
          qtyPerTruck: Number(qty) || undefined,
          requiredDate: date,
          trucks: picked.map((truckId) => ({ truckId, driverId: byId(data.trucks, truckId)?.driverId })),
          note,
        },
        editing ? "Nomination updated." : "Nomination saved. Send it when ready.",
      )
    )
      onClose();
  };
  return (
    <Drawer
      open={open}
      title={editing ? `Edit ${editing.no}` : `New ${wl(data, "nomination")}`}
      onClose={onClose}
      width={640}
      footer={
        <>
          {missing && <span className="form-todo">{missing}</span>}
          <Button tone="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button tone="primary" busy={saving} disabled={Boolean(missing)} onClick={() => void act(save)}>
            <Check /> Save {picked.length ? `with ${picked.length} truck${picked.length === 1 ? "" : "s"}` : ""}
          </Button>
        </>
      }
    >
      <div className="stack">
        {company.block}
        <div className="grid-2">
          <Field label="Customer" hint={!data.customers.length ? `No ${wl(data, "customer", true)} yet: add one to start.` : undefined}>
            <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              {(!data.customers.length || !customerId) && <option value="">{data.customers.length ? `Choose ${wl(data, "customer")}` : "None yet"}</option>}
              {data.customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <AddNew master="parties" what={wl(data, "customer")} initial={{ roles: ["customer"] }} onCreated={setCustomerId} />
          </Field>
          <Field label="Order came">
            <Segmented
              label="Order source"
              value={source}
              onChange={setSource}
              options={(data.orderSources ?? []).map((o) => ({ value: o.name, label: o.name }))}
            />
          </Field>
          <Field label={referenceNeeded ? "Reference (required)" : "Customer order no."}>
            <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="PO-7731" />
          </Field>
          <Field label="Loading at" hint={!data.places.some((p) => p.kind !== "border") ? "No places yet: add where trucks load." : undefined}>
            <select value={loadingPlaceId} onChange={(e) => setLoading(e.target.value)}>
              {!data.places.some((p) => p.kind !== "border") && <option value="">None yet</option>}
              {data.places
                .filter((p) => p.kind !== "border")
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
            <AddNew master="places" what="place" onCreated={setLoading} />
          </Field>
          <Field label="Cargo">
            <select value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">To confirm</option>
              {data.products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Needed on">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={`Per truck${productId ? ` (${byId(data.products, productId)?.unit})` : ""}`}>
            <input type="number" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="Optional" />
          </Field>
          <Field label="Note">
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
          </Field>
        </div>
        <div>
          <div className="pick-head">
            <strong>Trucks</strong>
            <span className="muted">{trucks.length ? `Nearest to ${placeName(data, loadingPlaceId)} first` : `No ${wl(data, "truck", true)} yet`}</span>
            <AddNew master="vehicles" what={wl(data, "truck")} onCreated={(id) => setPicked((p) => [...p, id])} />
          </div>
          <div className="truck-list">
            {trucks.map(({ truck, away, busy: onTrip, held: nominated }) => {
              const driver = byId(data.drivers, truck.driverId);
              const on = picked.includes(truck.id);
              const disabled = (onTrip || nominated) && !on;
              return (
                <button
                  key={truck.id}
                  className={`truck-line ${on ? "on" : ""}`}
                  disabled={disabled}
                  onClick={() => setPicked((p) => (p.includes(truck.id) ? p.filter((x) => x !== truck.id) : [...p, truck.id]))}
                >
                  <span className="check-box">{on && <Check size={13} strokeWidth={3} />}</span>
                  <span className="truck-line-main">
                    <strong>{truck.plate}</strong>
                    <span className="muted">
                      {byId(data.trailers, truck.trailerId)?.type ?? "No trailer"} · {driver?.name ?? "No usual driver"}
                    </span>
                  </span>
                  <span className="truck-line-away">
                    {onTrip ? (
                      <Status tone="info">On a trip</Status>
                    ) : nominated ? (
                      <Status tone="mute">In another nomination</Status>
                    ) : away.km ? (
                      <>
                        <b>{km(away.km)}</b>
                        <span className="muted">{hoursText(away.hours)} away</span>
                      </>
                    ) : (
                      <Status tone="ok">At the site</Status>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </Drawer>
  );
}

function Convert({ n, onClose }: { n: Nomination | null; onClose: () => void }) {
  const { data, run } = useApp();
  const routes = n ? data.routes.filter((r) => r.stops.some((s) => s.kind === "load" && s.placeId === n.loadingPlaceId)) : [];
  const [routeId, setRouteId] = useState("");
  const [offloadId, setOffloadId] = useState("");
  const chosen = routes.some((r) => r.id === routeId) ? routeId : routes[0]?.id ?? "";
  const [busy, act] = useBusy();
  return (
    <Modal
      open={Boolean(n)}
      title={n ? `Create ${n.trucks.length} ${wl(data, "trip", n.trucks.length !== 1)}` : ""}
      onClose={onClose}
      footer={
        <>
          <Button tone="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            tone="primary"
            busy={busy}
            disabled={!chosen && !offloadId}
            onClick={() => void act(async () => {
              if (n && (await run({ type: "nomination.convert", id: n.id, routeId: chosen || undefined, offloadPlaceId: chosen ? undefined : offloadId }, `${w(data, "trip", n.trucks.length !== 1)} created. ${onWhatsApp(data, `Each ${wl(data, "driver")} has theirs on WhatsApp.`)}`))) onClose();
            })}
          >
            <Check /> Create {wl(data, "trip", true)}
          </Button>
        </>
      }
    >
      {n && (
        <div className="stack">
          <div className="convert-trucks">
            {n.trucks.map((t) => {
              const truck = byId(data.trucks, t.truckId);
              return (
                <span key={t.truckId} className="chip">
                  <Avatar name={byId(data.drivers, t.driverId ?? truck?.driverId)?.name ?? "?"} size={20} /> {truck?.plate}
                </span>
              );
            })}
          </div>
          {routes.length > 0 ? (
            <Field label="Route">
              <select value={chosen} onChange={(e) => setRouteId(e.target.value)}>
                {routes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <Field label="Offloading at">
              <select value={offloadId} onChange={(e) => setOffloadId(e.target.value)}>
                <option value="">Choose</option>
                {data.places.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      )}
    </Modal>
  );
}
