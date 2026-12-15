import { Fragment } from "react";
import { useCompanyFields } from "../desks/usePlacement";
import { useApp } from "../store";
import { Watermark } from "../ui/brand";
import { byId, driverLedger, loadedKm, settledCash, toBase, tripFuelUsed, tripKm } from "../domain/calc";
import { tripCns, type Cn } from "../consignments/model";
import type { AppData } from "../domain/types";
import { placeName, routeLabel } from "../domain/helpers";
import { BrandMark } from "../ui/brand";
import { cash, clock, day, num, stamp, baseLabel } from "../ui/format";
import { w } from "../domain/words";

const n0 = (v?: number) => (v == null ? "—" : num(v));
const qty = (v: number | undefined, unit: string) => (v == null ? "—" : `${num(v, 0, 3)}\u00a0${unit}`);

/** One consignment as the sheet prints it: its figures from its own pickups and drops, its shortage as decided. */
function loadLine(data: AppData, c: Cn) {
  const first = c.lines[0];
  const product = byId(data.products, first?.productId);
  const fuel = product?.kind === "fuel";
  const measures = (kind: "pickup" | "drop") => c.legs.filter((l) => l.kind === kind && l.status === "done").flatMap((l) => l.actual ?? []).filter((m) => m.lineId === first?.id);
  const up = measures("pickup"), down = measures("drop");
  const sum = (list: typeof up, of: (m: (typeof up)[number]) => number | undefined) => (list.length ? Math.round(list.reduce((s, m) => s + (of(m) ?? 0), 0) * 1000) / 1000 : undefined);
  const refusals = c.refusals ?? [];
  return {
    c, fuel, unit: first?.unit ?? "", goods: `${product?.name ?? "—"}${c.lines.length > 1 ? ` and ${c.lines.length - 1} more` : ""}`,
    loaded: sum(up, (m) => m.qty), delivered: sum(down, (m) => m.accepted ?? m.qty),
    loaded20: fuel ? sum(up, (m) => m.certStd20L ?? m.std20L) : undefined, delivered20: fuel ? sum(down, (m) => m.certStd20L ?? m.std20L) : undefined,
    refused: refusals.length ? refusals.reduce((s, r) => s + r.qty, 0) : undefined,
    shortage: data.consignments.find((x) => x.id === c.id)?.shortage,
    invoices: [...new Set(c.documents.filter((d) => d.number && c.legs.some((l) => l.kind === "pickup" && l.id === d.legId)).map((d) => d.number))].join(", ") || "—",
    notes: [...new Set(c.legs.map((l) => l.pod?.number).filter(Boolean))].join(", ") || "—",
    customer: byId(data.customers, c.customerId)?.name ?? "—",
  };
}
type LoadLine = ReturnType<typeof loadLine>;
const charged = (l: LoadLine) => (l.shortage?.status === "charged" ? `${n0(l.shortage.amountBase)} ${baseLabel()}` : l.shortage?.status === "waived" ? "Waived" : l.shortage?.status === "pending" ? "To decide" : "—");

