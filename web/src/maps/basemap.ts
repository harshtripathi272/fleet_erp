import * as maplibregl from "maplibre-gl";
import type { IControl, Map as MlMap, StyleSpecification } from "maplibre-gl";
import { api } from "../api/client";

/**
 * The map under every screen's lines and pins (#391). With the server's Google key: Google's map, satellite, or
 * satellite with names, chosen on the map and remembered on this device. Without it, or when Google refuses: the free
 * OpenFreeMap map in its detailed style. What a screen draws on top stays when the map type changes.
 */
export type MapType = "map" | "satellite" | "hybrid";
const TYPES: { key: MapType; label: string }[] = [
  { key: "map", label: "Map" },
  { key: "satellite", label: "Satellite" },
  { key: "hybrid", label: "Satellite with names" },
];
const FREE_STYLE = "https://tiles.openfreemap.org/styles/liberty";
/** Fonts for the names screens draw themselves (stop labels), from the free map's server. */
const GLYPHS = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";
const TILES = "https://tile.googleapis.com";
const TYPE_KEY = "map-type";
const SESSIONS_KEY = "google-map-sessions";

let config: Promise<string | null> | null = null;
/** The server's Google key, asked once per page load; null means the free map. */
const googleKey = () => (config ??= api<{ google: { key: string } | null }>("/meta/maps").then((c) => c.google?.key ?? null, () => null));

const savedType = (): MapType => {
  const t = localStorage.getItem(TYPE_KEY);
  return t === "satellite" || t === "hybrid" ? t : "map";
};

/** Google's session for a map type, kept on the device until shortly before it expires (about two weeks). */
async function session(key: string, type: MapType): Promise<string> {
  let all: Record<string, { session: string; expiry: number }> = {};
  try { all = JSON.parse(localStorage.getItem(SESSIONS_KEY) || "{}"); } catch { /* start again */ }
  const held = all[type];
  if (held && held.expiry * 1000 > Date.now() + 3_600_000) return held.session;
  const [language, region] = (navigator.language || "en-US").split("-");
  const body = {
    mapType: type === "map" ? "roadmap" : "satellite",
    language: language || "en",
    region: region && /^[A-Z]{2}$/.test(region) ? region : "US",
    ...(type === "hybrid" ? { layerTypes: ["layerRoadmap"], overlay: false } : {}),
  };
  const res = await fetch(`${TILES}/v1/createSession?key=${encodeURIComponent(key)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Google Maps refused the map (${res.status})`);
  const got = (await res.json()) as { session: string; expiry: string };
  all[type] = { session: got.session, expiry: Number(got.expiry) };
  try { localStorage.setItem(SESSIONS_KEY, JSON.stringify(all)); } catch { /* the next map asks again */ }
  return got.session;
}

const googleStyle = (key: string, s: string): StyleSpecification => ({
  version: 8,
  glyphs: GLYPHS,
  sources: { "base-google": { type: "raster", tiles: [`${TILES}/v1/2dtiles/{z}/{x}/{y}?session=${s}&key=${encodeURIComponent(key)}`], tileSize: 256, maxzoom: 22 } },
  layers: [{ id: "base-google", type: "raster", source: "base-google" }],
});

export interface Basemap { style: StyleSpecification | string; google: { key: string; type: MapType; session: string } | null }

/** The style a new map starts with. Screens wait for this before making their map. */
export async function basemap(): Promise<Basemap> {
  const key = await googleKey();
  if (key) {
    const type = savedType();
    try {
      const s = await session(key, type);
      return { style: googleStyle(key, s), google: { key, type, session: s } };
    } catch (e) {
      console.warn("Map:", (e as Error).message, "Using the free map.");
    }
  }
  return { style: FREE_STYLE, google: null };
}

/**
 * Puts the map-type switch and Google's attribution on a map made from `basemap()`. Call it straight after making
 * the map, before the screen's own "load" handler, so the base layers are known before the screen adds its own.
 */
export function addBasemapControls(m: MlMap, base: Basemap) {
  if (!base.google) return;
  m.addControl(new MapTypeControl(base.google), "top-left");
}

class MapTypeControl implements IControl {
  private map?: MlMap;
  private box = document.createElement("div");
  private credit = document.createElement("div");
  private type: MapType;
  private session: string;
  private baseIds = new Set<string>(["base-google"]);
  private timer = 0;
  constructor(private google: { key: string; type: MapType; session: string }) {
    this.type = google.type;
    this.session = google.session;
  }

  onAdd(map: MlMap) {
    this.map = map;
    this.box.className = "maplibregl-ctrl map-types";
    this.box.setAttribute("role", "group");
    this.box.setAttribute("aria-label", "Map type");
    for (const t of TYPES) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = t.label;
      b.dataset.type = t.key;
      b.addEventListener("click", () => void this.show(t.key));
      this.box.append(b);
    }
    this.mark();
    this.credit.className = "map-credit";
    this.credit.innerHTML = `<span class="map-credit-logo" aria-label="Google Maps">Google Maps</span> <span class="map-credit-text"></span>`;
    map.getContainer().append(this.credit);
    map.on("moveend", this.later);
    map.once("load", this.later);
    return this.box;
  }

  onRemove() {
    this.map?.off("moveend", this.later);
    window.clearTimeout(this.timer);
    this.box.remove();
    this.credit.remove();
    this.map = undefined;
  }

  private mark() {
    for (const b of this.box.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.type === this.type));
  }

  /** Changes the base, carrying over every source and layer the screen added on top. */
  private async show(type: MapType) {
    const m = this.map;
    if (!m || type === this.type) return;
    let s: string;
    try {
      s = await session(this.google.key, type);
    } catch (e) {
      console.warn("Map:", (e as Error).message);
      return;
    }
    this.type = type;
    this.session = s;
    localStorage.setItem(TYPE_KEY, type);
    this.mark();
    const next = googleStyle(this.google.key, s);
    m.setStyle(next, {
      transformStyle: (previous, style) => {
        if (!previous) return style;
        const own = (previous.layers ?? []).filter((l) => !this.baseIds.has(l.id));
        const ownSources = Object.fromEntries(Object.entries(previous.sources ?? {}).filter(([id]) => !id.startsWith("base-")));
        return { ...style, sources: { ...style.sources, ...ownSources }, layers: [...style.layers, ...own] };
      },
    });
    this.later();
  }

  /** Google asks that the copyright for the part on screen be shown; it changes as the map moves. */
  private later = () => {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.copyright(), 400);
  };

  private async copyright() {
    const m = this.map;
    if (!m) return;
    const b = m.getBounds();
    const q = new URLSearchParams({
      session: this.session, key: this.google.key, zoom: String(Math.max(0, Math.round(m.getZoom()))),
      north: String(Math.min(85, b.getNorth())), south: String(Math.max(-85, b.getSouth())), east: String(b.getEast()), west: String(b.getWest()),
    });
    try {
      const res = await fetch(`${TILES}/tile/v1/viewport?${q}`);
      if (!res.ok) return;
      const { copyright } = (await res.json()) as { copyright?: string };
      const text = this.credit.querySelector(".map-credit-text");
      if (text) text.textContent = copyright ?? "";
    } catch {
      /* keep the last copyright */
    }
  }
}

export { maplibregl };
