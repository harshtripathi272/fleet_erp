import { useMemo } from "react";
import { useApp } from "../store";
import { hasPoint, byId, positionAt, tripShape } from "../domain/calc";
import { activeTrip } from "../domain/helpers";

/** All active trips on one drawn map of the region. */
export function FleetMap({ onTrip }: { onTrip: (id: string) => void }) {
  const { data } = useApp();
  const W = 640;
  const H = 360;
  const trips = data.trips.filter((t) => t.dispatchedAt && activeTrip(t));
  // Framed on where trucks are and go now; with nothing under way, on every place. A place with no position recorded
  // sits at 0, 0, off the coast of Africa, and would shrink everything else into a corner (#312).
  const inUse = new Set([...data.trips.filter(activeTrip).flatMap((t) => t.stops.map((s) => s.placeId)), ...data.trucks.map((t) => t.placeId)]);
  const located = data.places.filter(hasPoint);
  const used = located.filter((p) => inUse.has(p.id));
  const shown = used.length > 1 ? used : located;
  const frame = shown.map((p) => p.id).join();
  const view = useMemo(() => {
    const lats = shown.map((p) => p.lat);
    const lngs = shown.map((p) => p.lng);
    if (!lats.length) return () => [W / 2, H / 2] as const;
    const k = Math.cos((((Math.min(...lats) + Math.max(...lats)) / 2) * Math.PI) / 180);
    const minX = Math.min(...lngs) * k;
    const maxX = Math.max(...lngs) * k;
    const minY = -Math.max(...lats);
    const maxY = -Math.min(...lats);
    const pad = 30;
    // One place, or several in one town, still get a frame with some land around them.
    const spanX = Math.max(maxX - minX, 0.5), spanY = Math.max(maxY - minY, 0.5);
    const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanY);
    const ox = (W - (maxX - minX) * scale) / 2;
    const oy = (H - (maxY - minY) * scale) / 2;
    return (lng: number, lat: number) => [ox + (lng * k - minX) * scale, oy + (-lat - minY) * scale] as const;
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps
  // Each place's name, put above its dot, or below, left or right of it when that would cover another name or a truck's
  // plate. With no room on any side it is left out; its dot says the name when pointed at (#189).
  const labels = useMemo(() => {
    const placed: { x: number; y: number; w: number; h: number }[] = trips.map((t) => {
      const pos = positionAt(data, t, t.tracking?.km ?? 0);
      const [x, y] = view(pos.lng, pos.lat);
      return { x: x - 7, y: y - 8, w: 20 + (byId(data.trucks, t.truckId)?.plate.length ?? 0) * 7, h: 16 };
    });
    const hits = (b: { x: number; y: number; w: number; h: number }) => placed.some((o) => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h);
    const out = new Map<string, { text: string; dx: number; dy: number; anchor: "middle" | "start" | "end" }>();
    // Places on a trip under way are named first.
    const onTrip = new Set(trips.flatMap((t) => t.stops.map((s) => s.placeId)));
    for (const p of shown.filter((pl) => pl.kind !== "border").sort((a, b) => Number(onTrip.has(b.id)) - Number(onTrip.has(a.id)))) {
      const [x, y] = view(p.lng, p.lat);
      const text = shortName(p.name);
      const w = text.length * 6.2;
      const h = 12;
      const spots = [
        { dx: 0, dy: -8, anchor: "middle" as const, box: { x: x - w / 2, y: y - 8 - h, w, h } },
        { dx: 0, dy: 16, anchor: "middle" as const, box: { x: x - w / 2, y: y + 5, w, h } },
        { dx: 8, dy: 4, anchor: "start" as const, box: { x: x + 7, y: y - h / 2, w, h } },
        { dx: -8, dy: 4, anchor: "end" as const, box: { x: x - 7 - w, y: y - h / 2, w, h } },
      ];
      const spot = spots.find((s) => s.box.x > 2 && s.box.x + w < W - 2 && s.box.y > 2 && s.box.y + h < H - 2 && !hits(s.box));
      if (!spot) continue;
      placed.push(spot.box);
      out.set(p.id, { text, dx: spot.dx, dy: spot.dy, anchor: spot.anchor });
    }
    return out;
  }, [data, view]); // eslint-disable-line react-hooks/exhaustive-deps
  const planned = data.trips.filter((t) => !t.dispatchedAt && activeTrip(t));
  const toPath = (shape: [number, number][]) => shape.map((p, i) => `${i ? "L" : "M"}${view(p[0], p[1]).map((v) => v.toFixed(1)).join(" ")}`).join("");
  return (
    <svg className="fleet-map" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Trucks on the road">
      <defs>
        <pattern id="fm-grid" width="24" height="24" patternUnits="userSpaceOnUse">
          <path d="M24 0H0V24" fill="none" stroke="rgba(29,77,63,.07)" />
        </pattern>
        <radialGradient id="fm-glow">
          <stop offset="0" stopColor="#c4902c" stopOpacity=".35" />
          <stop offset="1" stopColor="#c4902c" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width={W} height={H} fill="url(#fm-grid)" />
      {trips.map((t) => tripShape(data, t).map((shape, i) => <path key={`${t.id}${i}`} d={toPath(shape)} className="fm-route" />))}
      {shown.map((p) => {
        const [x, y] = view(p.lng, p.lat);
        return (
          <g key={p.id} transform={`translate(${x} ${y})`} className={`fm-place fm-${p.kind}`}>
            <title>{p.name}</title>
            <circle r={p.kind === "border" ? 2.5 : 3.2} />
            {labels.has(p.id) && (
              <text x={labels.get(p.id)!.dx} y={labels.get(p.id)!.dy} textAnchor={labels.get(p.id)!.anchor}>
                {labels.get(p.id)!.text}
              </text>
            )}
          </g>
        );
      })}
      {planned.map((t) => {
        const place = byId(data.places, byId(data.trucks, t.truckId)?.placeId);
        if (!place || !shown.includes(place)) return null;
        const [x, y] = view(place.lng, place.lat);
        return <circle key={t.id} cx={x + 7} cy={y + 5} r={3.5} className="fm-parked" />;
      })}
      {trips.map((t) => {
        const pos = positionAt(data, t, t.tracking?.km ?? 0);
        if (!pos.lat && !pos.lng) return null;
        const [x, y] = view(pos.lng, pos.lat);
        const truck = byId(data.trucks, t.truckId);
        return (
          <g key={t.id} transform={`translate(${x} ${y})`} className="fm-truck" onClick={() => onTrip(t.id)} role="button" aria-label={truck?.plate}>
            <circle r="16" fill="url(#fm-glow)" />
            <circle r="6" />
            <text x="10" y="4">
              {truck?.plate}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** A place's town for the small map: "Kitwe copper refinery" → "Kitwe", "Dar es Salaam port" → "Dar es Salaam". */
const shortName = (name: string) => name.replace(/\s+(copper\s+)?(fuel\s+)?(terminal|depot|yard|refinery|port|mine|warehouse)$/i, "");