export function TripSheet({ tripId }: { tripId: string }) {
  const { data } = useApp();
  const trip = byId(data.trips, tripId);
  if (!trip) return null;
  const truck = byId(data.trucks, trip.truckId)!;
  const trailer = byId(data.trailers, trip.trailerId);
  const driver = byId(data.drivers, trip.driverId);
  const customer = byId(data.customers, trip.customerId);
  const settlement = byId(data.settlements, trip.settlementId);
  const loads = tripCns(data.cns, trip.id).map((c) => loadLine(data, c));
  const requests = data.requests.filter((r) => r.tripId === trip.id && r.status === "issued");
  const expenses = data.expenses.filter((e) => e.tripId === trip.id);
  const docs = data.docs.filter((d) => d.tripId === trip.id);
  const total = tripKm(trip);
  const loaded = loadedKm(trip);
  const used = tripFuelUsed(data, trip);
  const fuelIssued = requests.filter((r) => r.kind === "fuel").reduce((s, r) => s + r.amount, 0);
  const advances = requests.filter((r) => r.kind === "cash").reduce((s, r) => s + toBase(data, r.amount, r.currency, r.fxAtIssue), 0);
  const approved = expenses.filter((e) => e.status === "approved").reduce((s, e) => s + e.amountBase, 0);
  // Everything charged to the driver on this trip: shortages, refused goods and write-offs they carry.
  const charges = (trip.driverId ? driverLedger(data, trip.driverId) : []).filter((e) => e.tripId === trip.id && e.kind !== "advance" && e.kind !== "expense").reduce((s, e) => s + e.amountBase, 0);
  const statement = settledCash(data, trip);
  const days = trip.endedAt && trip.dispatchedAt ? Math.max(1, Math.ceil((Date.parse(trip.endedAt) - Date.parse(trip.dispatchedAt)) / 864e5)) : undefined;
  const only = loads.length === 1 ? loads[0]! : undefined;
  const company = useCompanyFields();
  // Company fields marked to print on the trip sheet (#67).
  const printed = (company.data ?? [])
    .filter((f) => f.printOn.includes("trip_sheet"))
    .flatMap((f): [string, unknown][] => (f.entity === "trips" ? [[f.label, trip.custom?.[f.key]]]
      : f.entity === "consignments" ? loads.map((l): [string, unknown] => [loads.length > 1 ? `${f.label}, ${l.c.number}` : f.label, l.c.custom?.[f.key]]) : []))
    .filter(([, v]) => v !== undefined)
    .map(([label, v]): [string, string] => [label, Array.isArray(v) ? v.join(", ") : v === true ? "Yes" : v === false ? "No" : String(v)]);
  return (
    <article className="paper sheet">
      <Watermark forDocument />
      <header className="sheet-head">
        <div className="sheet-brand">
          <BrandMark size={34} />
          <div>
            <strong>{data.settings.company}</strong>
            <span>{[data.settings.office, data.settings.officeAddress].filter(Boolean).join(" · ")}</span>
          </div>
        </div>
        <div className="sheet-title">
          <h1>{w(data, "tripSheet")}</h1>
          <span className="mono">{trip.no}</span>
          {settlement && <span className="mono">{settlement.no}</span>}
        </div>
        <div className="sheet-plate">
          <span>Truck</span>
          <strong>{truck.plate}</strong>
        </div>
      </header>

      <section className="sheet-boxes">
        <div className="sheet-box">
          <h2>{w(data, "trip")}</h2>
          <dl>
            <dt>Customer</dt>
            <dd className="wrap">{customer?.name}</dd>
            <dt>Route</dt>
            <dd className="wrap">{routeLabel(data, trip)}</dd>
            <dt>Driver</dt>
            <dd className="wrap">{driver?.name ?? "—"}</dd>
            <dt>Trailer</dt>
            <dd className="wrap">{trailer ? `${trailer.plate} · ${trailer.type}` : "—"}</dd>
            <dt>Left</dt>
            <dd>{stamp(trip.dispatchedAt)}</dd>
            <dt>Ended</dt>
            <dd>{stamp(trip.endedAt)}</dd>
            <dt>Days</dt>
            <dd>{days ?? "—"}</dd>
          </dl>
        </div>
        <div className="sheet-box">
          <h2>Load</h2>
          <dl>
            {only ? (
              <>
                <dt>{w(data, "consignment")}</dt>
                <dd className="mono">{only.c.number}</dd>
                <dt>Product</dt>
                <dd className="wrap">{only.goods}</dd>
                <dt>{only.fuel ? "Loaded, observed" : "Loaded"}</dt>
                <dd>{qty(only.loaded, only.unit)}</dd>
                {only.fuel && <><dt>Loaded at 20 °C</dt><dd>{qty(only.loaded20, "L")}</dd></>}
                <dt>{only.fuel ? "Delivered, observed" : "Delivered"}</dt>
                <dd>{qty(only.delivered, only.unit)}</dd>
                {only.fuel && <><dt>Delivered at 20 °C</dt><dd>{qty(only.delivered20, "L")}</dd></>}
                {only.refused !== undefined && <><dt>Refused</dt><dd>{qty(only.refused, only.unit)}</dd></>}
                {only.shortage && (
                  <>
                    <dt>Loss, allowance {num(only.shortage.allowancePct, 0, 4)}%</dt>
                    <dd>{num(only.shortage.lossL, 0, 3)}, {qty(only.shortage.allowanceL, only.shortage.unit)}</dd>
                  </>
                )}
                <dt>Net shortage</dt>
                <dd>{only.shortage ? qty(only.shortage.netShortL, only.shortage.unit) : "—"}</dd>
                <dt>Charged to driver</dt>
                <dd>{charged(only)}</dd>
                <dt>Invoice</dt>
                <dd className="mono wrap">{only.invoices}</dd>
                <dt>Delivery note</dt>
                <dd className="mono wrap">{only.notes}</dd>
              </>
            ) : loads.length ? (
              <>
                <dt>{w(data, "consignment", true)}</dt>
                <dd>{loads.length}, listed below</dd>
                {[...new Set(loads.map((l) => l.unit))].map((unit) => {
                  const of = loads.filter((l) => l.unit === unit);
                  return (
                    <Fragment key={unit}>
                      <dt>Loaded</dt>
                      <dd>{qty(of.reduce((s, l) => s + (l.loaded ?? 0), 0), unit)}</dd>
                      <dt>Delivered</dt>
                      <dd>{qty(of.reduce((s, l) => s + (l.delivered ?? 0), 0), unit)}</dd>
                    </Fragment>
                  );
                })}
              </>
            ) : (
              <>
                <dt>Product</dt>
                <dd className="wrap">{byId(data.products, trip.productId)?.name ?? "—"}</dd>
                <dt>Loaded</dt>
                <dd>—</dd>
              </>
            )}
            {printed.map(([label, value]) => (
              <Fragment key={label}>
                <dt>{label}</dt>
                <dd className="wrap">{value}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
        <div className="sheet-box">
          <h2>Mileage and fuel</h2>
          <dl>
            <dt>Distance</dt>
            <dd>{n0(total)} km</dd>
            <dt>Loaded | empty</dt>
            <dd>
              {n0(loaded)} | {n0(total - loaded)} km
            </dd>
            <dt>In the tank before fuelling</dt>
            <dd>{n0(trip.openingFuelL)} L</dd>
            <dt>Issued</dt>
            <dd>{n0(fuelIssued)} L</dd>
            <dt>Left at end</dt>
            <dd>{n0(trip.closingFuelL)} L</dd>
            <dt>Used | budget</dt>
            <dd>
              {n0(used)} | {n0(trip.fuelBudgetL)} L
            </dd>
            <dt>Fuel ratio</dt>
            <dd>{used ? `${num(total / used, 2)} km/L` : "—"}</dd>
          </dl>
        </div>
      </section>

      {loads.length > 1 && (
        <section className="sheet-section">
          <h2>{w(data, "consignment", true)}</h2>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Customer</th>
                <th>Goods</th>
                <th className="r">Loaded</th>
                <th className="r">Delivered</th>
                <th className="r">Refused</th>
                <th className="r">Net shortage</th>
                <th className="r">Charged to driver</th>
                <th>Invoice</th>
                <th>Delivery note</th>
              </tr>
            </thead>
            <tbody>
              {loads.map((l) => (
                <tr key={l.c.id}>
                  <td className="mono">{l.c.number}</td>
                  <td>{l.customer}</td>
                  <td>{l.goods}</td>
                  <td className="r">{qty(l.loaded, l.unit)}</td>
                  <td className="r">{qty(l.delivered, l.unit)}</td>
                  <td className="r">{qty(l.refused, l.unit)}</td>
                  <td className="r">{l.shortage ? qty(l.shortage.netShortL, l.shortage.unit) : "—"}</td>
                  <td className="r">{charged(l)}</td>
                  <td className="mono">{l.invoices}</td>
                  <td className="mono">{l.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="sheet-section">
        <h2>Vehicle movement</h2>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Place</th>
              <th>Stop</th>
              <th className="r">Km</th>
              <th>Arrived</th>
              <th>Left</th>
            </tr>
          </thead>
          <tbody>
            {trip.stops.map((s, i) => (
              <tr key={s.id}>
                <td>{i + 1}</td>
                <td>{placeName(data, s.placeId)}</td>
                <td>
                  {s.kind === "via" || s.kind === "border"
                    ? byId(data.places, s.placeId)?.kind === "border"
                      ? "Border"
                      : "On the way"
                    : { start: "Start", load: "Loading", offload: "Offloading", end: "End" }[s.kind]}
                </td>
                <td className="r">{n0(s.legKm)}</td>
                <td>{stamp(s.arrivedAt)}</td>
                <td>{s.kind === "end" ? "" : stamp(s.leftAt)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3}>Total</td>
              <td className="r">{n0(total)}</td>
              <td colSpan={2} />
            </tr>
          </tfoot>
        </table>
      </section>

      <div className="sheet-two">
        <section className="sheet-section">
          <h2>Advances and fuel</h2>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Reference</th>
                <th>Paid by</th>
                <th className="r">Litres</th>
                <th className="r">{baseLabel()}</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>{day(r.issuedAt)}</td>
                  <td className="mono">{r.reference}</td>
                  <td>{r.medium}</td>
                  <td className="r">{r.kind === "fuel" ? n0(r.amount) : ""}</td>
                  <td className="r">{r.kind === "cash" ? n0(toBase(data, r.amount, r.currency, r.fxAtIssue)) : ""}</td>
                </tr>
              ))}
              {!requests.length && (
                <tr>
                  <td colSpan={5} className="empty-row">
                    None
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>Total</td>
                <td className="r">{n0(fuelIssued)}</td>
                <td className="r">{n0(advances)}</td>
              </tr>
            </tfoot>
          </table>
        </section>
        <section className="sheet-section">
          <h2>Expenses</h2>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Receipt</th>
                <th className="r">Amount</th>
              </tr>
            </thead>
            <tbody>
              {expenses.map((e) => (
                <tr key={e.id} className={e.status !== "approved" ? "struck" : ""}>
                  <td>{day(e.at)}</td>
                  <td>{byId(data.categories, e.categoryId)?.name}</td>
                  <td className="mono">{e.receiptNo ?? "—"}</td>
                  <td className="r">{cash(e.amount, e.currency)}</td>
                </tr>
              ))}
              {!expenses.length && (
                <tr>
                  <td colSpan={4} className="empty-row">
                    None
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>Approved, in {baseLabel()}</td>
                <td className="r">{n0(approved)}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      </div>

      <section className="sheet-summary">
        <div>
          <span>Advances paid</span>
          <strong>{n0(advances)}</strong>
        </div>
        <span className="op">−</span>
        <div>
          <span>Approved expenses</span>
          <strong>{n0(approved)}</strong>
        </div>
        <span className="op">+</span>
        <div>
          <span>Charged to the driver</span>
          <strong>{n0(charges)}</strong>
        </div>
        <span className="op">=</span>
        <div className="final">
          <span>{statement ? `Settled in ${statement.no}` : advances - approved + charges < 0 ? "Owed to the driver" : "Left with the driver"}, {baseLabel()}</span>
          <strong>{n0(statement ? advances - approved + charges : Math.abs(advances - approved + charges))}</strong>
        </div>
      </section>

      <section className="sheet-section">
        <h2>Documents</h2>
        <p className="sheet-docs">
          {docs.length
            ? docs.map((d) => `${d.file?.name ?? "Message"} (${d.kind}, ${d.status}${d.recordRef ? ` as ${d.recordRef}` : ""})`).join(" · ")
            : "None"}
        </p>
      </section>

      <footer className="sheet-sign">
        {["Operations", "Finance", "Driver"].map((who) => (
          <div key={who}>
            <span className="sign-line" />
            <span>
              {who}
              {who === "Operations" ? (data.settings.people.operations === who ? "" : ` · ${data.settings.people.operations}`) : who === "Finance" ? (data.settings.people.finance === who ? "" : ` · ${data.settings.people.finance}`) : driver ? ` · ${driver.name}` : ""}
            </span>
          </div>
        ))}
      </footer>
      <div className="sheet-print-foot">
        <span>
          {trip.no} · printed {stamp(new Date(clock(data)).toISOString())}
        </span>
        <span>{settlement ? `Settled in ${settlement.no}` : trip.endedAt ? "Awaiting settlement" : "Trip in progress"}</span>
      </div>
    </article>
  );
}
