import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ChoiceChips, Empty, SaveBar, Segmented, SettingRow, SettingsSection, Status, Switch, UnitInput } from "../ui/kit";
import { MONTHS, NUMBER_FORMATS } from "../masters/CompanyPanel";
import { DesksEditor, type DeskSetup } from "../masters/DesksEditor";
import { call, download, may, PlatformError, when, type Company, type CopyStep, type Developer } from "./api";
import { CopyResult } from "./Models";
import { CATALOG, settingKey, type CatalogSetting, type Doc, type ListKey } from "./settingsCatalog";
import { useTabInView } from "./Table";
import { useUnsaved } from "./unsaved";

/**
 * Every setting of one company, changed from the platform with proper forms (multi-tenant). Each setting shows
 * what it changes, its default and whether the company changed it, with "Reset to default"; one save bar saves
 * everything changed, and a setting the server refuses is marked where it is. The raw record stays available as an
 * advanced view. Areas, desks, words and stages, money, and the exchange-rate feed are here too.
 */

type Plain = Record<string, unknown>;
type Option = { value: string; label: string; code?: string; minorUnits?: number };
interface AreaRow { key: string; name: string; description?: string; state: string; always: boolean; allowed: boolean; on: boolean; within: string | null }
interface Workspace {
  words: Record<string, { singular: string; plural: string }>; terms: Record<string, { singular: string; plural: string }>;
  stages: { key: string; name: string; defaultName: string; optional: boolean; switchedOff: boolean; areaOff: boolean }[];
  views: { key: string; name: string; on: boolean; area?: string }[]; icons: string[]; deskSetup: DeskSetup[]; defaultDesks: DeskSetup[];
}
export interface Bundle {
  company: Plain | null;
  defaults: Plain & { regional: Plain };
  notBuilt: { freight: string[]; freightValues: Record<string, string[]> };
  finance: (Plain & { version: number; defaults: Plain }) | null;
  rateFeed: { provider: string; currencyIds: string[]; fetchAt: string; providers: { key: string; label: string; needsKey: boolean; simulated?: boolean }[]; keyConfigured: boolean; lastRun: { at: string; outcome: string; error?: string } | null } | null;
  workspace: Workspace | null;
  areas: AreaRow[];
  lists: { currencies: Option[]; countries: Option[]; consignmentTypes: Option[]; roles: Option[] };
}

