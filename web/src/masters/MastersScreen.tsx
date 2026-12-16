import { fullDate, moment } from "../ui/format";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowDown, ArrowUp, ChevronLeft, History, Link2, Plus, RotateCcw, Search, Settings2, Trash2, Upload } from "lucide-react";
import { api, ApiError, request } from "../api/client";
import type { Rec } from "../api/adapter";
import { can } from "../api/session";
import { useApp } from "../store";
import { Button, ChoiceChips, Drawer, Empty, Field, FieldGroup, Status, Switch, SwitchField, UnitInput } from "../ui/kit";
import { COMING_SOON_MASTERS, ComingSoonTag } from "../ui/comingSoon";
import { WorkspacePanel } from "./WorkspacePanel";
import { InstallationPanel } from "./Installation";
import { CompanyPanel } from "./CompanyPanel";
import { FreightSettings } from "./FreightSettings";
import { TariffEditor } from "./TariffEditor";
import { DriverAccess } from "./DriverAccess";
import { UserAccess } from "./UserAccess";
import { PermissionMatrix } from "./PermissionMatrix";
import { RateFeed } from "./RateFeed";
import { MoneySettings } from "../billing/MoneySettings";
import { ImportDialog } from "./ImportDialog";
import { CompanyDataPage } from "./CompanyData";
import { CompanySetup, useReadiness } from "./CompanySetup";
import MessagingSettings from "../settings/MessagingSettings";
import ConnectionsSettings from "../settings/ConnectionsSettings";
import WhatsAppTemplates from "../settings/WhatsAppTemplates";
import { AUDIT_VIEW, choiceName, fieldName, fieldTitle, label, short, shown, singular, wantsAuditLog } from "./history";
import { AuditLog } from "./AuditLog";
import { PlaceFinder } from "./PlaceFinder";
import { Customise } from "./Customise";
import { FileChip, FileField, type FileTarget, type FileValue } from "./FileField";
import { CompanyFieldEditor, FieldEditor, specLine, type FieldSpec } from "./FieldEditor";
import { FIELD_TYPES, isFileType } from "./fieldTypes";

export { label };

/**
 * One screen for every master, built from GET /meta/masters: groups, fields, links, choices and the
 * caller's permissions. Masters, custom fields and custom masters added later appear without code changes.
 * A few masters add their own actions on top (pairings, numbering series, message templates, trucks' place).
 */

type Def = Rec;
type Schema = Rec;

const useMasters = () => useQuery({ queryKey: ["meta-masters"], queryFn: () => api<Def[]>("/meta/masters"), staleTime: 5 * 60_000 });
const OBJECT_ID = "^[0-9a-fA-F]{24}$";
/** A list's choices in the company's order, without the ones it retired, except any the record already holds. */
const offeredChoices = (info: Rec | undefined, codeOrder: string[], current: unknown) => {
  const held = new Set((Array.isArray(current) ? current : [current]).filter((v): v is string => typeof v === "string"));
  const retired = new Set((info?.retiredChoices as string[] | undefined) ?? []);
  return ((info?.enum as string[] | undefined) ?? codeOrder).filter((o) => !retired.has(o) || held.has(o));
};
/** A new record starts with the company's default values (#65), nested ones included. */
const companyDefaults = (def: Def): Rec => {
  const out: Rec = {};
  const creatable = new Set(Object.keys(((def.createSchema as Rec | undefined)?.properties as Rec | undefined) ?? {}));
  for (const f of (def.fields as Rec[]) ?? []) {
    // A new record starts from what the server would save (#368): A4, portrait, logo on, unless the company chose otherwise.
    const own = f.default;
    if (f.companyDefault === undefined && ["string", "number", "boolean"].includes(typeof own) && !String(f.path).includes(".") && creatable.has(String(f.path))) {
      out[String(f.path)] = own;
      continue;
    }
    if (f.companyDefault === undefined) continue;
    const parts = String(f.path).split(".");
    let node = out;
    for (const p of parts.slice(0, -1)) node = (node[p] ??= {}) as Rec;
    node[parts.at(-1)!] = f.companyDefault;
  }
  return out;
};
/** Free text that runs to sentences or paragraphs: a box several lines tall, whatever its length limit. */
const LONG_TEXT = new Set(["body", "description", "notes", "address", "instructions", "message"]);
/** In a list of entries, the field that holds an entry's position (1, 2, 3…), filled in from its place in the list. */
const POSITION_KEY = "level";
const BASE_KEYS = new Set(["status", "validFrom", "validTo", "branchIds", "tags", "notes", "externalRefs", "attachments", "custom"]);

/** The master last open in this tab, so a reload comes back to it. */
const OPEN = "fleet.masters.open";
const remembered = () => { try { return sessionStorage.getItem(OPEN); } catch { return null; } };
const remember = (key: string) => { try { sessionStorage.setItem(OPEN, key); } catch { /* private mode: nothing to keep */ } };

/** How often each master was opened on this device, for the short list at the top. */
const USES = "fleet.masters.uses";
const STARTERS = ["parties", "places", "products", "vehicles", "drivers", "routes"];
const usesSoFar = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(USES) ?? "{}") as Record<string, number>; } catch { return {}; } };
const countUse = (key: string) => { try { const uses = usesSoFar(); localStorage.setItem(USES, JSON.stringify({ ...uses, [key]: (uses[key] ?? 0) + 1 })); } catch { /* private mode: the starters stay */ } };

/** Records filled in step by step, and the steps where a company field can be asked (#67). The API holds the same list. */
export const OPERATIONAL_RECORDS = [
  { key: "trips", label: "Trips", steps: [{ value: "create", label: "Created" }, { value: "dispatch", label: "Dispatched" }, { value: "close", label: "Closed" }] },
  { key: "consignments", label: "Loads", steps: [{ value: "loading", label: "Loaded" }, { value: "delivery", label: "Delivered" }] },
  { key: "fund-requests", label: "Fuel and cash requests", steps: [{ value: "ask", label: "Asked for" }, { value: "approve", label: "Approved" }, { value: "pay", label: "Paid" }] },
  { key: "expenses", label: "Expenses", steps: [{ value: "submit", label: "Recorded" }, { value: "approve", label: "Approved" }] },
  { key: "settlements", label: "Settlements", steps: [{ value: "post", label: "Posted" }] },
  { key: "nominations", label: "Nominations", steps: [{ value: "create", label: "Created" }] },
];

