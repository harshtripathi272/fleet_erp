import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ChoiceChips, Drawer, Field, Segmented, Status, Switch, SwitchField } from "../ui/kit";
import { call, LIMIT_WORDS, LOCK_WORDS, showPath, showValue, type Banner, type Change, type Company, type LimitKey, type LockKey } from "./api";
import type { Bundle } from "./CompanySettings";
import { CATALOG, type CatalogSetting } from "./settingsCatalog";
import { PlatformTable } from "./Table";

/**
 * One change to several companies at once (multi-tenant): a limit, the plan, the notice, the areas allowed, a lock,
 * or one setting of how they work. A preview says what changes in each company, from what to what, before anything
 * is changed; the result says which companies changed, which were already so, and which failed and why.
 */

type Kind = "limits" | "plan" | "banner" | "allowedAreas" | "locks" | "setting";
const KINDS: [Kind, string][] = [["plan", "Plan"], ["limits", "A limit"], ["banner", "Notice"], ["allowedAreas", "Areas allowed"], ["locks", "Set by the platform"], ["setting", "One setting"]];

interface PreviewRow { id: string; slug: string; name: string; changes: Change[]; problem: string | null }
interface ResultRow { id: string; slug: string; name: string; ok: boolean; changed: boolean; changes: Change[]; error?: string }

/** A setting offered for several companies: one about how the company works, with a control that fits one value. */
interface Offered { path: string; title: string; group: string; control: CatalogSetting["control"] }
const OFFERED_PATH = /^((operations|maintenance|freight|regional|watermark)\.[A-Za-z]+|dateFormat|fiscalYearStartMonth|allowSelfRegistration)$/;
const OFFERED_KINDS = new Set(["switch", "choice", "select", "chips", "number", "text"]);

function offeredSettings(b: Bundle | undefined): Offered[] {
  const fromCatalog = CATALOG.flatMap((g) => g.sections.flatMap((s) => s.settings
    .filter((x) => x.doc === "company" && !x.notBuilt && OFFERED_PATH.test(x.path) && OFFERED_KINDS.has(x.control.kind))
    .map((x) => ({ path: x.path, title: x.title, group: g.title, control: x.control }))));
  const areas = (b?.areas ?? []).filter((a) => !a.always && a.state !== "not-built").map((a) => ({ path: `areas.${a.key}`, title: `${a.name} switched on`, group: "Areas switched on", control: { kind: "switch" } as const }));
  const stages = (b?.workspace?.stages ?? []).filter((s) => s.optional).map((s) => ({ path: `stages.${s.key}.off`, title: `${s.defaultName} stage switched off`, group: "Stages", control: { kind: "switch" } as const }));
  return [...areas, ...stages, ...fromCatalog];
}