const RESET = "\u0000reset";
const TIME_ZONES: string[] = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? ["UTC"];
const get = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Plain)[k] : undefined), o);
function put(o: Plain, path: string, value: unknown) {
  const keys = path.split(".");
  let at = o;
  for (const k of keys.slice(0, -1)) at = (at[k] ??= {}) as Plain;
  at[keys[keys.length - 1]!] = value;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
/** Company settings whose "back to default" is sending the default itself; the rest take null. */
const SENDS_DEFAULT = /^(operations|maintenance|watermark\.(mode|opacity|angle|tripSheet|statement|invoice|screens)$|dateFormat$|fiscalYearStartMonth$|allowSelfRegistration$)/;
const numberFormatOf = (decimal: unknown, thousands: unknown) => NUMBER_FORMATS.find((n) => n.decimal === decimal && n.thousands === thousands)?.value ?? "";

/** Reads a company's settings: what it stored, what applies by default, and how the form shows each. */
function reader(b: Bundle) {
  const minor = Number(b.lists.currencies.find((c) => c.value === b.company?.baseCurrencyId)?.minorUnits ?? 2);
  const stored = (s: CatalogSetting): unknown => {
    if (s.doc === "finance") return get(b.finance, s.path);
    if (s.doc === "feed") return b.rateFeed ? (b.rateFeed as unknown as Plain)[s.path] : undefined;
    if (s.control.kind === "number-format") {
      const r = (b.company?.regional ?? {}) as Plain;
      return r.decimalSeparator ? numberFormatOf(r.decimalSeparator, r.thousandsSeparator) : undefined;
    }
    return get(b.company, s.path);
  };
  const fallback = (s: CatalogSetting): unknown => {
    if (s.doc === "finance") return get(b.finance?.defaults, s.path);
    if (s.doc === "feed") return undefined;
    const r = b.defaults.regional;
    if (s.path === "timezone") return r.timeZone;
    if (s.control.kind === "number-format") return numberFormatOf(r.decimalSeparator, r.thousandsSeparator);
    if (s.path.startsWith("regional.")) return r[s.path.slice(9)];
    return get(b.defaults, s.path);
  };
  /** The stored value as the form shows it: money in the currency, a fraction as a percentage, days as a list. */
  const toForm = (s: CatalogSetting, v: unknown): unknown => {
    switch (s.control.kind) {
      case "number": return v === null || v === undefined ? "" : String(v);
      case "money": return v === null || v === undefined ? "" : String(Number(v) / 10 ** minor);
      case "fraction": return v === null || v === undefined ? "" : String(Math.round(Number(v) * 100));
      case "days": return Array.isArray(v) ? v.join(", ") : "";
      case "address": return { line1: "", line2: "", city: "", postalCode: "", ...((v as Plain | null) ?? {}) };
      case "chips": case "list-chips": return Array.isArray(v) ? v : [];
      case "switch": return Boolean(v);
      default: return v === null || v === undefined ? "" : v;
    }
  };
  /** What the form holds, as the server takes it. */
  const fromForm = (s: CatalogSetting, v: unknown): unknown => {
    const text = String(v ?? "").trim();
    switch (s.control.kind) {
      case "number": return text === "" ? null : Number(text);
      case "money": return text === "" ? null : Math.round(Number(text) * 10 ** minor);
      case "fraction": return text === "" ? null : Number(text) / 100;
      case "days": return text === "" ? null : text.split(/[\s,]+/).filter(Boolean).map(Number);
      case "address": { const a = v as Plain; return Object.values(a).some((x) => String(x ?? "").trim()) ? Object.fromEntries(Object.entries(a).filter(([, x]) => String(x ?? "").trim()).map(([k, x]) => [k, String(x).trim()])) : null; }
      case "text": case "color": case "list": case "select": return text === "" ? null : text;
      default: return v;
    }
  };
  return { stored, fallback, toForm, fromForm, minor };
}

/** A problem the screen can see before sending: a number out of its range, a list that can't be empty. */
function localProblem(s: CatalogSetting, v: unknown): string | null {
  const c = s.control;
  const text = String(v ?? "").trim();
  if (s.required && !text) return "Required";
  if ((c.kind === "number" || c.kind === "fraction") && text !== "") {
    const n = Number(text);
    if (!Number.isFinite(n)) return "A number";
    if (c.min !== undefined && n < c.min) return `At least ${c.min}`;
    if (c.max !== undefined && n > c.max) return `At most ${c.max}`;
  }
  if (c.kind === "money" && text !== "" && (!Number.isFinite(Number(text)) || Number(text) < 0)) return "An amount of 0 or more";
  if (c.kind === "days" && text !== "") {
    const days = text.split(/[\s,]+/).filter(Boolean).map(Number);
    if (!days.every((d) => Number.isInteger(d) && d > 0)) return "Whole days, e.g. 30, 60, 90";
    if (!days.every((d, i) => i === 0 || d > days[i - 1]!)) return "Each column must end later than the one before";
  }
  if (c.kind === "chips" && c.atLeastOne && Array.isArray(v) && !v.length) return "Keep at least one";
  if (c.kind === "color" && text && !/^#[0-9a-fA-F]{6}$/.test(text)) return "A colour such as #1d4d3f";
  if (c.kind === "color" && text && contrast(text) < 4.5) return `White text on it is hard to read (${contrast(text).toFixed(1)}:1); pick a darker colour`;
  if (c.kind === "text" && c.type === "time" && text && !/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) return "A time such as 06:00";
  return null;
}
function contrast(hex: string) {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const l = 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  return 1.05 / (l + 0.05);
}

interface WorkDraft { words: Record<string, { singular: string; plural: string }>; stages: Record<string, { name: string; off: boolean }>; desks: DeskSetup[] }
function workFrom(ws: Workspace | null): WorkDraft {
  return {
    words: Object.fromEntries(Object.entries(ws?.terms ?? {}).map(([k, d]) => {
      const own = ws?.words[k];
      return [k, { singular: own && own.singular !== d.singular ? own.singular : "", plural: own && own.plural !== d.plural ? own.plural : "" }];
    })),
    stages: Object.fromEntries((ws?.stages ?? []).map((s) => [s.key, { name: s.name !== s.defaultName ? s.name : "", off: s.switchedOff }])),
    desks: (ws?.deskSetup ?? []).map((d) => ({ ...d, roleKeys: d.roleKeys ?? [] })),
  };
}

type Pane = string;
const EXTRA: [Pane, string][] = [["copy", "Copy from another company"], ["export", "Download"], ["raw", "Raw view (advanced)"]];

export function CompanySettings({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const key = ["tenant-settings", c.id];
  const query = useQuery({ queryKey: key, queryFn: () => call<Bundle>(`/tenants/${c.id}/settings`) });
  const [pane, setPane] = useState<Pane>("areas");
  const nav = useTabInView(pane);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [modules, setModules] = useState<string[] | null>(null);
  const savedWork = useMemo(() => workFrom(query.data?.workspace ?? null), [query.data?.workspace]);
  const [work, setWork] = useState<WorkDraft>(savedWork);
  useEffect(() => setWork(savedWork), [savedWork]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState("");
  const found = useRef<Record<string, string>>({});
  const writable = may(dev, "admin");

  const b = query.data;
  const r = useMemo(() => (b ? reader(b) : null), [b]);
  const notBuilt = new Set((b?.notBuilt.freight ?? []).map((k) => `freight.${k}`));
  const value = (s: CatalogSetting): unknown => {
    const k = settingKey(s);
    if (k in draft) return draft[k] === RESET ? r!.toForm(s, r!.fallback(s)) : draft[k];
    const v = r!.stored(s);
    return r!.toForm(s, v === undefined || v === null ? r!.fallback(s) : v);
  };
  const lookup = (doc: Doc, path: string) => { const s = CATALOG.flatMap((g) => g.sections.flatMap((x) => x.settings)).find((x) => x.doc === doc && x.path === path); return s ? (s.control.kind === "switch" ? Boolean(value(s)) : value(s)) : undefined; };
  const changedKeys = Object.keys(draft).filter((k) => {
    const s = CATALOG.flatMap((g) => g.sections.flatMap((x) => x.settings)).find((x) => settingKey(x) === k);
    if (!s || !r) return false;
    const before = r.toForm(s, r.stored(s) ?? r.fallback(s));
    return draft[k] === RESET ? !empty(r.stored(s)) : !same(draft[k], before);
  });
  const modulesChanged = Boolean(modules && b && !same([...modules].sort(), b.areas.filter((a) => a.on && !a.always).map((a) => a.key).sort()));
  const workChanged = !same(work, savedWork);
  const count = changedKeys.length + (modulesChanged ? 1 : 0) + (workChanged ? 1 : 0);
  useUnsaved(count > 0, `${count} change${count === 1 ? "" : "s"} to ${c.name}'s settings ${count === 1 ? "isn't" : "aren't"} saved.`);

  const set = (s: CatalogSetting, v: unknown) => {
    setDraft((d) => ({ ...d, [settingKey(s)]: v }));
    setErrors((e) => { const { [settingKey(s)]: _gone, ...rest } = e; return rest; });
    setSaved("");
  };
  const discard = () => { setDraft({}); setModules(null); setWork(savedWork); setErrors({}); setProblem(""); };

  const save = useMutation({
    mutationFn: async () => {
      if (!b || !r) return;
      const all = CATALOG.flatMap((g) => g.sections.flatMap((x) => x.settings));
      const local: Record<string, string> = {};
      for (const k of changedKeys) {
        const s = all.find((x) => settingKey(x) === k)!;
        if (draft[k] === RESET) continue;
        const p = localProblem(s, draft[k]);
        if (p) local[k] = p;
      }
      if (Object.keys(local).length) { found.current = local; throw new Error("Some settings need another look: they are marked."); }
      const bodies: Record<Doc, Plain> = { company: {}, finance: {}, feed: {} };
      for (const k of changedKeys) {
        const s = all.find((x) => settingKey(x) === k)!;
        const reset = draft[k] === RESET;
        let v = reset ? (s.doc === "company" && SENDS_DEFAULT.test(s.path) ? r.fallback(s) : null) : r.fromForm(s, draft[k]);
        if (s.doc === "feed" && v === null) continue;
        if (s.control.kind === "number-format") {
          const nf = NUMBER_FORMATS.find((n) => n.value === v);
          put(bodies.company, "regional.decimalSeparator", nf?.decimal ?? null);
          put(bodies.company, "regional.thousandsSeparator", nf?.thousands ?? null);
          continue;
        }
        if (s.doc === "company" && SENDS_DEFAULT.test(s.path) && v === null) v = r.fallback(s);
        put(bodies[s.doc], s.path, v);
      }
      if (modulesChanged) bodies.company.modules = modules;
      if (workChanged && b.workspace) Object.assign(bodies.company, workBody(work, b.workspace));
      const run = async (doc: Doc, path: string, body: Plain) => {
        if (!Object.keys(body).length) return;
        try {
          const res = await call<{ settings: Bundle }>(`/tenants/${c.id}/settings/${path}`, { method: "PUT", body });
          qc.setQueryData(key, res.settings);
          setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !k.startsWith(`${doc}:`))));
          if (doc === "company") { setModules(null); }
        } catch (e) {
          const fields = e instanceof PlatformError ? e.fields : {};
          found.current = Object.fromEntries(Object.entries(fields).map(([f, m]) => [`${doc}:${f === "regional.thousandsSeparator" ? "regional.decimalSeparator" : f}`, m[0] ?? "Check this"]));
          throw e;
        }
      };
      await run("company", "company", { ...bodies.company, ...(b.company ? { version: b.company.version } : {}) });
      await run("finance", "finance", b.finance ? { ...bodies.finance, ...(Object.keys(bodies.finance).length ? { version: b.finance.version } : {}) } : {});
      await run("feed", "rate-feed", bodies.feed);
    },
    onMutate: () => { setProblem(""); setErrors({}); found.current = {}; },
    onSuccess: () => { setSaved("Saved. The company's log and the platform's log record each change."); void qc.invalidateQueries({ queryKey: ["tenant", c.id] }); void qc.invalidateQueries({ queryKey: ["tenant-history", c.id] }); },
    onError: (e) => {
      setProblem((e as Error).message);
      setErrors(found.current);
      // Shows the first setting at fault.
      const first = Object.keys(found.current)[0];
      const group = first && CATALOG.find((g) => g.sections.some((x) => x.settings.some((s) => settingKey(s) === first)));
      if (group) setPane(group.key);
    },
  });

  if (query.isLoading || !r) return <p className="muted">{query.error ? (query.error as Error).message : "Loading…"}</p>;
  if (!b) return null;
  const changedIn = (groupKey: string) => {
    if (groupKey === "areas") return modulesChanged;
    if (groupKey === "workspace") return !same({ words: work.words, stages: work.stages }, { words: savedWork.words, stages: savedWork.stages });
    if (groupKey === "desks") return !same(work.desks, savedWork.desks);
    const group = CATALOG.find((g) => g.key === groupKey);
    return Boolean(group?.sections.some((x) => x.settings.some((s) => changedKeys.includes(settingKey(s)))));
  };
  const erredIn = (groupKey: string) => CATALOG.find((g) => g.key === groupKey)?.sections.some((x) => x.settings.some((s) => errors[settingKey(s)]));
  const groups: [Pane, string][] = [["areas", "Areas switched on"], ...CATALOG.map((g) => [g.key, g.title] as [Pane, string]), ...EXTRA];
  const missing = !b.company;

  return (
    <div className="platform-page">
      <p className="muted platform-lead">Every setting of the company, as its own screens keep it. The platform's locks and limits don't apply here. Each change is recorded in the platform's log with who made it, and what it was before.</p>
      {missing && <p className="platform-note" role="status">The company hasn't saved its details yet. Fill in its legal name under Details to start; the other settings can then be saved.</p>}
      <div className="platform-sections">
        <nav ref={nav} aria-label="Settings sections">
          {groups.map(([k, label]) => (
            <button key={k} type="button" className={`${pane === k ? "is-on" : ""}${erredIn(k) ? " has-error" : ""}`} aria-current={pane === k ? "true" : undefined} onClick={() => setPane(k)}>
              {label}{changedIn(k) ? <span className="platform-dirty"> · changed</span> : null}{erredIn(k) ? <span className="platform-dirty"> · check</span> : null}
            </button>
          ))}
        </nav>
        <div className="platform-settings-pane">
          {saved && !count && <p className="platform-note" role="status">{saved}</p>}
          {pane === "areas" && <Areas b={b} modules={modules} setModules={(m) => { setModules(m); setSaved(""); }} writable={writable} />}
          {CATALOG.filter((g) => g.key === pane && g.sections.length).map((g) => (
            <div key={g.key}>
              {g.sections.map((section) => {
                const rows = section.settings.filter((s) => !s.when || s.when(lookup));
                if (!rows.length) return null;
                return (
                  <SettingsSection key={section.title} title={section.title} description={section.description ?? (section.title === g.title ? g.description : undefined)}>
                    {rows.map((s) => (
                      <Row key={settingKey(s)} s={s} b={b} r={r} value={value(s)} error={errors[settingKey(s)]} writable={writable && !(missing && s.doc === "company" && s.path !== "legalName")}
                        notBuilt={notBuilt.has(s.path)} changed={changedKeys.includes(settingKey(s))} onChange={(v) => set(s, v)} onReset={() => set(s, RESET)} />
                    ))}
                  </SettingsSection>
                );
              })}
            </div>
          ))}
          {pane === "workspace" && (b.workspace ? <Words ws={b.workspace} work={work} setWork={setWork} writable={writable && !missing} /> : <Empty title="Could not read the words and stages" />)}
          {pane === "desks" && (b.workspace ? (
            <DesksEditor desks={work.desks} onChange={(desks) => setWork((w) => ({ ...w, desks }))} views={b.workspace.views} icons={b.workspace.icons} defaultDesks={b.workspace.defaultDesks}
              savedKeys={savedWork.desks.map((d) => d.key)} viewName={(k) => b.workspace!.views.find((v) => v.key === k)?.name ?? k} roleOptions={b.lists.roles} writable={writable && !missing} />
          ) : <Empty title="Could not read the desks" />)}
          {pane === "feed" && b.rateFeed && (
            <p className="muted">{b.rateFeed.keyConfigured ? "The provider's key is set." : "No provider key is set yet: a provider other than manual can't fetch until it is."}{b.rateFeed.lastRun ? ` Last fetch ${when(b.rateFeed.lastRun.at)}: ${b.rateFeed.lastRun.outcome}${b.rateFeed.lastRun.error ? `, ${b.rateFeed.lastRun.error}` : ""}.` : " Never fetched."}</p>
          )}
          {pane === "copy" && <CopyFrom c={c} writable={writable} onDone={() => void qc.invalidateQueries({ queryKey: key })} />}
          {pane === "export" && <Downloads c={c} writable={writable} />}
          {pane === "raw" && <Raw c={c} b={b} writable={writable} onSaved={(next) => { qc.setQueryData<Bundle>(key, next); }} />}
        </div>
      </div>
      {problem && <p className="signin-error" role="alert">{problem}</p>}
      {writable && <SaveBar dirty={count > 0} busy={save.isPending} onSave={() => save.mutate()} onDiscard={discard} />}
    </div>
  );
}

/** One setting: its name, what it changes, its default and whether the company changed it; the control; reset. */
function Row({ s, b, r, value, error, writable, notBuilt, changed, onChange, onReset }: {
  s: CatalogSetting; b: Bundle; r: ReturnType<typeof reader>; value: unknown; error?: string; writable: boolean; notBuilt: boolean; changed: boolean;
  onChange: (v: unknown) => void; onReset: () => void;
}) {
  const id = `ps-${s.doc}-${s.path.replace(/\./g, "-")}`;
  const def = r.fallback(s);
  const stored = r.stored(s);
  const custom = !empty(stored) && !same(r.toForm(s, stored), r.toForm(s, def));
  const showDefault = s.unsetLabel ? `${s.unsetLabel}${empty(def) ? "" : ` (${describe(s, r.toForm(s, def), b)})`}` : empty(def) ? (s.required ? null : "Not set") : describe(s, r.toForm(s, def), b);
  const canReset = writable && !s.required && s.doc !== "feed" && (custom || changed) && !(changed && same(value, r.toForm(s, def)) && !custom);
  return (
    <div className={`platform-setting${error ? " has-error" : ""}`} id={`${id}-row`}>
      <SettingRow htmlFor={["text", "list", "select", "color"].includes(s.control.kind) || s.control.kind === "consignment-type" ? id : undefined}
        title={<>{s.title}{notBuilt ? <> <Status tone="mute">Not built yet</Status></> : custom ? <> <Status tone="info">Changed</Status></> : null}</>}
        description={<>
          {s.description}
          {notBuilt && <span className="platform-default">Stored, but nothing in the app acts on it yet.</span>}
          {showDefault && <span className="platform-default">Default: {showDefault}</span>}
          {error && <span className="platform-field-error" role="alert">{error}</span>}
        </>}>
        <div className="platform-control">
          <Control s={s} id={id} b={b} r={r} value={value} disabled={!writable || notBuilt} onChange={onChange} />
          {canReset && <button type="button" className="link-btn" onClick={onReset}>Reset to default</button>}
        </div>
      </SettingRow>
    </div>
  );
}

const optionsOf = (list: ListKey, b: Bundle): Option[] => {
  if (list === "timezones") return TIME_ZONES.map((t) => ({ value: t, label: t.replace(/_/g, " ") }));
  if (list === "months") return MONTHS.map((m, i) => ({ value: String(i + 1), label: m }));
  if (list === "providers") return (b.rateFeed?.providers ?? []).map((p) => ({ value: p.key, label: `${p.label}${p.simulated ? " (simulated)" : ""}` }));
  return b.lists[list];
};

/** The value in words, for "Default: …". */
function describe(s: CatalogSetting, v: unknown, b: Bundle): string {
  const c = s.control;
  if (c.kind === "switch") return v ? "On" : "Off";
  if (c.kind === "choice" || c.kind === "select") return c.options.find((o) => o.value === v)?.label ?? String(v);
  if (c.kind === "chips") return (v as string[]).map((x) => c.options.find((o) => o.value === x)?.label ?? x).join(", ") || "None";
  if (c.kind === "number") return `${v} ${c.unit}`;
  if (c.kind === "fraction") return `${v}${c.unit}`;
  if (c.kind === "money") return v === "" ? "None" : `${v} per ${c.per}`;
  if (c.kind === "list") return optionsOf(c.list, b).find((o) => o.value === String(v))?.label ?? String(v);
  if (c.kind === "list-chips") return (v as string[]).map((x) => optionsOf(c.list, b).find((o) => o.value === x)?.label ?? x).join(", ") || "None";
  if (c.kind === "number-format") return NUMBER_FORMATS.find((n) => n.value === v)?.label ?? String(v);
  return String(v);
}

function Control({ s, id, b, r, value, disabled, onChange }: { s: CatalogSetting; id: string; b: Bundle; r: ReturnType<typeof reader>; value: unknown; disabled: boolean; onChange: (v: unknown) => void }) {
  const c = s.control;
  const offered = (opts: { value: string; label: string }[]) => {
    const later = s.path.startsWith("freight.") ? b.notBuilt.freightValues[s.path.slice(8)] ?? [] : [];
    return opts.filter((o) => !later.includes(o.value) || o.value === value || (Array.isArray(value) && value.includes(o.value)));
  };
  switch (c.kind) {
    case "switch": return <Switch label={s.title} checked={Boolean(value)} disabled={disabled} onChange={onChange} />;
    case "choice": {
      const opts = offered(c.options);
      // A row of buttons fits about forty letters beside its setting; longer choices go in a list instead of being cut off.
      if (opts.reduce((n, o) => n + o.label.length, 0) > 40 || opts.some((o) => o.label.length > 20)) return <select id={id} className="input" value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value)}>{opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
      return <Segmented choice label={s.title} value={String(value ?? "")} disabled={disabled} options={opts} onChange={onChange} />;
    }
    case "select": return <select id={id} className="input" value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value)}>{offered(c.options).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
    case "chips": return <ChoiceChips label={s.title} disabled={disabled} options={offered(c.options)} value={(value ?? []) as string[]} onChange={onChange} />;
    case "number": return <span className="unit-wide"><UnitInput label={s.title} unit={c.unit} step={c.step} value={String(value ?? "")} disabled={disabled} onChange={onChange} /></span>;
    case "fraction": return <span className="unit-wide"><UnitInput label={s.title} unit={c.unit} step={c.step} value={String(value ?? "")} disabled={disabled} onChange={onChange} /></span>;
    case "money": {
      const code = b.lists.currencies.find((x) => x.value === b.company?.baseCurrencyId)?.code ?? "";
      return <span className="unit-wide"><UnitInput label={s.title} unit={`${code} per ${c.per}`.trim()} step={1 / 10 ** r.minor} value={String(value ?? "")} disabled={disabled} onChange={onChange} /></span>;
    }
    case "consignment-type":
      return <select id={id} className="input" value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value)}><option value="">The trip type's, else the first</option>{b.lists.consignmentTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</select>;
    case "text": return <input id={id} className="input" type={c.type ?? "text"} maxLength={c.max} placeholder={c.placeholder} value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value)} />;
    case "color":
      return (
        <span className="accent-input">
          <input type="color" aria-label={`Pick the ${s.title.toLowerCase()}`} value={String(value || "#1d4d3f")} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
          <input id={id} className="input" placeholder="#1d4d3f (the default)" value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value.trim())} />
        </span>
      );
    case "list":
      return <select id={id} className="input" value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(c.list === "months" ? Number(e.target.value) : e.target.value)}>
        {c.empty !== undefined && <option value="">{c.empty}</option>}
        {optionsOf(c.list, b).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>;
    case "list-chips": return <ChoiceChips label={s.title} disabled={disabled} options={optionsOf(c.list, b)} value={(value ?? []) as string[]} onChange={onChange} />;
    case "days": return <input id={id} className="input" aria-label={s.title} value={String(value ?? "")} disabled={disabled} placeholder="30, 60, 90" onChange={(e) => onChange(e.target.value)} />;
    case "file": return <span className="setting-fixed">{value ? "Uploaded" : "None"}</span>;
    case "number-format":
      return <select id={id} className="input" aria-label={s.title} value={String(value ?? "")} disabled={disabled} onChange={(e) => onChange(e.target.value)}>{NUMBER_FORMATS.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}</select>;
    case "address": {
      const a = value as Record<string, string>;
      const field = (k: string, label: string, max: number) => <input className="input" aria-label={label} placeholder={label} maxLength={max} value={a[k] ?? ""} disabled={disabled} onChange={(e) => onChange({ ...a, [k]: e.target.value })} />;
      return <div className="platform-stack">{field("line1", "Street and number", 200)}{field("line2", "Second line", 200)}{field("city", "Town or city", 100)}{field("postalCode", "Postal code", 20)}</div>;
    }
  }
}

