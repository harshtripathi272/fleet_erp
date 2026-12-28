/**
 * The platform dashboard's connection to the server (multi-tenant): the developer's session, calls to
 * /api/v1/platform, and the shapes the server answers with.
 */

export const KEY = "fleet.platform.session";
export interface Session { token: string; expiresAt: string }
export type DeveloperRole = "owner" | "admin" | "support" | "viewer";
export interface Developer { id: string; email: string; name: string; role: DeveloperRole; status: "active" | "disabled"; mustChangePassword: boolean; lastLoginAt: string | null; secondFactor?: boolean; recoveryCodesLeft?: number | null }
export type Purpose = "demo" | "trial" | "production";
export type Standing = "active" | "read-only" | "suspended";
export type LimitKey = "users" | "vehicles" | "drivers" | "branches";
export type LockKey = "areas" | "brand" | "roles" | "connections" | "regional" | "workspace";
/** The services the platform shares from its own keys (#394). */
export type SharedKey = "maps" | "routing" | "email";
export interface Banner { text: string; tone: "info" | "warning" }
export interface Company {
  id: string; slug: string; name: string; status: Standing; setStatus: Standing; isDefault: boolean; readOnlyReason: string | null;
  settings: { copyPurpose: Purpose; driverPhoneSimulator: boolean; trialEnds: string | null; fromServer: boolean };
  plan: string | null; contact: { name?: string; email?: string; phone?: string } | null;
  limits: Partial<Record<LimitKey, number>>; allowedAreas: string[] | null; locks: Partial<Record<LockKey, boolean>>; banner: Banner | null;
  shared: Record<SharedKey, { on: boolean; platformHasIt: boolean }>;
  database: string | null; areasOn: string[] | null;
  companyName: string | null; notes: string | null; suspendedReason: string | null;
  createdAt: string | null; createdBy: string | null; lastStartedAt: string | null; lastStartError: string | null;
  counts: { users: number; trucks: number; drivers: number; branches: number; trips: number; tripsOpen: number; tripsThisMonth: number };
  lastActivityAt: string | null;
  /** A model company: kept to start new companies of its kind from. */
  model: { description: string; markedBy: string | null; markedAt: string | null } | null;
  /** Why someone should look at it: a trial ending, nobody signed in, over a limit… */
  attention: { key: AttentionKey; text: string }[];
}
export type AttentionKey = "trial-ending" | "trial-ended" | "did-not-start" | "nobody-signed-in" | "no-trips" | "quiet" | "over-limit" | "failed-messages";
export interface LogEntry { _id: string; at: string; developerEmail?: string; action: string; tenantSlug?: string; summary: string; reason?: string }
/** One setting changed: where it is kept, and its value before and after. */
export interface Change { path: string; from: unknown; to: unknown }
/** One step of copying a set-up, as the server reports it. */
export interface CopyStep { step: string; outcome: "created" | "updated" | "unchanged" | "skipped" | "failed"; detail?: string }

/** A stored value in words, for a change "from → to". */
export function showValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "not set";
  if (v === true) return "on";
  if (v === false) return "off";
  if (Array.isArray(v)) return v.length ? v.map(showValue).join(", ") : "none";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string") return `"${o.text}"`;
    return Object.entries(o).map(([k, x]) => `${k} ${showValue(x)}`).join(", ") || "none";
  }
  return String(v);
}
/** A setting's place in words: "operations.averageSpeedKmh" → "operations › average speed kmh". */
export const showPath = (path: string) => path.split(".").map((p) => p.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()).join(" › ");

function readSession(): Session | null {
  try {
    const raw = localStorage.getItem(KEY);
    const s = raw ? (JSON.parse(raw) as Session) : null;
    return s && Date.parse(s.expiresAt) > Date.now() ? s : null;
  } catch {
    return null;
  }
}
function saveSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch { /* private mode: lasts for this tab */ }
}

export class PlatformError extends Error {
  /** The fields the server refused, by their place in the record ("operations.averageSpeedKmh"). */
  constructor(message: string, readonly status: number, readonly fields: Record<string, string[]> = {}) { super(message); }
}

export let session = readSession();
export function setSession(next: Session | null) { session = next; saveSession(next); }
let onExpired: () => void = () => undefined;
export function whenExpired(fn: () => void) { onExpired = fn; }

export async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  init = { ...init, ...(init.method && init.method !== "GET" && init.body === undefined ? { body: {} } : {}) };
  const res = await fetch(`/api/v1/platform${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(session ? { Authorization: `Bearer ${session.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && session) { session = null; saveSession(null); onExpired(); }
  if (!res.ok) {
    const raw = body.error?.details as Record<string, unknown> | undefined;
    // Two shapes: { field: [messages] }, or a schema's { body: { fieldErrors: { field: [messages] } } }.
    const nested = raw?.body as { fieldErrors?: Record<string, string[]> } | undefined;
    const details: Record<string, string[]> = Object.fromEntries(Object.entries(nested?.fieldErrors ?? raw ?? {}).filter(([, v]) => Array.isArray(v)) as [string, string[]][]);
    const first = Object.values(details).flat().find((v) => typeof v === "string");
    throw new PlatformError(body.error?.message && first && !String(body.error.message).includes(first) ? `${body.error.message}: ${first}` : body.error?.message ?? res.statusText, res.status, details);
  }
  return body.data as T;
}

export const PURPOSE: Record<Purpose, string> = { demo: "Demonstration", trial: "Trial", production: "Live" };
export const when = (iso: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
export const appAddress = (slug: string) => `${location.origin}/?company=${slug}`;


export const ROLE_WORDS: Record<DeveloperRole, string> = { owner: "Owner", admin: "Admin", support: "Support", viewer: "Viewer" };
const RANK: Record<DeveloperRole, number> = { viewer: 0, support: 1, admin: 2, owner: 3 };
/** Whether a developer's platform role reaches what an action needs (the server checks too). */
export const may = (d: Pick<Developer, "role">, need: DeveloperRole) => RANK[d.role] >= RANK[need];
export const STANDING: Record<Standing, string> = { active: "Active", "read-only": "Read-only", suspended: "Suspended" };
export const LIMIT_WORDS: Record<LimitKey, string> = { users: "Active users", vehicles: "Trucks", drivers: "Drivers", branches: "Branches" };
export const LOCK_WORDS: Record<LockKey, [string, string]> = {
  areas: ["Areas switched on", "Which parts of the app are on."],
  brand: ["Brand", "Product name, logo, colours, watermark."],
  regional: ["Regional settings", "Country, time zone, date format, units."],
  workspace: ["Desks, stages and words", "What each desk sees, optional stages, the company's own words."],
  roles: ["Roles", "Making or changing roles and their permissions."],
  connections: ["Connections", "E-mail, WhatsApp, SMS, storage, maps and the rest."],
};
/** Downloads a JSON answer as a file, with the developer's token. */
export async function download(path: string, filename: string) {
  const res = await fetch(`/api/v1/platform${path}`, { headers: session ? { Authorization: `Bearer ${session.token}` } : {} });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message ?? res.statusText);
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}
/** Opens the company in a new tab with a sign-in the platform made (support), kept under its code on this device. The tab shows a bar while it lasts. */
export function openCompany(s: { company: string; accessToken: string; refreshToken: string }) {
  try { localStorage.setItem(`fleet.fleet.session.${s.company}`, JSON.stringify({ accessToken: s.accessToken, refreshToken: s.refreshToken })); } catch { /* private mode */ }
  window.open(appAddress(s.company), "_blank", "noopener");
}