export function Bulk({ companies, onClose }: { companies: Company[]; onClose: () => void }) {
  const qc = useQueryClient();
  const ids = companies.map((c) => c.id);
  // The lists (areas, stages) are the same in every company; read them from the first.
  const bundle = useQuery({ queryKey: ["tenant-settings", ids[0]], queryFn: () => call<Bundle>(`/tenants/${ids[0]}/settings`), enabled: ids.length > 0 });
  const offered = useMemo(() => offeredSettings(bundle.data), [bundle.data]);
  const [kind, setKind] = useState<Kind>("plan");
  const [plan, setPlan] = useState("");
  const [limitKey, setLimitKey] = useState<LimitKey>("vehicles");
  const [limit, setLimit] = useState("");
  const [bannerText, setBannerText] = useState("");
  const [bannerTone, setBannerTone] = useState<Banner["tone"]>("info");
  const [everyArea, setEveryArea] = useState(true);
  const [areas, setAreas] = useState<string[]>([]);
  const [lockKey, setLockKey] = useState<LockKey>("areas");
  const [locked, setLocked] = useState(true);
  const [path, setPath] = useState("");
  const [value, setValue] = useState<unknown>(undefined);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [results, setResults] = useState<ResultRow[] | null>(null);
  const setting = offered.find((o) => o.path === path);

  const change = (): Record<string, unknown> => {
    switch (kind) {
      case "plan": return { kind, plan: plan.trim() || null };
      case "limits": return { kind, limits: { [limitKey]: limit.trim() === "" ? null : Number(limit) } };
      case "banner": return { kind, banner: bannerText.trim() ? { text: bannerText.trim(), tone: bannerTone } : null };
      case "allowedAreas": return { kind, allowedAreas: everyArea ? null : areas };
      case "locks": return { kind, locks: { [lockKey]: locked } };
      default: return { kind, path, value };
    }
  };
  const ready = kind !== "setting" || (Boolean(setting) && value !== undefined && value !== "");
  const edited = () => { setPreview(null); setResults(null); };
  const look = useMutation({ mutationFn: () => call<PreviewRow[]>("/bulk/preview", { method: "POST", body: { ids, change: change() } }), onSuccess: (r) => { setPreview(r); setResults(null); } });
  const apply = useMutation({
    mutationFn: () => call<ResultRow[]>("/bulk/apply", { method: "POST", body: { ids, change: change() } }),
    onSuccess: (r) => { setResults(r); setPreview(null); void qc.invalidateQueries({ queryKey: ["tenants"] }); for (const id of ids) void qc.invalidateQueries({ queryKey: ["tenant", id] }); },
  });
  const changing = (preview ?? []).filter((r) => r.changes.length && !r.problem).length;
  const set = <T,>(fn: (v: T) => void) => (v: T) => { fn(v); edited(); };

  let editor: ReactNode = null;
  if (kind === "plan") editor = <Field label="Plan" hint="Empty: no plan label."><input value={plan} maxLength={60} onChange={(e) => set(setPlan)(e.target.value)} placeholder="Trial, Basic, Pro…" /></Field>;
  if (kind === "limits") editor = (
    <>
      <Field label="Limit"><select value={limitKey} onChange={(e) => set(setLimitKey)(e.target.value as LimitKey)}>{(Object.keys(LIMIT_WORDS) as LimitKey[]).map((k) => <option key={k} value={k}>{LIMIT_WORDS[k]}</option>)}</select></Field>
      <Field label="At most" hint="Empty: no limit."><input type="number" min={0} className="platform-number" value={limit} onChange={(e) => set(setLimit)(e.target.value)} placeholder="No limit" /></Field>
    </>
  );
  if (kind === "banner") editor = (
    <>
      <Field label="Notice" hint="Shown at the top of every screen of each company. Empty: the notice is removed."><input value={bannerText} maxLength={300} onChange={(e) => set(setBannerText)(e.target.value)} placeholder="No notice" /></Field>
      <div className="field"><span className="field-label">Kind</span><Segmented<Banner["tone"]> label="Kind of notice" choice value={bannerTone} onChange={set(setBannerTone)} options={[{ value: "info", label: "Information" }, { value: "warning", label: "Warning" }]} /></div>
    </>
  );
  if (kind === "allowedAreas") editor = (
    <>
      <SwitchField label="Every area" hint="An area not allowed is switched off in the company and its Owner can't switch it on. Its records are kept." checked={everyArea} onChange={set(setEveryArea)} />
      {!everyArea && <ChoiceChips label="Areas allowed" value={areas} onChange={set(setAreas)} options={(bundle.data?.areas ?? []).filter((a) => !a.always && a.state !== "not-built").map((a) => ({ value: a.key, label: a.name }))} />}
    </>
  );
  if (kind === "locks") editor = (
    <>
      <Field label="Part" hint={LOCK_WORDS[lockKey][1]}><select value={lockKey} onChange={(e) => set(setLockKey)(e.target.value as LockKey)}>{(Object.keys(LOCK_WORDS) as LockKey[]).map((k) => <option key={k} value={k}>{LOCK_WORDS[k][0]}</option>)}</select></Field>
      <SwitchField label="Only the platform changes it" checked={locked} onChange={set(setLocked)} />
    </>
  );
  if (kind === "setting") editor = (
    <>
      <Field label="Setting" hint="Settings of how a company works. Its name, details and logo are its own and aren't offered here.">
        <select value={path} onChange={(e) => { setPath(e.target.value); const o = offered.find((x) => x.path === e.target.value); setValue(o?.control.kind === "switch" ? true : o?.control.kind === "chips" ? [] : undefined); edited(); }}>
          <option value="">Choose a setting</option>
          {[...new Set(offered.map((o) => o.group))].map((g) => <optgroup key={g} label={g}>{offered.filter((o) => o.group === g).map((o) => <option key={o.path} value={o.path}>{o.title}</option>)}</optgroup>)}
        </select>
      </Field>
      {setting && <ValueInput control={setting.control} title={setting.title} value={value} onChange={set(setValue)} />}
    </>
  );

  return (
    <Drawer open title={`Change ${companies.length} ${companies.length === 1 ? "company" : "companies"}`} onClose={onClose}
      footer={results ? <Button tone="primary" onClick={onClose}>Done</Button> : <>
        <Button onClick={onClose}>Cancel</Button>
        {preview ? <Button tone="primary" busy={apply.isPending} disabled={!changing} onClick={() => apply.mutate()}>{changing ? `Change ${changing} ${changing === 1 ? "company" : "companies"}` : "Nothing to change"}</Button>
          : <Button tone="primary" busy={look.isPending} disabled={!ready} onClick={() => look.mutate()}>Show what changes</Button>}
      </>}>
      <div className="platform-form">
        <p className="muted">{companies.map((c) => c.name).join(", ")}.</p>
        <Field label="What to change">
          <select value={kind} onChange={(e) => { setKind(e.target.value as Kind); edited(); }}>{KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>
        </Field>
        {editor}
        {(look.error || apply.error) && <p className="signin-error" role="alert">{((look.error ?? apply.error) as Error).message}</p>}
        {preview && (
          <>
            <h3>What changes</h3>
            <p className="muted">Nothing is changed yet. Each company is changed on its own; one that can't take it is left as it is.</p>
            <ChangesTable rows={preview.map((r) => ({ ...r, state: r.problem ? <Status tone="bad">Can't: {r.problem}</Status> : !r.changes.length ? <Status tone="mute">Already so</Status> : <Status tone="info">Changes</Status> }))} />
          </>
        )}
        {results && (
          <>
            <h3>Done</h3>
            <p className="platform-note" role="status">{results.filter((r) => r.ok && r.changed).length} changed, {results.filter((r) => r.ok && !r.changed).length} already so, {results.filter((r) => !r.ok).length} failed. Each change is in the platform's log.</p>
            <ChangesTable rows={results.map((r) => ({ ...r, state: !r.ok ? <Status tone="bad">Failed: {r.error}</Status> : r.changed ? <Status tone="ok">Changed</Status> : <Status tone="mute">Already so</Status> }))} />
          </>
        )}
      </div>
    </Drawer>
  );
}

function ChangesTable({ rows }: { rows: { id: string; name: string; changes: Change[]; state: ReactNode }[] }) {
  return (
    <PlatformTable>
      <thead><tr><th>Company</th><th>Result</th><th>From → to</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.name}</td>
            <td className="platform-changes">{r.state}</td>
            <td className="platform-changes">{r.changes.length ? <ul>{r.changes.map((c, i) => <li key={i}><span className="platform-change-path">{showPath(c.path)}</span>: {showValue(c.from)} → <strong>{showValue(c.to)}</strong></li>)}</ul> : <span className="muted">—</span>}</td>
          </tr>
        ))}
      </tbody>
    </PlatformTable>
  );
}

/** One value for a setting, with the control its form uses. */
function ValueInput({ control, title, value, onChange }: { control: CatalogSetting["control"]; title: string; value: unknown; onChange: (v: unknown) => void }) {
  switch (control.kind) {
    case "switch":
      return <div className="field"><span className="field-label">Set to</span><span className="platform-inline-control"><Switch label={title} checked={value === true} onChange={onChange} /> {value === true ? "On" : "Off"}</span></div>;
    case "choice":
    case "select":
      return (
        <Field label="Set to">
          <select value={String(value ?? "")} onChange={(e) => onChange(e.target.value || undefined)}>
            <option value="">Choose</option>
            {control.options.map((o) => <option key={o.value} value={o.value}>{typeof o.label === "string" ? o.label : o.value}</option>)}
          </select>
        </Field>
      );
    case "chips":
      return <ChoiceChips label="Set to" value={(value as string[] | undefined) ?? []} onChange={onChange} options={control.options} />;
    case "number":
      return <Field label={`Set to${control.unit ? ` (${control.unit})` : ""}`}><input type="number" className="platform-number" step={control.step} min={control.min} max={control.max} value={value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} /></Field>;
    case "text":
      return <Field label="Set to"><input value={String(value ?? "")} maxLength={control.max} onChange={(e) => onChange(e.target.value)} /></Field>;
    default:
      return null;
  }
}