/** The areas the company has switched on; an area its plan doesn't allow stays off. */
function Areas({ b, modules, setModules, writable }: { b: Bundle; modules: string[] | null; setModules: (m: string[]) => void; writable: boolean }) {
  const current = modules ?? b.areas.filter((a) => a.on && !a.always).map((a) => a.key);
  return (
    <SettingsSection title="Areas switched on" description="Switch off what the company doesn't use. An area that is off accepts no new work; what was recorded in it is kept.">
      {b.areas.map((a) => (
        <SettingRow key={a.key} title={<>{a.name}{a.state === "early" ? <> <Status tone="info">Early</Status></> : null}</>}
          description={<>{a.description}{!a.allowed && <span className="platform-default">Not allowed by its plan (Plan and access).</span>}{a.within && <span className="platform-default">On only while {b.areas.find((x) => x.key === a.within)?.name ?? a.within} is on.</span>}</>}>
          {a.always ? <span className="setting-fixed">Always on</span> : a.state === "not-built" ? <Status tone="mute">Not built yet</Status>
            : <Switch label={a.name} checked={current.includes(a.key)} disabled={!writable || !a.allowed} onChange={(on) => setModules(on ? [...new Set([...current, a.key])] : current.filter((k) => k !== a.key))} />}
        </SettingRow>
      ))}
    </SettingsSection>
  );
}