export function MastersScreen({ initialEntity, initialId }: { initialEntity?: string; initialId?: string }) {
  const { me } = useApp();
  const masters = useMasters();
  const customMasters = useQuery({ queryKey: ["custom-masters"], queryFn: () => api<Rec[]>("/custom-masters", { query: { limit: 100 } }) });
  const [selected, setSelectedState] = useState<string>(() => (wantsAuditLog() ? AUDIT_VIEW : initialEntity && !initialEntity.includes(":") ? initialEntity : remembered() ?? "vehicles"));
  // A record opened from the audit log or the Maintenance desk.
  const [openId, setOpenId] = useState<string | undefined>(initialId);
  // A company that isn't ready for its first trip opens on "Set up the company", unless someone chose a page or followed a link.
  const readiness = useReadiness();
  const [opened, setOpened] = useState(Boolean(initialEntity || remembered() || wantsAuditLog()));
  // On a phone the list of masters is a page of its own; choosing one shows it full width, with a way back.
  const [browsing, setBrowsing] = useState(!initialEntity && !wantsAuditLog());
  useEffect(() => {
    if (!opened && readiness.data && !readiness.data.ready && can(me, "company", "read")) { setSelectedState("setup"); setOpened(true); setBrowsing(false); }
  }, [opened, readiness.data, me]);
  const setSelected = (key: string, id?: string) => {
    setSelectedState(key);
    setOpenId(id);
    remember(key);
    countUse(key);
    setOpened(true);
    setBrowsing(false);
    // Leaving the audit log drops its filters from the address bar.
    if (key !== AUDIT_VIEW && location.search) history.replaceState(null, "", location.pathname);
  };
  const [filter, setFilter] = useState("");
  // A master the company hid stays reachable for whoever can customise it, so it can be shown again.
  const defs = (masters.data ?? []).filter((d) => d.key !== "custom-records" && d.permissions?.read && (!d.hidden || can(me, "company", "update")));
  const groups = useMemo(() => {
    const out = new Map<string, Def[]>();
    for (const d of defs) if (filter ? true : !COMING_SOON_MASTERS[d.key]) if (!filter || `${d.label} ${d.description}`.toLowerCase().includes(filter.toLowerCase())) out.set(d.group, [...(out.get(d.group) ?? []), d]);
    return [...out.entries()];
  }, [defs, filter]);
  // The few this person opens, or the ones every company starts with until they have opened some (#196).
  const often = useMemo(() => {
    const uses = usesSoFar();
    const opened = defs.filter((d) => uses[d.key]).sort((a, b) => uses[b.key]! - uses[a.key]!);
    return [...opened, ...STARTERS.map((k) => defs.find((d) => d.key === k)).filter((d): d is Def => Boolean(d) && !opened.includes(d!))].slice(0, 6);
  }, [masters.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (masters.isLoading) return <p className="muted">Loading the masters…</p>;
  if (masters.error) return <Empty title="Could not load the masters">{(masters.error as Error).message}</Empty>;
  const custom = selected.startsWith("custom:") ? customMasters.data?.find((c) => `custom:${c.id}` === selected) : undefined;
  const def = defs.find((d) => d.key === selected) ?? defs[0];
  return (
    <div className={browsing ? "masters browsing" : "masters"}>
      <aside className="masters-nav" aria-label="Masters">
        <label className="search">
          <Search size={15} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a master" />
        </label>
        {!filter && often.length > 0 && (
          <section>
            <h3>Used most</h3>
            {often.map((d) => <button key={d.key} title={String(d.label)} className={d.key === selected ? "on" : ""} onClick={() => setSelected(d.key)}>{d.label}</button>)}
          </section>
        )}
        {(() => {
          // Settings pages that are not masters: the company, and how messages are sent (#19).
          const pages = [
            { key: "setup", label: "Ready for a first trip", badge: readiness.data?.missing.length ?? 0, show: can(me, "company", "read") },
            { key: "company-data", label: "Company data", show: defs.some((d) => d.permissions?.create && !d.managed?.create) },
            { key: "company", label: "Company", show: can(me, "company", "read") },
            { key: "freight", label: "Freight", show: can(me, "company", "read") },
            { key: "workspace", label: "Words, stages and desks", show: can(me, "company", "read") },
            { key: "installation", label: "This installation", show: can(me, "company", "read") },
            { key: "messaging", label: "Sending messages", show: can(me, "connections", "read") },
            { key: AUDIT_VIEW, label: "Audit log", show: can(me, "audit-logs", "read") },
          ].filter((p) => p.show && (!filter || p.label.toLowerCase().includes(filter.toLowerCase())));
          return pages.length > 0 && (
            <section>
              <h3>Organisation</h3>
              {pages.map((p) => (
                <button key={p.key} title={p.label} className={selected === p.key ? "on" : ""} onClick={() => setSelected(p.key)}>
                  {p.label}{"badge" in p && p.badge ? <b className="setup-badge" aria-label={`${p.badge} steps missing`}>{p.badge}</b> : null}
                </button>
              ))}
            </section>
          );
        })()}
        {groups.map(([group, list]) => (
          <section key={group}>
            <h3>{group}</h3>
            {list.map((d) => (
              <button key={d.key} title={String(d.label)} className={d.key === selected ? "on" : ""} onClick={() => setSelected(d.key)}>{d.label}{d.hidden && <span className="muted"> · hidden</span>}{COMING_SOON_MASTERS[d.key] && <> <ComingSoonTag /></>}</button>
            ))}
          </section>
        ))}
        {(customMasters.data ?? []).length > 0 && (
          <section>
            <h3>Your own records</h3>
            {customMasters.data!.filter((c) => c.status === "active").map((c) => (
              <button key={c.id} className={`custom:${c.id}` === selected ? "on" : ""} onClick={() => setSelected(`custom:${c.id}`)}>{c.name}</button>
            ))}
          </section>
        )}
      </aside>
      <section className="masters-main">
        <button className="masters-back link-btn" onClick={() => { setBrowsing(true); window.scrollTo({ top: 0 }); }}><ChevronLeft size={16} /> All masters</button>
        {selected === "setup" ? <CompanySetup defs={defs} onOpen={(key) => setSelected(key)} />
          : selected === "company-data" ? <CompanyDataPage />
          : selected === "company" ? <CompanyPanel />
          : selected === "freight" ? <FreightSettings />
          : selected === "workspace" ? <WorkspacePanel />
          : selected === "installation" ? <InstallationPanel />
          : selected === "messaging" ? <MessagingSettings onOpenConnections={() => setSelected("connections")} />
          : selected === "connections" && can(me, "connections", "read") ? <ConnectionsSettings onOpenTemplates={() => setSelected("whatsapp-templates")} />
          : selected === "whatsapp-templates" && can(me, "connections", "read") ? <WhatsAppTemplates onBack={() => setSelected("connections")} />
          : selected === AUDIT_VIEW && can(me, "audit-logs", "read") ? <AuditLog onOpen={(entity, id) => setSelected(entity, id)} />
          : custom ? <CustomRecords master={custom} defs={defs} />
          : def && COMING_SOON_MASTERS[def.key] ? <Empty title={`${def.label}: coming soon`}>{COMING_SOON_MASTERS[def.key]}</Empty>
          : def ? <Records key={`${def.key}-${openId ?? ""}`} def={def} defs={defs} openId={openId} />
          : can(me, "audit-logs", "read") ? <AuditLog onOpen={(entity, id) => setSelected(entity, id)} /> : null}
      </section>
    </div>
  );
}

/* ---------- Lists ---------- */

function Records({ def, defs, openId }: { def: Def; defs: Def[]; openId?: string }) {
  const [search, setSearch] = useState("");
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState<string>(def.defaultSort ?? def.sortFields[0]);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | "new" | null>(openId ?? null);
  const { me } = useApp();
  // The master of masters (#65): shaping this master, and adding or editing the company's own fields on it.
  const [customising, setCustomising] = useState(false);
  const [fieldEdit, setFieldEdit] = useState<{ id?: string } | null>(null);
  const fieldDefs = defs.find((d) => d.key === "field-definitions");
  const rows = useQuery({
    queryKey: ["records", def.key, search, status, sort, page],
    queryFn: () => request<Rec[]>(`/${def.key}`, { query: { search: search.trim() || undefined, status: status || undefined, sort, page, limit: 25 } }),
  });
  const columns = listColumns(def);
  // A tariff's charge lines need the width of the page, not a drawer (design 3.11.9).
  if (def.key === "tariffs" && open) return <TariffEditor def={def} defs={defs} id={open === "new" ? undefined : open} onClose={() => setOpen(null)} />;
  return (
    <div className="desk">
      <header className="masters-head">
        <div className="masters-title">
          <h2>{def.label}</h2>
          {def.description && <p>{def.description}</p>}
        </div>
        {(can(me, "company", "update") || creatable(def)) && <div className="row-actions">
          {can(me, "company", "update") && <Button onClick={() => setCustomising(true)}><Settings2 size={15} /> Customise</Button>}
          {creatable(def) && !def.managed?.create && <Button onClick={() => setImporting(true)}><Upload size={15} /> Import</Button>}
          {creatable(def) && (
            <Button tone="primary" onClick={() => setOpen("new")}><Plus size={16} /> New {def.singular.toLowerCase()}</Button>
          )}
        </div>}
      </header>
      {def.key === "exchange-rates" && <RateFeed />}
      {def.key === "exchange-rates" && <MoneySettings billing={false} />}
      {importing && <ImportDialog master={def.key} label={def.label} onClose={() => setImporting(false)} />}
      <div className="desk-tools">
        <label className="search">
          <Search size={15} />
          <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder={`Search ${def.label.toLowerCase()}`} />
        </label>
        <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
          <option value="">Active and inactive</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
        <select className="input" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          {(def.sortFields as string[]).flatMap((f) => [f, `-${f}`]).map((s) => <option key={s} value={s}>{label(s.replace(/^-/, ""))}{s.startsWith("-") ? " (descending)" : ""}</option>)}
        </select>
      </div>
      {rows.error ? <Empty title="Could not load">{(rows.error as Error).message}</Empty> : (
        <div className="table-frame">
          <table className="table">
            <thead><tr>{columns.map((c) => <th key={c.path}>{c.label}</th>)}<th>Status</th></tr></thead>
            <tbody>
              {(rows.data?.data ?? []).map((r) => (
                <tr key={r.id} onClick={() => setOpen(r.id)} className="clickable">
                  {columns.map((c) => <td key={c.path}><Value value={get(r, c.path)} field={c.field} defs={defs} /></td>)}
                  <td><Status tone={r.status === "active" ? "ok" : r.status === "archived" ? "mute" : "wait"}>{label(String(r.status))}</Status></td>
                </tr>
              ))}
              {!rows.data && <tr><td colSpan={columns.length + 1} className="muted">Loading…</td></tr>}
              {rows.data && !rows.data.data.length && <tr><td colSpan={columns.length + 1} className="muted">{search.trim() || status ? `No ${def.label.toLowerCase()} match. Clear the search or choose another status.` : `No ${def.label.toLowerCase()} yet.`}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {rows.data?.meta && rows.data.meta.totalPages > 1 && (
        <div className="pager">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span className="muted">Page {page} of {rows.data.meta.totalPages} · {rows.data.meta.total} records</span>
          <Button size="sm" disabled={!rows.data.meta.hasNextPage} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
      {open && <RecordDrawer def={def} defs={defs} id={open === "new" ? undefined : open} onClose={() => setOpen(null)} />}
      {customising && !fieldEdit && <Customise def={def} onClose={() => setCustomising(false)} onEditField={(id) => setFieldEdit({ id })} />}
      {fieldEdit && fieldDefs && (
        <Drawer open title={fieldEdit.id ? "Change a field" : `Add a field to ${String(def.label).toLowerCase()}`} onClose={() => setFieldEdit(null)} width={760}>
          <CompanyFieldEditor entity={def.key} entityLabel={String(def.label)} field={fieldEdit.id ? { id: fieldEdit.id } : undefined} defs={defs} onSaved={() => setFieldEdit(null)} onCancel={() => setFieldEdit(null)} />
        </Drawer>
      )}
    </div>
  );
}

function listColumns(def: Def) {
  // The company's own fields can be list columns too (#97): a picture field shows as a small picture.
  const own: Rec[] = ((def.customFields ?? []) as Rec[]).map((f) => ({ ...f, path: `custom.${f.key}`, label: f.label, company: true }));
  const fields = [...(def.fields as Rec[]), ...own];
  const top = (p: string) => !p.includes(".");
  const title = fields.find((f) => f.path === def.titleField);
  const code = def.titleField !== "code" ? fields.find((f) => f.path === "code") : undefined;
  // A master may name its own list columns; otherwise required fields and links to other masters.
  const named = ((def.columns ?? []) as string[]).map((p) => fields.find((f) => f.path === p)).filter(Boolean) as Rec[];
  const extra = named.length ? named : fields.filter((f) => top(f.path) && f.group === "master" && !f.hidden && f.type !== "object" && !f.array && f.path !== def.titleField && f.path !== "code" && (f.required || f.ref || f.enum)).slice(0, 3);
  return [title, code, ...extra].filter(Boolean).map((f) => ({ path: f!.path as string, label: (def.key === "field-definitions" && SPEC_LABEL[String(f!.path)]) || String(f!.label ?? f!.path.split(".").map(label).join(" ")), field: f! }));
}

/**
 * Masters whose create is a custom endpoint at the same path that still takes the create schema
 * (users: an empty password sends an invitation e-mail instead; pairings: truck, trailer and start).
 */
const CREATES_AT_ROOT = new Set(["users", "pairings"]);
const creatable = (def: Def) => Boolean(def.permissions?.create && (!def.managed?.create || CREATES_AT_ROOT.has(def.key)));
/** Write-only fields: offered when creating, never shown on an existing record. */
const WRITE_ONLY = new Set(["password"]);

/* ---------- One record ---------- */

/** What the server refused, by field path, so each problem shows on its own field (#102). */
const FormProblems = createContext<Record<string, string>>({});
const WRAPPERS = new Set(["body", "data", "formErrors", "fieldErrors", "references"]);
function problemsOf(details: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (!details || typeof details !== "object" || Array.isArray(details)) return out;
  for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
    // "fields" lists the keys of a clash (#367): the error's own message says what is wrong.
    if (k === "currentVersion" || k === "usage" || (k === "fields" && !prefix)) continue;
    if (WRAPPERS.has(k)) { problemsOf(v, prefix, out); continue; }
    const path = `${prefix}${k}`;
    if (typeof v === "string") out[path] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") out[path] = v[0];
    else problemsOf(v, `${path}.`, out);
  }
  return out;
}

function RecordDrawer({ def, defs, id, onClose, initial, onCreated }: { def: Def; defs: Def[]; id?: string; onClose: () => void; initial?: Rec; onCreated?: (id: string) => void }) {
  const client = useQueryClient();
  const { refreshReference, toast } = useApp();
  const record = useQuery({ queryKey: ["record", def.key, id], queryFn: () => api<Rec>(`/${def.key}/${id}`), enabled: Boolean(id) });
  const [tab, setTab] = useState<"details" | "usage" | "history">("details");
  const [draft, setDraft] = useState<Rec | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<null | "archive" | "delete">(null);
  const [reason, setReason] = useState("");
  const [problems, setProblems] = useState<Record<string, string>>({});
  // Adding a field from the record itself (#97): the editor opens beside the form, which keeps what was typed.
  const { me } = useApp();
  const [addingField, setAddingField] = useState(false);
  const canSensitive = Boolean(def.permissions?.sensitive);
  const writable = !id ? creatable(def) : def.permissions?.update && !def.managed?.update && record.data?.status !== "archived" && !record.data?.isSystem;
  const base = id ? record.data : undefined;
  const value = draft ?? (base ? pick(base, def.createSchema) : { ...companyDefaults(def), ...initial });
  const done = async (message: string) => {
    toast(message);
    await client.invalidateQueries({ queryKey: ["records", def.key] });
    await client.invalidateQueries({ queryKey: ["record", def.key, id] });
    // Custom fields and custom masters change the forms themselves.
    if (["field-definitions", "custom-masters", "lists"].includes(def.key)) await client.invalidateQueries({ queryKey: ["meta-masters"] });
    refreshReference();
  };
  const act = async (fn: () => Promise<unknown>, message: string | ((result: unknown) => string), close = false) => {
    setBusy(true);
    setProblems({});
    try {
      const result = await fn();
      await done(typeof message === "string" ? message : message(result));
      setDraft(null);
      setAsking(null);
      setReason("");
      if (close) onClose();
    } catch (err) {
      const marked = err instanceof ApiError ? problemsOf(err.details) : {};
      setProblems(marked);
      // Each problem by the field's own name, and marked on the field.
      const named = Object.entries(marked).map(([p, m]) => `${fieldTitle(def, p)}: ${m}`);
      toast(err instanceof ApiError ? (named.length > 1 ? `${named.length} fields need attention. They are marked in the form.` : named.length ? named[0]! : err.message) : "That didn't work.", "error");
      // The first one comes into view, ready to be put right (#179).
      if (named.length) setTimeout(() => {
        const first = document.querySelector<HTMLElement>(".drawer .field-problem");
        first?.scrollIntoView({ block: "center" });
        first?.closest(".field")?.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
      });
    } finally {
      setBusy(false);
    }
  };
  const save = () => act(async () => {
    const body = withoutHidden(clean(value), def, canSensitive);
    if (!id) return api<Rec>(`/${def.key}`, { method: "POST", body });
    const before = withoutHidden(clean(pick(base!, def.createSchema)), def, canSensitive);
    const changes: Rec = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(body)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(body[key])) changes[key] = body[key] === undefined ? null : body[key];
    }
    if (!Object.keys(changes).length) return;
    return api(`/${def.key}/${id}`, { method: "PATCH", body: { ...changes, version: base!.version } });
  }, (result) => {
    if (id) return `${def.singular} saved`;
    const createdId = (result as Rec | undefined)?.id ?? ((result as Rec | undefined)?.user as Rec | undefined)?.id;
    if (createdId) onCreated?.(String(createdId));
    // A user created without a password is sent an invitation to set one.
    const invitation = (result as Rec | undefined)?.invitation as Rec | undefined;
    if (!invitation) return `${def.singular} created`;
    return invitation.sent ? `${def.singular} created. An invitation to set a password went to ${String((result as Rec).user?.email ?? "them")}.`
      : `${def.singular} created, but the invitation e-mail could not be sent. Open the user and set a password, or check the e-mail settings.`;
  }, !id);
  const title = id ? (base ? `${def.key === "pairings" ? "Pairing from " : ""}${titleOf(base, def)}` : def.singular) : `New ${def.singular.toLowerCase()}`;
  return (
    <Drawer
      open
      title={title}
      onClose={onClose}
      width={addingField ? 1240 : def.key === "roles" ? 900 : 720}
      footer={
        asking === "archive" ? (
          <>
            <input className="input drawer-reason" autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Why is it being archived? (optional)" aria-label="Reason for archiving" />
            <Button tone="quiet" disabled={busy} onClick={() => setAsking(null)}>Cancel</Button>
            <Button tone="primary" busy={busy} onClick={() => act(() => api(`/${def.key}/${id}/archive`, { method: "POST", body: reason.trim() ? { reason: reason.trim() } : {} }), "Archived")}><Archive size={15} /> Archive</Button>
          </>
        ) : asking === "delete" ? (
          <>
            <span className="drawer-ask">Delete this {def.singular.toLowerCase()} for good? Only records nothing uses can be deleted.</span>
            <Button tone="quiet" disabled={busy} onClick={() => setAsking(null)}>Cancel</Button>
            <Button tone="danger" busy={busy} onClick={() => act(() => api(`/${def.key}/${id}`, { method: "DELETE" }), "Deleted", true)}><Trash2 size={15} /> Delete</Button>
          </>
        ) : (
          <>
            {id && def.permissions?.archive && !def.managed?.archive && base && !base.isSystem && (base.status === "archived"
              ? <Button tone="quiet" disabled={busy} onClick={() => act(() => api(`/${def.key}/${id}/restore`, { method: "POST" }), "Restored")}><RotateCcw size={15} /> Restore</Button>
              : <Button tone="quiet" disabled={busy} onClick={() => setAsking("archive")}><Archive size={15} /> Archive</Button>)}
            {id && def.permissions?.delete && !def.managed?.delete && !base?.isSystem && (
              <Button tone="danger" disabled={busy} onClick={() => setAsking("delete")}><Trash2 size={15} /> Delete</Button>
            )}
            <span className="spacer" />
            {writable && <Button tone="primary" busy={busy} onClick={save}>{id ? "Save" : "Create"}</Button>}
          </>
        )
      }
    >
      {id && (
        <div className="seg-tabs" role="tablist">
          {(["details", "usage", "history"] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{label(t)}</button>)}
        </div>
      )}
      {id && record.isLoading && <p className="muted">Loading…</p>}
      {tab === "details" && (!id || base) && (
        <>
          {base?.isSystem && <p className="drawer-note">A built-in role: it can't be changed. Make a copy to give a job its own permissions.</p>}
          {base?.status === "archived" && (
            <p className="drawer-note">
              Archived{base.archivedAt ? ` on ${fullDate(String(base.archivedAt))}` : ""}{base.archiveReason ? `: ${base.archiveReason}` : ""}. Restore it to make changes.
            </p>
          )}
          <FormProblems.Provider value={problems}>
          <div className={addingField ? "record-split" : undefined}>
            <div>
              <Extras def={def} id={id} record={base} />
              {def.key === "places" && writable && <PlaceFinder value={value} onChange={setDraft} />}
              <SchemaForm schema={id ? withoutWriteOnly(def.createSchema) : def.createSchema} def={def} defs={defs} value={value} onChange={setDraft} readOnly={!writable} canSensitive={canSensitive} editing={Boolean(id)} recordId={id} />
              {writable && def.customFieldsAllowed !== false && can(me, "field-definitions", "create") && !addingField && (
                <div className="add-field-row"><Button size="sm" tone="quiet" onClick={() => setAddingField(true)}><Plus size={14} /> Add a field to {String(def.label).toLowerCase()}</Button></div>
              )}
            </div>
            {addingField && (
              <aside aria-label="Add a field">
                <h3>Add a field to {String(def.label).toLowerCase()}</h3>
                <CompanyFieldEditor entity={def.key} entityLabel={String(def.label)} defs={defs} onSaved={() => setAddingField(false)} onCancel={() => setAddingField(false)} />
              </aside>
            )}
          </div>
          </FormProblems.Provider>
        </>
      )}
      {tab === "usage" && id && <Usage def={def} id={id} />}
      {tab === "history" && id && <HistoryList def={def} id={id} />}
    </Drawer>
  );
}

/**
 * A new record of one master, opened from a desk's form (#116): the same form as Masters, and the new record is
 * picked in the form that asked for it. `initial` fills what the form already knows, such as a customer's role.
 */
export function QuickAdd({ master, what, initial, onCreated, onClose }: { master: string; what?: string; initial?: Rec; onCreated: (id: string) => void; onClose: () => void }) {
  const masters = useMasters();
  const def = masters.data?.find((d) => d.key === master);
  // Not yet loaded, or a master this person can't see: nothing opens.
  if (!masters.data || !def) return null;
  return <RecordDrawer def={what ? { ...def, singular: what } : def} defs={masters.data} onClose={onClose} initial={initial} onCreated={onCreated} />;
}

/** A message template filled with sample values, shown the way the person would receive it. */
/** "142 characters, 1 SMS" — and a warning when it becomes 2 or more billed messages (#369). */
function smsLength(sms: Rec) {
  const segments = Number(sms.segments ?? 1);
  const chars = Number(sms.characters ?? 0);
  const special = sms.encoding === "UCS-2" ? " It has characters outside the basic SMS set, so each SMS holds 70 instead of 160." : "";
  return `${chars} characters, ${segments} SMS${segments > 1 ? ` (billed as ${segments} messages)` : ""}.${special}`;
}

function TemplatePreview({ preview }: { preview: Rec }) {
  if (preview.error) return <p className="signin-error">{String(preview.error)}</p>;
  return (
    <div className="template-preview">
      <p className="muted">{label(String(preview.channel ?? ""))}{preview.delivery ? ` · sent by ${String(preview.delivery)}` : ""}</p>
      {Boolean(preview.subject) && <strong>{String(preview.subject)}</strong>}
      <p className="template-body">{String(preview.body ?? "")}</p>
      {(preview.buttons as Rec[] | undefined)?.length ? <div className="row-actions">{(preview.buttons as Rec[]).map((b, i) => <span key={i} className="chip">{String(b.label ?? b.text ?? b)}</span>)}</div> : null}
      {preview.sms ? <p className="muted small">{smsLength(preview.sms as Rec)}</p> : null}
      {(preview.notForEvent as string[] | undefined)?.length ? <p className="signin-error">Not filled in for "{String(preview.eventLabel ?? preview.event)}", so it would be blank: {(preview.notForEvent as string[]).map((n) => `{{${n}}}`).join(", ")}. Take it out of the template.</p> : null}
      {(preview.sampleValuesUsedFor as string[] | undefined)?.length ? <p className="muted small">Sample values for: {(preview.sampleValuesUsedFor as string[]).join(", ")}</p> : null}
    </div>
  );
}

/** Actions some masters add beyond create, edit, archive and delete. */
function Extras({ def, id, record }: { def: Def; id?: string; record?: Rec }) {
  const { data, me, toast, refreshReference } = useApp();
  const client = useQueryClient();
  const [preview, setPreview] = useState<string>("");
  if (!id || !record) return null;
  if (def.key === "pairings" && record.open !== false && !record.to)
    return <div className="extra"><Button size="sm" onClick={async () => { try { await api(`/pairings/${id}/end`, { method: "POST", body: { reason: "Ended from Masters" } }); toast("Pairing ended"); await client.invalidateQueries({ queryKey: ["records", "pairings"] }); await client.invalidateQueries({ queryKey: ["record", "pairings", id] }); refreshReference(); } catch (e) { toast((e as Error).message, "error"); } }}>End this pairing</Button></div>;
  if (def.key === "numbering-series")
    return <div className="extra"><Button size="sm" onClick={async () => setPreview(`Next: ${(await api<Rec>(`/numbering-series/${id}/preview`)).next}`)}>Preview the next number</Button> <span className="mono">{preview}</span></div>;
  if (def.key === "message-templates")
    return (
      <div className="extra">
        <Button size="sm" onClick={async () => { try { setPreview(JSON.stringify(await api(`/message-templates/${id}/preview`, { method: "POST", body: {} }))); } catch (e) { setPreview(JSON.stringify({ error: (e as Error).message })); } }}>Preview with sample values</Button>
        {preview && <TemplatePreview preview={JSON.parse(preview) as Rec} />}
      </div>
    );
  if (def.key === "roles" && record.isSystem && def.permissions?.create)
    return <div className="extra"><Button size="sm" onClick={async () => {
      try {
        const copy = await api<Rec>("/roles", { method: "POST", body: { key: `${record.key}-copy-${Date.now().toString(36).slice(-4)}`, name: `${record.name} (copy)`, description: record.description, permissions: record.permissions } });
        toast(`"${copy.name}" created. Open it from the list to change its permissions.`);
        await client.invalidateQueries({ queryKey: ["records", "roles"] });
      } catch (e) { toast((e as Error).message, "error"); }
    }}>Make a copy</Button></div>;
  if (def.key === "users") return <UserAccess userId={id} record={record} />;
  if (def.key === "drivers") return <DriverAccess driverId={id} phone={String(record.whatsapp ?? record.phone ?? "")} />;
  if (def.key === "vehicles" && can(me, "vehicle-states", "update")) {
    const truck = data.trucks.find((t) => t.id === id);
    return <TruckNow truckId={id} placeId={truck?.placeId ?? ""} fuelL={truck?.fuelL ?? 0} tankL={truck?.tankL ?? 0} places={data.places} onSave={(placeId, fuelL) => void saveState(id, placeId, fuelL, toast)} />;
  }
  return null;
}

async function saveState(vehicleId: string, placeId: string, fuelL: number, toast: (t: string, tone?: "ok" | "error") => void) {
  try {
    await api(`/vehicle-states/${vehicleId}`, { method: "PUT", body: { ...(placeId ? { placeId } : {}), fuelL } });
    toast("Truck updated");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** Where a truck is and how much fuel it has: kept with the trips, corrected here when the truck is off the road. */
function TruckNow({ truckId, placeId, fuelL, tankL, places, onSave }: { truckId: string; placeId: string; fuelL: number; tankL: number; places: { id: string; name: string }[]; onSave: (placeId: string, fuelL: number) => void }) {
  const [place, setPlace] = useState(placeId);
  const [fuel, setFuel] = useState(String(fuelL));
  return (
    <fieldset className="form-group extra" key={truckId}>
      <legend>Now</legend>
      <div className="grid-2">
        <Field label="Where it is"><select value={place} onChange={(e) => setPlace(e.target.value)}><option value="">—</option>{places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <Field label={`Fuel in the tank (L)${tankL ? ` of ${tankL}` : ""}`}><input type="number" min={0} value={fuel} onChange={(e) => setFuel(e.target.value)} /></Field>
      </div>
      <Button size="sm" onClick={() => onSave(place, Number(fuel) || 0)}>Save place and fuel</Button>
    </fieldset>
  );
}

function Usage({ def, id }: { def: Def; id: string }) {
  const usage = useQuery({ queryKey: ["usage", def.key, id], queryFn: () => api<Rec>(`/${def.key}/${id}/usage`) });
  if (!usage.data) return <p className="muted">Loading…</p>;
  if (!usage.data.total) return <p className="muted"><Link2 size={14} /> Nothing uses this {def.singular.toLowerCase()}; it can be deleted.</p>;
  return <ul className="plain">{(usage.data.usage as Rec[]).map((u) => <li key={`${u.master}${u.path}`}>{u.count} × {u.label} ({label(u.path)})</li>)}</ul>;
}

function HistoryList({ def, id }: { def: Def; id: string }) {
  const history = useQuery({ queryKey: ["history", def.key, id], queryFn: () => api<Rec[]>(`/${def.key}/${id}/history`, { query: { limit: 50 } }) });
  if (!history.data) return <p className="muted">Loading…</p>;
  return (
    <ol className="history">
      {history.data.map((h) => (
        <li key={h.id}>
          <strong><History size={13} /> {label(h.action)}</strong> <span className="muted">{moment(String(h.at))}{h.actorName ? ` · ${h.actorName}` : ""}</span>
          {h.summary && <div>{h.summary}</div>}
          {(h.changes as Rec[]).filter(shown).slice(0, 8).map((c) => <div key={c.path} className="small">{fieldName(String(c.path), def)}: {short(c.from)} → {short(c.to)}</div>)}
        </li>
      ))}
    </ol>
  );
}

/* ---------- Custom masters ---------- */

function CustomRecords({ master, defs }: { master: Rec; defs: Def[] }) {
  const client = useQueryClient();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState("title");
  const [page, setPage] = useState(1);
  const { toast } = useApp();
  const rows = useQuery({ queryKey: ["custom-records", master.id, search, status, sort, page], queryFn: () => request<Rec[]>(`/custom-masters/${master.id}/records`, { query: { search: search.trim() || undefined, status: status || undefined, sort, page, limit: 25 } }), placeholderData: (before) => before });
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Rec | "new" | null>(null);
  const [draft, setDraft] = useState<Rec>({});
  // Fields with select choices resolved by the API (lists may be beyond this person's reach).
  const described = useQuery({ queryKey: ["custom-fields-of", master.id], queryFn: () => api<Rec[]>(`/custom-masters/${master.id}/fields`) });
  const fields = (described.data ?? master.fields ?? []) as Rec[];
  const save = async () => {
    setBusy(true);
    try {
      if (open === "new") await api(`/custom-masters/${master.id}/records`, { method: "POST", body: { data: clean(draft) } });
      else if (open) await api(`/custom-masters/${master.id}/records/${open.id}`, { method: "PATCH", body: { data: clean(draft), version: open.version } });
      toast("Saved");
      setOpen(null);
      await client.invalidateQueries({ queryKey: ["custom-records", master.id] });
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const [sure, setSure] = useState(false);
  /** Archive, restore or delete the open record; the list and drawer follow. */
  const act = async (path: string, method: "POST" | "DELETE", done: string) => {
    try {
      await api(`/custom-masters/${master.id}${path}`, { method, ...(method === "POST" ? { body: {} } : {}) });
      toast(done);
      setOpen(null);
      setSure(false);
      await client.invalidateQueries({ queryKey: ["custom-records", master.id] });
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  return (
    <div className="desk">
      <header className="masters-head">
        <div className="masters-title"><h2>{master.name}</h2>{master.description && <p>{master.description}</p>}</div>
        <Button tone="primary" onClick={() => { setDraft({}); setOpen("new"); }}><Plus size={16} /> New record</Button>
      </header>
      <div className="desk-tools">
        <label className="search">
          <Search size={15} />
          <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder={`Search ${String(master.name).toLowerCase()}`} />
        </label>
        <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
          <option value="">Active and inactive</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
        <select className="input" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          <option value="title">Name, A to Z</option>
          <option value="-title">Name, Z to A</option>
          <option value="-createdAt">Newest first</option>
          <option value="createdAt">Oldest first</option>
        </select>
      </div>
      {rows.error && <Empty title="Could not load">{(rows.error as Error).message}</Empty>}
      <div className="table-frame">
        <table className="table">
          <thead><tr>{fields.slice(0, 4).map((f) => <th key={f.key}>{f.label}</th>)}<th>Status</th></tr></thead>
          <tbody>
            {rows.data && !rows.data.data.length && <tr><td colSpan={Math.min(fields.length, 4) + 1} className="muted">{search.trim() || status ? "Nothing matches. Clear the search or choose another status." : "No records yet."}</td></tr>}
            {(rows.data?.data ?? []).map((r) => (
              <tr key={r.id} className="clickable" onClick={() => { setDraft(r.data ?? {}); setSure(false); setOpen(r); }}>
                {fields.slice(0, 4).map((f) => <td key={f.key}><Value value={r.data?.[f.key]} field={{ ref: f.referenceMaster, type: f.type, company: true }} defs={defs} /></td>)}
                <td><Status tone={r.status === "active" ? "ok" : "mute"}>{label(String(r.status))}</Status></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.data?.meta && rows.data.meta.totalPages > 1 && (
        <div className="pager">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span className="muted">Page {page} of {rows.data.meta.totalPages} · {rows.data.meta.total} records</span>
          <Button size="sm" disabled={!rows.data.meta.hasNextPage} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
      {open && (
        <Drawer open title={open === "new" ? `New record in ${master.name}` : master.name} onClose={() => setOpen(null)} footer={
          <>
            {open !== "new" && (open.status === "archived"
              ? <Button tone="quiet" onClick={() => void act(`/records/${open.id}/restore`, "POST", "Restored")}><RotateCcw size={15} /> Restore</Button>
              : <Button tone="quiet" onClick={() => void act(`/records/${open.id}/archive`, "POST", "Archived")}><Archive size={15} /> Archive</Button>)}
            {open !== "new" && (sure
              ? <Button tone="danger" onClick={() => void act(`/records/${open.id}`, "DELETE", "Deleted")}><Trash2 size={15} /> Delete for good</Button>
              : <Button tone="danger" onClick={() => setSure(true)}><Trash2 size={15} /> Delete</Button>)}
            <span className="spacer" />
            {(open === "new" || open.status !== "archived") && <Button tone="primary" busy={busy} onClick={save}>Save</Button>}
          </>
        }>
          {open !== "new" && open.status === "archived" && <p className="drawer-note">Archived. Restore it to make changes.</p>}
          <div className="grid-2">
            {fields.map((f) => (
              <CompanyInput key={f.key} field={f} defs={defs} target={{ master: String(master.id) }} value={draft[f.key]} onChange={(v) => setDraft({ ...draft, [f.key]: v })} />
            ))}
          </div>
        </Drawer>
      )}
    </div>
  );
}

/* ---------- Forms from the API's JSON schema ---------- */

/**
 * A field definition (a custom field, or a field of a custom master) has a type; its other settings only
 * apply to some types, so the form shows just those. Names below are what people see.
 */
const FOR_TYPES: Record<string, string[]> = {
  options: ["select", "multi_select"], listId: ["select", "multi_select"], referenceMaster: ["reference"],
  min: ["number"], max: ["number"], maxLength: ["text", "long_text"], pattern: ["text"],
  maxSizeMb: ["image", "document", "files"], maxFiles: ["files"], accept: ["document", "files"], withExpiry: ["document"],
};
const TYPE_LABEL: Record<string, string> = Object.fromEntries(FIELD_TYPES.map((t) => [t.value, t.label]));
const SPEC_LABEL: Record<string, string> = { entity: "Master", listId: "Choices from a list", options: "Choices", referenceMaster: "Links to", maxLength: "Longest text", pattern: "Must match (pattern)", helpText: "Help text", maxSizeMb: "Largest file (MB)", maxFiles: "How many files", accept: "Kinds of file it takes", withExpiry: "It has an expiry date" };
const isFieldSpec = (schema: Schema) => Boolean(schema.properties?.type?.enum?.includes?.("multi_select") && schema.properties?.key && schema.properties?.label);
/** "Union membership no." → "unionMembershipNo", the key a new field is stored under. */
const keyFromLabel = (text: string) => text.trim().replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^[^a-z]+/i, "").replace(/^./, (c) => c.toLowerCase()).slice(0, 40);
const valueFromLabel = (text: string) => text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
const withoutWriteOnly = (schema: Schema): Schema => ({ ...schema, properties: Object.fromEntries(Object.entries((schema.properties ?? {}) as Rec).filter(([k]) => !WRITE_ONLY.has(k))) });
const refOf = (def: Def, path: string) => (def.fields as Rec[]).find((f) => f.path === path)?.ref as string | undefined;
const fieldOf = (def: Def, path: string) => (def.fields as Rec[]).find((f) => f.path === path);
const isSensitive = (def: Def, path: string) => (def.sensitive as string[]).some((s) => s === path || s.startsWith(`${path}.`));

/** Drops `null`/`anyOf` wrappers zod adds for optional and nullable fields. */
function unwrap(schema: Schema): Schema {
  if (schema?.anyOf) {
    const real = (schema.anyOf as Schema[]).filter((s) => s.type !== "null");
    if (real.length === 1) return unwrap(real[0]!);
    if (real.every((s) => s.format === "date" || s.format === "date-time")) return { type: "string", format: "date" };
    return real[0] ?? schema;
  }
  return schema ?? {};
}

function SchemaForm({ schema, def, defs, value, onChange, readOnly, canSensitive, path = "", editing, currencyId, numbered }: { schema: Schema; def: Def; defs: Def[]; value: Rec; onChange: (v: Rec) => void; readOnly?: boolean; canSensitive: boolean; path?: string; editing?: boolean; currencyId?: string; numbered?: boolean; recordId?: string }) {
  // Amounts kept in minor units ("minAmountMinor") are entered in the currency of the record, or of the record holding them.
  const currency = (value.currencyId as string | undefined) ?? currencyId;
  const props = Object.entries((schema.properties ?? {}) as Record<string, Schema>);
  const required = new Set((schema.required ?? []) as string[]);
  const spec = isFieldSpec(schema);
  const choice = Boolean(path && schema.properties?.value && schema.properties?.label && !schema.properties?.key);
  // The company's shape for this master (#65): fields it hid drop out, the rest follow its order.
  const infoOf = (k: string) => fieldOf(def, path ? `${path}.${k}` : k);
  const shown = ([k]: [string, Schema]) => { const f = infoOf(k); return !f?.companyHidden || f.systemRequired; };
  const rank = (k: string) => Number(infoOf(k)?.order ?? 1e6);
  // A trailer's compartments only when its type has them (#102): otherwise saving would be refused.
  const trailerTypeId = !path && def.key === "trailers" ? String(value.trailerTypeId ?? "") : "";
  const trailerType = useQuery({ queryKey: ["record", "trailer-types", trailerTypeId], queryFn: () => api<Rec>(`/trailer-types/${trailerTypeId}`), enabled: Boolean(trailerTypeId), staleTime: 60_000 });
  const noCompartments = def.key === "trailers" && !path && !((value.compartments as unknown[] | undefined)?.length) && (!trailerTypeId || trailerType.data?.hasCompartments !== true);
  const main = props.filter(([k]) => (path || !BASE_KEYS.has(k)) && (!spec || !FOR_TYPES[k] || FOR_TYPES[k]!.includes(String(value.type ?? ""))) && !(numbered && k === POSITION_KEY) && !(noCompartments && k === "compartments"))
    .filter(shown).sort(([a], [b]) => rank(a) - rank(b));
  const more = path ? [] : props.filter(([k]) => BASE_KEYS.has(k) && !["externalRefs", "attachments", "custom"].includes(k));
  const set = (key: string, v: unknown) => {
    // A new field's key follows its label until someone types a key of their own.
    if (spec && key === "label" && !editing && (!value.key || value.key === keyFromLabel(String(value.label ?? "")))) return onChange({ ...value, label: v, key: keyFromLabel(String(v ?? "")) || undefined });
    // A list's value ("o_positive") follows its label ("O positive") the same way.
    if (choice && key === "label" && (!value.value || value.value === valueFromLabel(String(value.label ?? "")))) return onChange({ ...value, label: v, value: valueFromLabel(String(v ?? "")) || undefined });
    onChange({ ...value, [key]: v });
  };
  const render = ([key, raw]: [string, Schema]) => {
    const full = path ? `${path}.${key}` : key;
    const hidden = isSensitive(def, full) && !canSensitive;
    // Fields fixed at creation (a role's key, for example) are shown but not editable afterwards.
    const fixed = Boolean(editing && fieldOf(def, full)?.immutable);
    return (
      <FieldInput key={full} name={key} path={full} schema={unwrap(raw)} required={required.has(key) || Boolean(infoOf(key)?.companyRequired)} def={def} defs={defs}
        value={value[key]} onChange={(v) => set(key, v)} readOnly={readOnly || hidden || fixed} canSensitive={canSensitive} currencyId={currency} litres={value.measure === "litres"} />
    );
  };
  // Sections the company named, in its order; fields with none come first, unheaded.
  const sectionOf = ([k]: [string, Schema]) => (path ? "" : String(infoOf(k)?.section ?? ""));
  // The company's own fields sit among the built-in ones, in the order and sections it chose (#97); without a place
  // of their own they follow the built-in fields.
  const own = path ? [] : ((def.customFields ?? []) as Rec[]);
  type Entry = { kind: "built-in"; entry: [string, Schema]; rank: number; section: string } | { kind: "company"; field: Rec; rank: number; section: string };
  const entries: Entry[] = [
    ...main.map((e): Entry => ({ kind: "built-in", entry: e, rank: rank(e[0]), section: sectionOf(e) })),
    ...own.map((f): Entry => ({ kind: "company", field: f, rank: f.layoutOrder !== undefined ? Number(f.layoutOrder) : 1000 + Number(f.order ?? 100), section: String(f.section ?? "") })),
  ].sort((a, b) => a.rank - b.rank);
  const draw = (e: Entry) => (e.kind === "built-in" ? render(e.entry) : (
    <CompanyInput key={`custom.${e.field.key}`} field={e.field} defs={defs} target={{ entity: String(def.key) }} disabled={readOnly}
      value={(value.custom ?? {})[e.field.key]} onChange={(v) => set("custom", { ...(value.custom ?? {}), [e.field.key]: v })} />
  ));
  const named = [...new Set([...((def.sections as string[] | undefined) ?? []), ...entries.map((e) => e.section).filter(Boolean)])];
  return (
    <div className="schema-form">
      <div className="grid-2">{entries.filter((e) => !e.section).map(draw)}</div>
      {named.map((section) => {
        const inSection = entries.filter((e) => e.section === section);
        return inSection.length > 0 && (
          // A heading, not a box: fields inside it may have boxes of their own (an address, a contact).
          <section key={section} className="form-section" aria-label={section}>
            <h4>{section}</h4>
            <div className="grid-2">{inSection.map(draw)}</div>
          </section>
        );
      })}
      {more.length > 0 && (
        <details className="form-group">
          <summary>Status, validity, branches and notes</summary>
          <div className="grid-2">{more.map(render)}</div>
        </details>
      )}
    </div>
  );
}

function FieldInput({ name, path, schema, required, def, defs, value, onChange, readOnly, canSensitive, currencyId, litres }: { name: string; path: string; schema: Schema; required: boolean; def: Def; defs: Def[]; value: unknown; onChange: (v: unknown) => void; readOnly?: boolean; canSensitive: boolean; currencyId?: string; litres?: boolean }) {
  const isSpecMaster = def.key === "field-definitions" || def.key === "custom-masters";
  const specField = isSpecMaster ? SPEC_LABEL[name] ?? "" : undefined;
  const title = `${specField || fieldTitle(def, path, name)}${required ? " *" : ""}`;
  // What the server refused here, in place of the hint; otherwise what to put in it (numbering patterns, thresholds).
  const problem = useContext(FormProblems)[path];
  const hint: ReactNode = problem ? <span className="field-problem" role="alert">{problem}</span> : (fieldOf(def, path)?.hint as string | undefined);
  // Which master a custom field belongs to, or links to: chosen from the masters, not typed as a key.
  if ((def.key === "field-definitions" && name === "entity") || ((def.key === "field-definitions" || def.key === "custom-masters") && name === "referenceMaster")) {
    const choices = defs.filter((d) => d.key !== "custom-records" && (name !== "entity" || d.customFieldsAllowed !== false));
    return (
      <Field label={title} hint={hint}>
        <select disabled={readOnly} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">—</option>
          {choices.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
          {name === "entity" && (
            <optgroup label="Trips and money">
              {OPERATIONAL_RECORDS.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </optgroup>
          )}
        </select>
      </Field>
    );
  }
  // The step of a trip, load or request where the field is asked.
  if (def.key === "field-definitions" && name === "placement") {
    return (
      <Field label={title} hint={hint}>
        <select disabled={readOnly} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">—</option>
          {OPERATIONAL_RECORDS.map((r) => (
            <optgroup key={r.key} label={r.label}>
              {r.steps.map((s) => <option key={`${r.key}-${s.value}`} value={s.value}>{s.label}</option>)}
            </optgroup>
          ))}
        </select>
      </Field>
    );
  }
  const ref = refOf(def, path);
  const info = fieldOf(def, path);
  if (def.key === "custom-masters" && path === "fields")
    return <CustomMasterFields value={(value as Rec[] | undefined) ?? []} onChange={onChange} defs={defs} readOnly={readOnly} />;
  if (def.key === "roles" && path === "permissions")
    return <Field label={title} hint={hint} wide><PermissionMatrix value={(value as { resource: string; actions: string[] }[]) ?? []} onChange={onChange} defs={defs} readOnly={readOnly} /></Field>;
  if (schema.type === "object" && schema.properties?.amountMinor && schema.properties?.currencyId)
    return <Field label={title} hint={hint}><MoneyInput value={value as Rec | undefined} onChange={onChange} disabled={readOnly} /></Field>;
  if (schema.type === "object")
    return (
      <fieldset className="form-group field-wide">
        <legend>{title}</legend>
        {problem && <p className="field-problem" role="alert">{problem}</p>}
        <SchemaForm schema={schema} def={def} defs={defs} value={(value as Rec) ?? {}} onChange={onChange} readOnly={readOnly} canSensitive={canSensitive} path={path} currencyId={currencyId} />
      </fieldset>
    );
  if (schema.type === "array") {
    const item = unwrap(schema.items ?? {});
    const list = (value as unknown[] | undefined) ?? [];
    if (item.type === "object") {
      // Each entry is a numbered card ("Level 1"), removed from its own header; "Add level" adds the next.
      const one = singular(fieldTitle(def, path, name));
      // Entries numbered by position (an approval policy's levels 1, 2, 3) take their number from the card.
      const numbered = Boolean(item.properties?.[POSITION_KEY]);
      const renumber = (rows: unknown[]) => (numbered ? rows.map((r, j) => ({ ...(r as Rec), [POSITION_KEY]: j + 1 })) : rows);
      return (
        <fieldset className="form-group field-wide item-list">
          <legend>{title}</legend>
          {!list.length && <p className="muted">None yet.</p>}
          {list.map((row, i) => (
            <div key={i} className="item-card">
              <header>
                <strong>{one} {i + 1}</strong>
                {!readOnly && <Button size="sm" tone="quiet" onClick={() => onChange(renumber(list.filter((_, j) => j !== i)))}>Remove</Button>}
              </header>
              <SchemaForm schema={item} def={def} defs={defs} value={(row as Rec) ?? {}} onChange={(v) => onChange(renumber(list.map((r, j) => (j === i ? v : r))))} readOnly={readOnly} canSensitive={canSensitive} path={path} currencyId={currencyId} numbered={numbered} />
            </div>
          ))}
          {!readOnly && <div><Button size="sm" onClick={() => onChange(renumber([...list, {}]))}><Plus size={14} /> Add {one.toLowerCase()}</Button></div>}
        </fieldset>
      );
    }
    if (ref || item.pattern === OBJECT_ID)
      return <Field label={title} hint={hint} wide><RefMulti target={ref ?? ""} defs={defs} value={list as string[]} onChange={onChange} disabled={readOnly} /></Field>;
    if (item.enum)
      return (
        <FieldGroup label={title} hint={hint} wide>
          <ChoiceChips label={title} disabled={readOnly} options={offeredChoices(info, item.enum as string[], list).map((o) => ({ value: o, label: choiceName(def, path, o) }))} value={list as string[]} onChange={onChange} />
        </FieldGroup>
      );
    return <Field label={title} hint="Separate with commas" wide><input disabled={readOnly} value={list.join(", ")} onChange={(e) => onChange(e.target.value.split(",").map((s) => s.trim()).filter(Boolean))} /></Field>;
  }
  if (ref || schema.pattern === OBJECT_ID) return <Field label={title} hint={hint}><RefSelect target={ref ?? ""} defs={defs} value={(value as string) ?? ""} onChange={onChange} disabled={readOnly} partyRoles={(def.references as Rec[] | undefined)?.find((r) => r.path === path)?.partyRoles as string[] | undefined} /></Field>;
  if (WRITE_ONLY.has(name))
    return <Field label={title} hint="Leave empty to e-mail them an invitation to set their own."><input type="password" autoComplete="new-password" disabled={readOnly} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)} /></Field>;
  if (specField !== undefined && name === "type" && schema.enum)
    return <Field label={title} hint={hint}><select disabled={readOnly} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)}><option value="">—</option>{(schema.enum as string[]).map((o) => <option key={o} value={o}>{TYPE_LABEL[o] ?? label(o)}</option>)}</select></Field>;
  // A value outside the choices (an archived record's status) is still shown, but can't be picked.
  if (schema.enum) {
    const offered = offeredChoices(info, schema.enum as string[], value);
    return <Field label={title} hint={hint}><select disabled={readOnly} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)}><option value="">—</option>{typeof value === "string" && value && !(schema.enum as string[]).includes(value) && <option value={value} disabled>{choiceName(def, path, value)}</option>}{offered.map((o) => <option key={o} value={o}>{choiceName(def, path, o)}</option>)}</select></Field>;
  }
  const type = schema.type === "boolean" ? "boolean" : schema.type === "number" || schema.type === "integer" ? "number" : schema.format === "date" || schema.format === "date-time" || info?.type === "date" ? "date" : (schema.maxLength ?? 0) > 300 || LONG_TEXT.has(name) ? "long_text" : "text";
  if (type === "boolean") return <SwitchField label={title} hint={hint} checked={Boolean(value)} onChange={onChange} disabled={readOnly} />;
  if (type === "number" && /Minor$/.test(name) && litres)
    return <Field label={title} hint={hint}><UnitInput label={title} unit="L" step={1} disabled={readOnly} value={value === undefined || value === null ? "" : String(value)} onChange={(v) => onChange(v === "" ? undefined : Math.round(Number(v)))} /></Field>;
  if (type === "number" && /Minor$/.test(name)) return <Field label={title} hint={hint}><MinorInput value={value as number | undefined} onChange={onChange} currencyId={currencyId} disabled={readOnly} label={title} /></Field>;
  return <Field label={title} hint={hint} wide={type === "long_text"}><ScalarInput type={type} value={value} onChange={onChange} disabled={readOnly} /></Field>;
}

type Choice = { value: string; label: string };

/** One company field on a form: a link, a file, or a plain value (#97). The same on masters and custom masters. */
function CompanyInput({ field: f, defs, target, value, onChange, disabled }: { field: Rec; defs: Def[]; target: FileTarget; value: unknown; onChange: (v: unknown) => void; disabled?: boolean }) {
  const name = `${f.label}${f.required ? " *" : ""}`;
  const hint = f.helpText as string | undefined;
  if (isFileType(f.type))
    return <FieldGroup label={name} hint={hint} wide><FileField field={{ ...f, key: String(f.key), type: String(f.type) }} target={target} value={value} onChange={onChange} disabled={disabled} /></FieldGroup>;
  // Several choices are a group of buttons, which a <label> can't name; everything else is one control.
  const Wrap = f.type === "multi_select" ? FieldGroup : Field;
  return (
    <Wrap label={name} hint={hint}>
      {f.type === "reference"
        ? <RefSelect target={f.referenceMaster} defs={defs} disabled={disabled} value={(value as string) ?? ""} onChange={onChange} />
        : <ScalarInput type={f.type} choices={f.choices} value={value} disabled={disabled} onChange={onChange} />}
    </Wrap>
  );
}

/** A custom master's fields: one line each with what it holds, edited in the field editor, in their order. */
function CustomMasterFields({ value, onChange, defs, readOnly }: { value: Rec[]; onChange: (v: unknown) => void; defs: Def[]; readOnly?: boolean }) {
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const save = (spec: FieldSpec) => {
    const next = editing === "new" ? [...value, spec] : value.map((f, i) => (i === editing ? { ...f, ...spec } : f));
    onChange(next.map((f, i) => ({ ...f, order: i })));
    setEditing(null);
  };
  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next.map((f, k) => ({ ...f, order: k })));
  };
  return (
    <FieldGroup label="Fields *" hint="The first required text field can name each record." wide>
      <div className="cm-fields">
        {!value.length && <p className="muted">No fields yet.</p>}
        {value.map((f, i) => (
          editing === i ? (
            <div key={i} className="item-card"><FieldEditor initial={f} defs={defs} editing={Boolean(f.key) && i < value.length} takenKeys={value.filter((_, j) => j !== i).map((x) => String(x.key))} onSave={save} onCancel={() => setEditing(null)} saveLabel="Done" /></div>
          ) : (
            <div key={i} className="cm-field">
              <div><strong>{String(f.label ?? f.key)}</strong><span className="muted small">{specLine(f)}</span></div>
              {!readOnly && (
                <span className="cust-move">
                  <button type="button" className="icon-btn" aria-label={`Move ${String(f.label)} up`} onClick={() => move(i, -1)}><ArrowUp size={15} /></button>
                  <button type="button" className="icon-btn" aria-label={`Move ${String(f.label)} down`} onClick={() => move(i, 1)}><ArrowDown size={15} /></button>
                  <Button size="sm" tone="quiet" onClick={() => setEditing(i)}>Edit</Button>
                  <Button size="sm" tone="quiet" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</Button>
                </span>
              )}
            </div>
          )
        ))}
        {editing === "new" && <div className="item-card"><FieldEditor initial={{}} defs={defs} takenKeys={value.map((x) => String(x.key))} onSave={save} onCancel={() => setEditing(null)} saveLabel="Add field" /></div>}
        {!readOnly && editing === null && <div><Button size="sm" onClick={() => setEditing("new")}><Plus size={14} /> Add a field</Button></div>}
      </div>
    </FieldGroup>
  );
}

function ScalarInput({ type, value, onChange, disabled, choices }: { type: string; value: unknown; onChange: (v: unknown) => void; disabled?: boolean; choices?: Choice[] }) {
  if (type === "select")
    return (
      <select disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">—</option>
        {(choices ?? []).map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
    );
  if (type === "multi_select")
    return <ChoiceChips label="Choices" disabled={disabled} options={choices ?? []} value={(value as string[] | undefined) ?? []} onChange={(next) => onChange(next.length ? next : undefined)} />;
  if (type === "boolean") return <Switch checked={Boolean(value)} onChange={onChange} disabled={disabled} />;
  if (type === "number") return <input type="number" disabled={disabled} value={value === undefined || value === null ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />;
  if (type === "date") return <input type="date" disabled={disabled} value={value ? String(value).slice(0, 10) : ""} onChange={(e) => onChange(e.target.value || undefined)} />;
  if (type === "long_text") return <textarea disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || undefined)} />;
  return <input disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)} />;
}

/** An amount stored in minor units (cents), typed in the currency: 1000000 shows as 10,000.00 in a two-decimal currency. */
function MinorInput({ value, onChange, currencyId, disabled, label: name }: { value?: number; onChange: (v: unknown) => void; currencyId?: string; disabled?: boolean; label: string }) {
  const { data } = useApp();
  const currency = data.currencies?.find((c) => c.id === currencyId) ?? data.baseCurrency;
  const units = 10 ** (currency?.minorUnits ?? 2);
  return (
    <UnitInput label={name} unit={currency?.code ?? ""} disabled={disabled} value={value === undefined || value === null ? "" : String(value / units)}
      onChange={(v) => onChange(v === "" ? undefined : Math.round(Number(v) * units))} />
  );
}

function MoneyInput({ value, onChange, disabled }: { value?: Rec; onChange: (v: unknown) => void; disabled?: boolean }) {
  const { data } = useApp();
  // Chosen before an amount is typed: kept here, since a currency on its own isn't an amount.
  const [chosen, setChosen] = useState<string>();
  const currency = data.currencies?.find((c) => c.id === (value?.currencyId ?? chosen)) ?? data.baseCurrency;
  const units = 10 ** (currency?.minorUnits ?? 2);
  return (
    <span className="money-input">
      <input type="number" step="any" disabled={disabled} value={value?.amountMinor === undefined ? "" : String(value.amountMinor / units)}
        onChange={(e) => onChange(e.target.value === "" ? undefined : { amountMinor: Math.round(Number(e.target.value) * units), currencyId: value?.currencyId ?? currency?.id })} />
      <select disabled={disabled} value={value?.currencyId ?? currency?.id ?? ""} aria-label="Currency" onChange={(e) => {
        // The amount typed stays what it was: 1,000.00 becomes 1,000, not 100,000, in a currency without cents (#314).
        const next = 10 ** (data.currencies?.find((c) => c.id === e.target.value)?.minorUnits ?? 2);
        setChosen(e.target.value);
        if (value?.amountMinor !== undefined) onChange({ amountMinor: Math.round((value.amountMinor / units) * next), currencyId: e.target.value });
      }}>
        {(data.currencies ?? []).map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}
      </select>
    </span>
  );
}

const OPTIONS_PAGE = 100;
/** Active records of the linked master, by name; loads the first 100 and searches beyond them (#313). */
function useOptions(target: string, defs: Def[], search = "") {
  const def = defs.find((d) => d.key === target);
  return useQuery({
    queryKey: ["options", target, search],
    queryFn: async () => (await api<Rec[]>(`/${target}`, { query: { status: "active", limit: OPTIONS_PAGE, search: search || undefined } })).map((r) => ({ id: String(r.id), roles: r.roles as string[] | undefined, name: titleOf(r, def) })),
    enabled: Boolean(target && def?.permissions?.read),
    staleTime: 30_000,
    placeholderData: (before) => before,
  });
}

/** The choices of a link to another master, with a box to search in once there are more than one page of them. */
function useFindable(target: string, defs: Def[], disabled?: boolean) {
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => { const t = setTimeout(() => setSearch(typed.trim()), 250); return () => clearTimeout(t); }, [typed]);
  const first = useOptions(target, defs);
  const found = useOptions(target, defs, search);
  const many = (first.data?.length ?? 0) >= OPTIONS_PAGE && !disabled;
  const what = String(defs.find((d) => d.key === target)?.label ?? "records").toLowerCase();
  const options = (many && search ? found.data : first.data) ?? [];
  const box = many ? (
    <input type="search" className="ref-find" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Search ${what}`} aria-label={`Search ${what}`} />
  ) : null;
  return { options, box, searched: Boolean(many && search && !found.isFetching) };
}

export function RefSelect({ target, defs, value, onChange, disabled, partyRoles }: { target: string; defs: Def[]; value: string; onChange: (v: unknown) => void; disabled?: boolean; partyRoles?: string[] }) {
  const { options, box, searched } = useFindable(target, defs, disabled);
  // A field that takes only some parties (a workshop) offers only those: the API refuses the rest.
  const list = options.filter((o) => !partyRoles || o.roles?.some((r) => partyRoles.includes(r)));
  const select = (
    <select disabled={disabled} value={value} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">{searched && !list.length ? "Nothing found" : "—"}</option>
      {value && !list.some((o) => o.id === value) && <option value={value}><RefName target={target} id={value} defs={defs} /></option>}
      {list.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );
  return box ? <span className="ref-many">{box}{select}</span> : select;
}

function RefMulti({ target, defs, value, onChange, disabled }: { target: string; defs: Def[]; value: string[]; onChange: (v: unknown) => void; disabled?: boolean }) {
  const { options, box, searched } = useFindable(target, defs, disabled);
  return (
    <div className="chips">
      {value.map((id) => (
        <span key={id} className="chip"><RefName target={target} id={id} defs={defs} />{!disabled && <button type="button" aria-label="Remove" onClick={() => onChange(value.filter((v) => v !== id))}>×</button>}</span>
      ))}
      {box}
      {!disabled && (
        <select value="" aria-label="Add" onChange={(e) => e.target.value && onChange([...value, e.target.value])}>
          <option value="">{searched && !options.length ? "Nothing found" : "Add…"}</option>
          {options.filter((o) => !value.includes(o.id)).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      )}
    </div>
  );
}

export function RefName({ target, id, defs }: { target: string; id: string; defs: Def[] }) {
  const def = defs.find((d) => d.key === target);
  const rec = useQuery({ queryKey: ["ref", target, id], queryFn: () => api<Rec>(`/${target}/${id}`), enabled: Boolean(def?.permissions?.read), staleTime: 5 * 60_000, retry: false });
  return <>{rec.data ? titleOf(rec.data, def) : `…${id.slice(-6)}`}</>;
}

function Value({ value, field, defs }: { value: unknown; field: Rec; defs: Def[] }): ReactNode {
  if (value === undefined || value === null || value === "") return <span className="muted">—</span>;
  if (isFileType(field.type) && typeof value === "object") return <FileChip value={value as FileValue | FileValue[]} thumbnail={field.type === "image"} />;
  if (field.ref && typeof value === "string") return <RefName target={field.ref} id={value} defs={defs} />;
  // A company link field names its master as referenceMaster.
  if (field.company && field.referenceMaster && typeof value === "string") return <RefName target={String(field.referenceMaster)} id={value} defs={defs} />;
  if (field.ref && Array.isArray(value)) return value.length ? value.map((id, i) => <span key={String(id)}>{i ? ", " : ""}<RefName target={field.ref} id={String(id)} defs={defs} /></span>) : <span className="muted">—</span>;
  // A custom field's master is stored as its key ("drivers"); show its name.
  if (field.path === "entity" && typeof value === "string") { const target = defs.find((d) => d.key === value); if (target) return String(target.label); }
  if (field.type === "date") return String(value).slice(0, 10);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object") return short(value);
  return field.enum ? String((field.choiceLabels as Rec | undefined)?.[String(value)] ?? label(String(value))) : String(value);
}

/* ---------- Helpers ---------- */

/** A record's name; a master titled by a date (pairings) reads as that date, not a timestamp. */
const titleOf = (r: Rec, def?: Def) => {
  const value = String(r[def?.titleField ?? "name"] ?? r.name ?? r.code ?? r.registrationNumber ?? r.id);
  return /^\d{4}-\d{2}-\d{2}T/.test(value) ? fullDate(value) : value;
};
const get = (r: Rec, path: string) => path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Rec)[k] : undefined), r);

/** The fields a form may send: those the create schema accepts. */
function pick(record: Rec, schema: Schema): Rec {
  const out: Rec = {};
  for (const key of Object.keys(schema.properties ?? {})) if (record[key] !== undefined) out[key] = record[key];
  return out;
}

/** Drops empty values a form leaves behind. */
function clean(value: unknown): Rec {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk).filter((x) => x !== undefined);
    if (v && typeof v === "object") {
      const entries = Object.entries(v as Rec).map(([k, x]) => [k, walk(x)] as const).filter(([, x]) => x !== undefined && x !== "");
      return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return v === "" ? undefined : v;
  };
  return (walk(value) as Rec) ?? {};
}

/** A role that sees masked values never sends them back. */
function withoutHidden(value: Rec, def: Def, canSensitive: boolean): Rec {
  if (canSensitive) return value;
  const out = structuredClone(value);
  for (const path of def.sensitive as string[]) {
    const keys = path.split(".");
    const parentPath = keys.slice(0, -1);
    const parents = parentPath.reduce<unknown[]>((list, k) => list.flatMap((p) => (p && typeof p === "object" ? [].concat((p as Rec)[k] ?? []) : [])), [out]);
    for (const p of parents) if (p && typeof p === "object") delete (p as Rec)[keys.at(-1)!];
  }
  return out;
}