const TERM_NOTE: Record<string, string> = {
  trip: "One truck's journey from loading to delivery.", nomination: "A customer's request to move a load, before it becomes a trip.", driver: "The person driving the truck.",
  truck: "The vehicle that pulls.", trailer: "What the truck pulls.", customer: "Who the load is moved for.", advance: "Cash given to the driver for a trip.",
  fuelRequest: "Fuel asked for on the way.", expense: "Money the driver spent on a trip.", settlement: "Squaring up with a driver after trips.",
  statement: "The driver's printed account of a settlement.", tripSheet: "The printed record of one trip.",
  consignment: "One customer's goods on a trip, with its own papers and proof of delivery.", consignmentNote: "The note that goes with a consignment (an LR in India).",
};

function Words({ ws, work, setWork, writable }: { ws: Workspace; work: WorkDraft; setWork: (f: (w: WorkDraft) => WorkDraft) => void; writable: boolean }) {
  const half = Object.entries(work.words).filter(([, v]) => Boolean(v.singular.trim()) !== Boolean(v.plural.trim())).map(([k]) => k);
  return (
    <>
      <SettingsSection title="Words" description="What the screens, documents and messages call things. Give both forms, one and many, or leave both empty for the default shown in grey.">
        {Object.entries(ws.terms).map(([k, d]) => (
          <SettingRow key={k} title={d.singular} description={<>{TERM_NOTE[k] ?? ""}{half.includes(k) && <span className="platform-field-error" role="alert">Give both forms, or neither.</span>}</>}>
            <div className="platform-pair">
              <input className="input" aria-label={`${d.singular}, one`} placeholder={d.singular} maxLength={40} disabled={!writable} value={work.words[k]?.singular ?? ""} onChange={(e) => setWork((w) => ({ ...w, words: { ...w.words, [k]: { ...w.words[k]!, singular: e.target.value } } }))} />
              <input className="input" aria-label={`${d.singular}, many`} placeholder={d.plural} maxLength={40} disabled={!writable} value={work.words[k]?.plural ?? ""} onChange={(e) => setWork((w) => ({ ...w, words: { ...w.words, [k]: { ...w.words[k]!, plural: e.target.value } } }))} />
            </div>
          </SettingRow>
        ))}
      </SettingsSection>
      <SettingsSection title="Trip stages" description="The stages the desks show for every trip, in order. Funding and settlement can be switched off for a company that doesn't advance cash or settle drivers through the app.">
        {ws.stages.map((s) => (
          <SettingRow key={s.key} title={s.defaultName} description={!s.optional ? "Always used." : s.areaOff ? "Off while Money is off." : "Used by default."}>
            <div className="platform-pair">
              <input className="input" aria-label={`Name of the ${s.defaultName} stage`} placeholder={s.defaultName} maxLength={40} disabled={!writable} value={work.stages[s.key]?.name ?? ""} onChange={(e) => setWork((w) => ({ ...w, stages: { ...w.stages, [s.key]: { ...w.stages[s.key]!, name: e.target.value } } }))} />
              {s.optional && !s.areaOff && <Switch label={`Use the ${s.defaultName} stage`} checked={!work.stages[s.key]?.off} disabled={!writable} onChange={(on) => setWork((w) => ({ ...w, stages: { ...w.stages, [s.key]: { ...w.stages[s.key]!, off: !on } } }))} />}
            </div>
          </SettingRow>
        ))}
      </SettingsSection>
    </>
  );
}

/** The words, stages and desks as the company record keeps them: only what differs from the defaults. */
function workBody(work: WorkDraft, ws: Workspace) {
  const vocabulary = Object.fromEntries(Object.entries(work.words).filter(([, v]) => v.singular.trim() && v.plural.trim()).map(([k, v]) => [k, { singular: v.singular.trim(), plural: v.plural.trim() }]));
  const stages = Object.fromEntries(Object.entries(work.stages).map(([k, v]) => [k, { ...(v.name.trim() ? { name: v.name.trim() } : {}), ...(v.off ? { off: true } : {}) }] as const).filter(([, v]) => Object.keys(v).length > 0));
  const desks = work.desks.map((d) => ({ key: d.key, name: d.name.trim(), icon: d.icon, views: d.views, kind: d.kind, ...(d.kind === "roles" ? { roleKeys: d.roleKeys ?? [], actsAs: d.actsAs ?? "operations" } : {}) }));
  const defaults = ws.defaultDesks.map((d) => ({ key: d.key, name: d.name, icon: d.icon, views: d.views, kind: d.kind }));
  return { vocabulary, stages, desks: same(desks, defaults) ? [] : desks };
}

const PARTS: [string, string][] = [
  ["regional", "Regional"], ["brand", "Brand"], ["areas", "Areas"], ["workflow", "Operations, maintenance, freight, desks"], ["masters", "Lists, fields, layouts, custom masters"], ["roles", "Roles"],
  ["rules", "Connection rules and self sign-up"], ["approvals", "Approval policies"], ["documents", "Document types"], ["messages", "Message templates and notification rules"],
];

function CopyFrom({ c, writable, onDone }: { c: Company; writable: boolean; onDone: () => void }) {
  const others = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const [from, setFrom] = useState("");
  const [parts, setParts] = useState<string[]>(PARTS.map(([k]) => k));
  const copy = useMutation({ mutationFn: () => call<CopyStep[]>(`/tenants/${c.id}/copy`, { method: "POST", body: { from, parts } }), onSuccess: onDone });
  return (
    <SettingsSection title="Copy from another company" description="Sets this company up like another: a trial like a company that works the same way, or a template you keep. Its name, details, people, connections and records stay its own.">
      <SettingRow title="Copy from" htmlFor="copy-from">
        <select id="copy-from" className="input" value={from} onChange={(e) => setFrom(e.target.value)} disabled={!writable}>
          <option value="">Choose a company</option>
          {(others.data ?? []).filter((o) => o.id !== c.id).map((o) => <option key={o.id} value={o.id}>{o.name} ({o.slug})</option>)}
        </select>
      </SettingRow>
      {PARTS.map(([k, label]) => <SettingRow key={k} title={label}><Switch label={label} checked={parts.includes(k)} disabled={!writable} onChange={(on) => setParts(on ? [...parts, k] : parts.filter((p) => p !== k))} /></SettingRow>)}
      <SettingRow title=""><Button tone="primary" disabled={!writable || !from || !parts.length} busy={copy.isPending} onClick={() => copy.mutate()}>Copy the set-up</Button></SettingRow>
      {copy.error && <p className="signin-error" role="alert">{(copy.error as Error).message}</p>}
      {copy.data && <div className="platform-note" role="status"><CopyResult steps={copy.data} /></div>}
    </SettingsSection>
  );
}

function Downloads({ c, writable }: { c: Company; writable: boolean }) {
  const exporting = useMutation({ mutationFn: (kind: "configuration" | "records") => download(`/tenants/${c.id}/export/${kind}`, `${c.slug}-${kind}.json`) });
  return (
    <SettingsSection title="Download" description="Files to keep, or to set up another server.">
      <SettingRow title="Set-up" description="A company file: settings, areas, desks, roles, lists, layouts and connections without their secrets."><Button disabled={!writable} busy={exporting.isPending && exporting.variables === "configuration"} onClick={() => exporting.mutate("configuration")}>Download</Button></SettingRow>
      <SettingRow title="Records" description="Every record of the company: masters, trips, money. Not its people, sign-ins, log or messages."><Button disabled={!writable} busy={exporting.isPending && exporting.variables === "records"} onClick={() => exporting.mutate("records")}>Download</Button></SettingRow>
      {exporting.error && <p className="signin-error" role="alert">{(exporting.error as Error).message}</p>}
    </SettingsSection>
  );
}

/** The records as they are stored, for a developer who needs to see or change something no form shows. */
function Raw({ c, b, writable, onSaved }: { c: Company; b: Bundle; writable: boolean; onSaved: (next: Bundle) => void }) {
  const [which, setWhich] = useState<"company" | "finance">("company");
  const value = which === "company" ? b.company : b.finance ? { money: b.finance.money, billing: b.finance.billing } : null;
  const text = JSON.stringify(value, null, 2);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  useEffect(() => { setDraft(text); setEditing(false); }, [text]);
  let parsed: Plain | null = null;
  let bad = "";
  try { parsed = JSON.parse(draft) as Plain; } catch (e) { bad = (e as Error).message; }
  useUnsaved(editing && draft !== text, `The raw ${which === "company" ? "company record" : "money settings"} you edited ${"isn't"} saved.`);
  const save = useMutation({
    mutationFn: () => {
      const { id: _id, version: _v, createdAt: _c, updatedAt: _u, updatedBy: _b, createdBy: _cb, tenantId: _t, rateFeed: _f, singleton: _s, ...rest } = parsed!;
      return call<{ settings: Bundle }>(`/tenants/${c.id}/settings/${which}`, { method: "PUT", body: { ...rest, version: which === "company" ? b.company?.version : b.finance?.version } });
    },
    onSuccess: (r) => { onSaved(r.settings); setEditing(false); },
  });
  return (
    <SettingsSection title="Raw view" description="The settings exactly as stored. For a developer checking something the forms don't show; the forms above are the safer way to change them. Saving here goes through the same checks.">
      <SettingRow title="Record"><Segmented choice label="Record" value={which} onChange={(v) => setWhich(v)} options={[{ value: "company", label: "Company record" }, { value: "finance", label: "Money settings" }]} /></SettingRow>
      <div className="platform-json">
        <textarea aria-label="Settings as JSON" className="mono" rows={Math.min(28, Math.max(8, draft.split("\n").length + 1))} value={draft} onChange={(e) => setDraft(e.target.value)} readOnly={!editing} spellCheck={false} />
        {bad && editing && <p className="signin-error">Not valid JSON: {bad}</p>}
        {save.error && <p className="signin-error" role="alert">{(save.error as Error).message}</p>}
        <div className="platform-actions">
          {!editing && writable && value && <Button onClick={() => setEditing(true)}>Edit as JSON</Button>}
          {editing && <><Button tone="quiet" onClick={() => { setDraft(text); setEditing(false); }}>Cancel</Button><Button tone="primary" busy={save.isPending} disabled={!parsed || draft === text} onClick={() => save.mutate()}>Save the raw record</Button></>}
        </div>
      </div>
      {b.company && "logoUrl" in b.company && <p className="muted">logoUrl is kept from an older version and nothing reads it now; the logo comes from Brand.</p>}
    </SettingsSection>
  );
}
