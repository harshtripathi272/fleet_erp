import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Download, Plus } from "lucide-react";
import { api, authorizedFetch } from "../api/client";
import type { Rec } from "../api/adapter";
import { SettingField } from "../settings/ConnectionsSettings";
import { COMING_SOON } from "../ui/comingSoon";
import { Button, ChoiceChips, Field, FieldGroup, Segmented, SettingRow, SettingsSection, Status, Switch } from "../ui/kit";
import { CURRENCIES, countryOf } from "./countries";
import { bad, FileDrop, LockedNote, saveBlob, useSetUp, type MasterOption, type TargetField } from "./context";

/* ---------- Connections ---------- */

interface FieldSpec { key: string; label: string; hint?: string; type: "string" | "number" | "boolean" | "choice"; required: boolean; choices?: { value: string; label: string }[]; default?: unknown; min?: number; max?: number }
interface SecretSpec { key: string; label: string; required: boolean; hint?: string }
interface GuideLine { text: string; link?: string; linkText?: string; command?: string }
interface ProviderInfo { key: string; label: string; description?: string; simulated: boolean; fields: FieldSpec[]; secrets: SecretSpec[]; inbound?: boolean; ownSignature?: boolean; guide?: GuideLine[]; comingSoon?: string }
interface KindState { kind: string; label: string; description: string; whenNone: string; providers: ProviderInfo[] }

/** The server's own naming (secretEnvName), so the connection screens and the set-up say the same name. */
const envName = (prefix: string, code: string, key: string) => {
  const part = (x: string) => x.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `CONNECTION_${`${prefix}${part(code) || "X"}_${part(key)}`.slice(0, 50).replace(/_+$/, "")}`;
};
/** E-mail, then WhatsApp and SMS, and the rest in the server's order. */
const FIRST = ["email", "whatsapp", "sms", "storage"];

export function ConnectionsStep() {
  const { info } = useSetUp();
  const kinds = useQuery({ queryKey: ["connection-kinds"], queryFn: () => api<KindState[]>("/connection-kinds") });
  const [open, setOpen] = useState<string | null>("email");
  if (info.locked.includes("connections")) return <LockedNote what="Its e-mail, messages and other services are" />;
  if (kinds.error) return <div className="su-note bad">Couldn't load the services. {(kinds.error as Error).message} <button type="button" className="link-btn" onClick={() => void kinds.refetch()}>Try again</button></div>;
  if (kinds.isLoading) return <p className="muted">Loading the services…</p>;
  const sorted = [...(kinds.data ?? [])].sort((a, b) => (FIRST.indexOf(a.kind) + 1 || 99) - (FIRST.indexOf(b.kind) + 1 || 99));
  return (
    <div className="su-stack">
      <p className="su-lead">Each service works on a simulated stand-in until a real one is connected, so nothing here has to be done today. Real messages need a real service.</p>
      <section className="su-kinds">
        {sorted.map((k) => <KindRow key={k.kind} kind={k} open={open === k.kind} onToggle={() => setOpen(open === k.kind ? null : k.kind)} />)}
      </section>
    </div>
  );
}

function KindRow({ kind: k, open, onToggle }: { kind: KindState; open: boolean; onToggle: () => void }) {
  const { file, set, err, finish, info } = useSetUp();
  const list = (file.connections ?? []) as Rec[];
  const at = list.findIndex((c) => c.kind === k.kind);
  const chosen = at >= 0 ? list[at] : undefined;
  const provider = k.providers.find((p) => p.key === chosen?.provider);
  const soon = COMING_SOON.find((f) => f.kind === k.kind);
  // The server folder is what "this server's own" already means, so it isn't offered twice.
  const real = k.providers.filter((p) => !p.simulated && !(k.kind === "storage" && p.key === "local"));
  const simulated = k.providers.find((p) => p.simulated);

  const pick = (key: string) => {
    // A lock follows what's chosen: it always means "this one".
    const rules = (file.connectionRules ?? {}) as Record<string, { providers?: string[]; locked?: boolean }>;
    const rule = rules[k.kind];
    if (rule?.locked) {
      const to = key === "none" ? k.providers.find((p) => p.simulated)?.key : key;
      setTimeout(() => set("connectionRules", { ...rules, [k.kind]: { locked: true, ...(to ? { providers: [to] } : {}) } }), 0);
    } else if (rule?.providers?.length && key !== "none" && !rule.providers.includes(key)) {
      setTimeout(() => set("connectionRules", { ...rules, [k.kind]: { providers: [...rule.providers!, key] } }), 0);
    }
    if (key === "none") return set("connections", list.filter((_, i) => i !== at));
    const p = k.providers.find((x) => x.key === key)!;
    const settings = Object.fromEntries(p.fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default]));
    const next: Rec = {
      code: k.kind.toUpperCase(), name: p.label, kind: k.kind, provider: p.key, enabled: true, settings,
      secrets: Object.fromEntries(p.secrets.map((s) => [s.key, envName(info.secretPrefix, k.kind, s.key)])),
      ...(p.inbound && !p.ownSignature ? { webhookSecretEnv: envName(info.secretPrefix, k.kind, "signingSecret") } : {}),
    };
    set("connections", at >= 0 ? list.map((c, i) => (i === at ? next : c)) : [...list, next]);
  };
  const setting = (key: string, value: unknown) => {
    const field = provider?.fields.find((f) => f.key === key);
    const typed = field?.type === "number" && value !== "" ? Number(value) : value;
    const settings = { ...(chosen!.settings ?? {}), [key]: typed };
    if (typed === "" || typed === undefined) delete settings[key];
    set("connections", list.map((c, i) => (i === at ? { ...c, settings } : c)));
  };
  const problem = at >= 0 ? err(`connections.${at}`) : undefined;
  const secretNames = chosen ? [...Object.entries((chosen.secrets ?? {}) as Record<string, string>).map(([key, name]) => ({ name, label: provider?.secrets.find((s) => s.key === key)?.label ?? key })), ...(chosen.webhookSecretEnv ? [{ name: String(chosen.webhookSecretEnv), label: "Signing secret" }] : [])] : [];

  return (
    <article className={`su-kind ${open ? "open" : ""}`}>
      <button type="button" className="su-kind-head" aria-expanded={open} onClick={onToggle}>
        <span className="su-kind-text">
          <strong>{k.label}{soon && <span className="status status-mute area-early">Using it on trips: coming soon</span>}</strong>
          <small>{k.description}</small>
        </span>
        <span className="su-kind-state">
          {chosen && provider && !provider.simulated ? <Status tone={problem ? "bad" : "ok"}>{provider.label}</Status>
            : simulated ? <Status tone="info">Simulated</Status> : <Status tone="mute">{k.kind === "storage" ? "On this server" : "Not connected"}</Status>}
          {open ? <ChevronUp size={17} aria-hidden /> : <ChevronDown size={17} aria-hidden />}
        </span>
      </button>
      {open && (
        <div className="su-kind-body">
          <FieldGroup label="How" wide hint={provider?.description ?? (simulated ? simulated.description ?? k.whenNone : k.whenNone)}>
            <div className="su-methods" role="radiogroup" aria-label={`${k.label} method`}>
              <button type="button" role="radio" aria-checked={!chosen || Boolean(provider?.simulated)} className={!chosen || provider?.simulated ? "on" : ""} onClick={() => pick("none")}>{simulated ? "Simulated" : k.kind === "storage" ? "This server's own" : "Not connected"}</button>
              {real.map((p) => <button key={p.key} type="button" role="radio" aria-checked={chosen?.provider === p.key} disabled={Boolean(p.comingSoon)} title={p.comingSoon} className={chosen?.provider === p.key ? "on" : ""} onClick={() => pick(p.key)}>{p.label}{p.comingSoon ? " · coming soon" : ""}</button>)}
            </div>
          </FieldGroup>
          {real.length === 0 && <p className="su-note">No real service for this yet: it stays simulated, and says so wherever it shows.</p>}
          {chosen && provider && !provider.simulated && (
            <>
              {(provider.guide ?? []).length > 0 && (
                <details className="su-kind-guide" open>
                  <summary>How to get these</summary>
                  <ol>
                    {provider.guide!.map((g, i) => (
                      <li key={i}>
                        {g.text.replace(/\{webhookUrl\}/g, "the address shown on its connection once it's set up")}
                        {g.link && <> <a className="su-link" href={g.link} target="_blank" rel="noreferrer">{g.linkText ?? "Open"}</a></>}
                        {g.command && <pre>{g.command}</pre>}
                      </li>
                    ))}
                  </ol>
                </details>
              )}
              {provider.fields.length > 0 && (
                <div className="grid-2">
                  {provider.fields.map((f) => <SettingField key={f.key} field={f as never} value={(chosen.settings?.[f.key] ?? "") as string} error={err(`connections.${at}.settings.${f.key}`)} onChange={(v) => setting(f.key, v)} />)}
                </div>
              )}
              {secretNames.length > 0 && (
                <div className="su-secrets">
                  <strong>Keys</strong>
                  <p>{finish === "package"
                    ? "Keys never go in the company file. The package's settings file asks for each of these, to fill in when you deploy."
                    : info.packages ? "Keys never go in the company file. Add these to this server's settings file, then restart it."
                    : "Keys are never typed into the app. Give each of these to whoever runs the app for you, with its value. The service starts working once they've added them; until then nothing is sent through it."}</p>
                  <ul>{secretNames.map((s) => <li key={s.name}><code>{s.name}=</code><span>{s.label}</span></li>)}</ul>
                </div>
              )}
              <DraftTest kind={k.kind} provider={provider} chosen={chosen} />
              <SettingRow title="Use it from the start" description="Off: it's set up, but the simulated stand-in keeps working until someone switches it on.">
                <Switch label="Use it from the start" checked={Boolean(chosen.enabled)} onChange={(v) => set("connections", list.map((c, i) => (i === at ? { ...c, enabled: v } : c)))} />
              </SettingRow>
            </>
          )}
          {/* For whoever sets a company up for someone else: a company doesn't limit itself. */}
          {info.packages && <CompanyChoice kind={k} chosenProvider={chosen?.provider as string | undefined} />}
        </div>
      )}
    </article>
  );
}

/** What whoever sets this company up lets it do with this service afterwards: enforced on the company's own copy. */
function CompanyChoice({ kind: k, chosenProvider }: { kind: KindState; chosenProvider?: string }) {
  const { file, set } = useSetUp();
  const rules = (file.connectionRules ?? {}) as Record<string, { providers?: string[]; locked?: boolean }>;
  const rule = rules[k.kind];
  const current = rule?.locked ? "locked" : rule?.providers?.length ? "some" : "any";
  const usable = k.providers.filter((p) => !p.comingSoon);
  const inUse = chosenProvider ?? usable.find((p) => p.simulated)?.key;
  const save = (next?: { providers?: string[]; locked?: boolean }) => {
    const out = { ...rules };
    if (next) out[k.kind] = next; else delete out[k.kind];
    set("connectionRules", Object.keys(out).length ? out : undefined);
  };
  const pick = (mode: string) => {
    if (mode === "any") save();
    else if (mode === "locked") save({ locked: true, ...(inUse ? { providers: [inUse] } : {}) });
    else save({ providers: usable.map((p) => p.key) });
  };
  const inUseName = usable.find((p) => p.key === inUse)?.label ?? "what's set up here";
  // Most companies choose freely, so this stays out of the way until someone wants it.
  const [open, setOpen] = useState(current !== "any");
  if (!open) return <button type="button" className="su-more su-limit" onClick={() => setOpen(true)}>Limit what this company can change</button>;
  return (
    <div className="su-company-choice">
      <FieldGroup label="What the company can do later" wide hint={current === "locked" ? `Locked to ${inUseName}. This company sees what's in use and can't change it.` : current === "some" ? "It can only choose from the ones ticked here." : "It can connect any of these itself. That's right for most companies."}>
        <Segmented choice label="What the company can do later" value={current} onChange={pick} options={[{ value: "any", label: "Choose any" }, { value: "some", label: "From a list" }, { value: "locked", label: "Locked" }]} />
      </FieldGroup>
      {current === "some" && (
        <ChoiceChips label={`${k.label} services offered`} options={usable.map((p) => ({ value: p.key, label: p.label }))} value={rule?.providers ?? []}
          onChange={(providers) => { if (providers.length && (!chosenProvider || providers.includes(chosenProvider))) save({ providers }); }} />
      )}
    </div>
  );
}

/** Tries the values on the form before anything is saved. It needs the keys set on this server, and says which aren't. */
function DraftTest({ kind, provider, chosen }: { kind: string; provider: ProviderInfo; chosen: Rec }) {
  const { info } = useSetUp();
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; missing?: string[] } | null>(null);
  const message = ["email", "sms", "whatsapp"].includes(kind);
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api("/connections/test-draft", { method: "POST", body: { kind, provider: provider.key, code: chosen.code, settings: chosen.settings ?? {}, secrets: chosen.secrets ?? {}, ...(message ? { to } : {}) } }));
    } catch (e) { setResult({ ok: false, message: (e as Error).message }); } finally { setBusy(false); }
  };
  return (
    <div className="su-draft-test">
      <span className="su-actions">
        {message && <input className="input" aria-label="Send the test message to" placeholder={kind === "email" ? "you@example.com" : "+260…"} value={to} onChange={(e) => setTo(e.target.value.trim())} />}
        <Button busy={busy} disabled={message && !to} onClick={() => void run()}>{message ? "Send a test message" : "Test it"}</Button>
      </span>
      {result && (result.missing?.length
        ? <p className="muted">Not tested yet: its keys aren't on the server. {info.packages ? "That's fine if it will run somewhere else, where they'll be set." : "Test it again under Masters, Connections, once they've been added."}</p>
        : <p>{result.ok ? <Status tone="ok">Works</Status> : <Status tone="bad">Didn't work</Status>} {result.message}</p>)}
    </div>
  );
}

/* ---------- Data ---------- */

/** Spreadsheets in the order they can be read: what a record points to comes before it. */
function inOrder(files: Rec[], masters: MasterOption[]) {
  const byKey = new Map(masters.map((m) => [m.key, m]));
  const chosen = new Set(files.map((f) => String(f.master)));
  const out: Rec[] = [];
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    for (const need of byKey.get(key)?.needs ?? []) if (chosen.has(need)) visit(need);
    const file = files.find((f) => f.master === key);
    if (file) out.push(file);
  };
  files.forEach((f) => visit(String(f.master)));
  return out;
}
/** The likeliest order to add them in, for a company starting from spreadsheets. */
const COMMON = ["currencies", "countries", "provinces", "cities", "places", "vehicles", "trailers", "drivers", "customers", "suppliers", "products", "routes"];

export function DataStep() {
  const { file, set, info, attachments, putFile, fileErrors, removeFile, err } = useSetUp();
  const masters = info.masters;
  const data = (file.data ?? {}) as Rec;
  const files = (data.files ?? []) as Rec[];
  const sample = String(data.sample ?? "none");
  const real = file.purpose !== "demo";
  const save = (next: Rec[]) => set("data.files", inOrder(next, masters));
  const add = (key?: string) => {
    const next = key ?? COMMON.find((m) => masters.some((x) => x.key === m) && !files.some((f) => f.master === m)) ?? masters.find((m) => !files.some((f) => f.master === m))?.key;
    if (next) save([...files, { master: next, file: `data/${next}.csv` }]);
  };
  const change = (i: number, master: string) => {
    const old = String(files[i]!.file);
    const path = `data/${master}.csv`;
    const body = attachments.find((a) => a.path === old);
    if (body) void putFile(path, new Blob([Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0))])).then((kept) => { if (kept) removeFile(old); });
    save(files.map((f, j) => (j === i ? { master, file: path } : f)));
  };
  const remove = (i: number) => { removeFile(String(files[i]!.file)); save(files.filter((_, j) => j !== i)); };
  /** What went wrong with a row's template or spreadsheet, said in that row (#334). */
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const say = (master: string, text: string) => setRowErrors((was) => ({ ...was, [master]: text }));
  const template = async (master: string) => {
    say(master, "");
    try { saveBlob(await (await authorizedFetch(`/meta/import/${master}/template`)).blob(), `${master}-template.csv`); } catch (e) { say(master, `The template didn't download. ${(e as Error).message}`); }
  };
  const attach = async (f: Rec, chosen: File) => {
    const master = String(f.master);
    if (/\.(xlsx?|xlsm|ods|numbers)$/i.test(chosen.name)) return say(master, `${chosen.name} is a spreadsheet, not a CSV. In it, choose Save as, then CSV; or finish the set-up and send the whole workbook under Masters, Company data.`);
    if (!/\.(csv|txt|tsv)$/i.test(chosen.name)) return say(master, `${chosen.name} isn't a CSV file.`);
    if (chosen.size > 10 * 1024 * 1024) return say(master, `${chosen.name} is ${(chosen.size / 1048576).toFixed(0)} MB. The limit is 10 MB: split it, or send it under Masters, Company data.`);
    if (!chosen.size) return say(master, `${chosen.name} is empty.`);
    say(master, "");
    await putFile(String(f.file), chosen);
  };
  const nameOf = (key: string) => masters.find((m) => m.key === key)?.label ?? key;

  return (
    <div className="su-stack">
      <SettingsSection title="Lists and samples" description="The usual lists save a real company typing what every transport company has. The samples are a made-up operation to look around in.">
        <div className="su-pad su-choose" role="radiogroup" aria-label="What it starts with">
          {[
            { value: "starter", title: "Just the usual lists", text: "Payment methods, vehicle types and makes, units, expense types, document types, numbering and approvals. Nothing made up; all editable." },
            { value: "none", title: "None", text: "Starts empty, for a company bringing all its own lists." },
            { value: "small", title: "Small", text: "Only the masters: a few trucks, drivers, customers and routes, to run your own trips on." },
            { value: "full", title: "Full", text: "The masters and a working operation: trips under way, requests waiting and settlements done." },
          ].map((o) => (
            <button key={o.value} type="button" role="radio" aria-checked={sample === o.value} className={`su-choice ${sample === o.value ? "on" : ""}`} onClick={() => set("data.sample", o.value)}>
              <span className="su-choice-head"><strong>{o.title}</strong></span>
              <span className="su-choice-text">{o.text}</span>
            </button>
          ))}
        </div>
        {real && (sample === "small" || sample === "full") && <p className="su-note bad">This is set up as a real company. Sample data mixes made-up records with its real ones, and they're awkward to remove. Choose None, unless this is only a try-out.</p>}
      </SettingsSection>

      <SettingsSection title="The company's own records" description={err("data.files") ?? "Spreadsheets to bring in: one for each master, as CSV. Download a template for the exact columns. A row that's already there is left alone. The order is worked out for you."}>
        {files.length > 0 && (
          <div className="cust-table-wrap su-table">
            <table className="cust-table su-files su-cards">
              <thead><tr><th>Goes into</th><th>Spreadsheet</th><th>Checked</th><th>Needs first</th><th aria-label="Actions" /></tr></thead>
              <tbody>
                {files.map((f, i) => {
                  const body = attachments.find((a) => a.path === f.file);
                  const needs = (masters.find((m) => m.key === f.master)?.needs ?? []).filter((n) => !files.some((x) => x.master === n));
                  return (
                    <tr key={String(f.file)}>
                      <td data-label="Goes into">
                        <select className="input" aria-label={`Master of spreadsheet ${i + 1}`} value={String(f.master)} onChange={(e) => change(i, e.target.value)}>
                          {masters.map((m) => <option key={m.key} value={m.key} disabled={m.key !== f.master && files.some((x) => x.master === m.key)}>{m.label}</option>)}
                        </select>
                        {err(`data.files.${i}`) && <span className="su-bad-text">{err(`data.files.${i}`)}</span>}
                      </td>
                      <td data-label="Spreadsheet">
                        <FileDrop accept=".csv,text/csv" label="Drop a CSV or choose one" error={rowErrors[String(f.master)] || fileErrors[String(f.file)]} onFile={(chosen) => void attach(f, chosen)} chosen={body ? <span className="su-file-name">{String(f.file).split("/").pop()}</span> : undefined} />
                      </td>
                      <td className="su-sheet-state" data-label="Checked">{body ? <SheetCheck master={String(f.master)} path={String(f.file)} body={body.data} others={files.filter((x) => x !== f).map((x) => String(x.master))} /> : "—"}</td>
                      <td data-label="Needs first">{needs.length ? <span className="muted">{needs.slice(0, 3).map(nameOf).join(", ")}{needs.length > 3 ? "…" : ""}</span> : <span className="muted">Nothing else</span>}</td>
                      <td className="su-row-actions">
                        <Button size="sm" tone="quiet" onClick={() => void template(String(f.master))}><Download size={14} /> Template</Button>
                        <Button size="sm" tone="quiet" onClick={() => remove(i)}>Remove</Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {real && <p className="su-note">Easier for most: one Excel workbook for customers, places, trucks, drivers, routes and contracts together. You get it when the set-up is done, and any time under Masters, Company data. Use this step only for CSV files you already have.</p>}
        <div className="su-pad"><Button onClick={() => add()}><Plus size={15} /> Add a spreadsheet</Button></div>
      </SettingsSection>
    </div>
  );
}

interface SheetResult { rows: number; ready: number; exists: number; warnings?: string[]; problems: { row: number; column: string; message: string }[]; problemCount?: number }

/** Checks a spreadsheet as soon as it's added, so a bad row is found here and not at the finish. */
function SheetCheck({ master, path, body, others }: { master: string; path: string; body: string; others: string[] }) {
  const [result, setResult] = useState<SheetResult | null>(null);
  const [failed, setFailed] = useState("");
  const [open, setOpen] = useState(false);
  const [again, setAgain] = useState(0);
  const othersKey = others.join(",");
  useEffect(() => {
    let stale = false;
    setResult(null);
    setFailed("");
    // The file is on its way to the draft as this runs, so it waits a moment for it to land.
    const t = setTimeout(() => {
      api<SheetResult>("/setup-kit/check-sheet", { method: "POST", body: { master, path, others } })
        .then((r) => { if (!stale) setResult(r); })
        .catch((e: Error) => { if (!stale) setFailed(e.message); });
    }, 500);
    return () => { stale = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- othersKey is `others` as a value
  }, [master, path, body, othersKey, again]);
  if (failed) return <span className="su-bad-text">{failed} <button type="button" className="link-btn" onClick={() => setAgain((n) => n + 1)}>Check again</button></span>;
  if (!result) return <span className="muted">Checking…</span>;
  const count = result.problemCount ?? result.problems.length;
  if (!result.rows) return <span className="su-bad-text">No rows in it. The first line names the columns, and each line after it is one record.</span>;
  // What was read differently from how it was typed, and rows the company already has (#223, #240).
  const notes = [
    ...(result.exists ? [`${result.exists.toLocaleString()} already there, left as ${result.exists === 1 ? "it is" : "they are"}.`] : []),
    ...(result.warnings ?? []),
  ];
  const noted = notes.length > 0 && <small className="su-sheet-notes">{notes.slice(0, 5).map((n, i) => <span key={i}>{n}</span>)}{notes.length > 5 && <span>And {notes.length - 5} more.</span>}</small>;
  if (!count) return <><Status tone="ok">{result.ready === result.rows ? `${result.rows.toLocaleString()} ${result.rows === 1 ? "row" : "rows"} fine` : `${result.ready.toLocaleString()} to add`}</Status>{noted}</>;
  return (
    <span className="su-sheet-bad">
      <button type="button" className="su-more" aria-expanded={open} onClick={() => setOpen(!open)}><Status tone="bad">{count} to fix, of {result.rows} {result.rows === 1 ? "row" : "rows"}</Status>{open ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}</button>
      {open && (
        <ul>
          {result.problems.slice(0, 30).map((p, i) => <li key={i}>Row {p.row}, {p.column}: {p.message}</li>)}
          {count > 30 && <li>And {count - 30} more.</li>}
        </ul>
      )}
      {noted}
    </span>
  );
}

/* ---------- Where it runs ---------- */

export function WhereStep({ packageOnly }: { packageOnly?: boolean }) {
  const { file, set, replace, info, finish, setFinish, err } = useSetUp();
  const deploy = (file.deploy ?? { target: "compose" }) as Rec;
  const target = info.targets.find((t) => t.key === deploy.target);
  const pick = (key: string) => {
    setFinish("package");
    const next = info.targets.find((t) => t.key === key);
    // Each platform starts on its own defaults; what's common carries over.
    const defaults = Object.fromEntries((next?.fields ?? []).filter((f) => f.default !== undefined).map((f) => [f.key, f.default]));
    replace({ ...file, deploy: { ...defaults, target: key, ...(deploy.domain ? { domain: deploy.domain } : key === "gcp" ? { domainMode: "none" } : {}), ...(deploy.smtp ? { smtp: deploy.smtp } : {}), ...(deploy.image ? { image: deploy.image } : {}) } });
  };
  const setField = (f: TargetField, raw: string) => {
    const value = f.type === "number" ? (raw === "" ? undefined : Number(raw)) : raw.trim();
    let next = { ...deploy, [f.key]: value };
    if (value === undefined || value === "") { next = { ...next }; delete next[f.key]; }
    // An address needs a way to connect; no address, nothing to connect.
    if (f.key === "domain" && deploy.target === "gcp") {
      if (!value) next.domainMode = "none";
      else if (deploy.domainMode === "none") next.domainMode = "lb";
    }
    replace({ ...file, deploy: next });
  };
  const fieldControl = (f: TargetField) => {
                const label = `${f.label}${f.required ? " *" : ""}`;
                const value = String(deploy[f.key] ?? f.default ?? "");
                if (f.type === "choice") {
                  return (
                    <Field key={f.key} label={label} hint={bad(err(`deploy.${f.key}`)) ?? f.hint}>
                      <select className="input" value={value} disabled={f.key === "domainMode" && !deploy.domain} onChange={(e) => setField(f, e.target.value)}>
                        {(f.choices ?? []).map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                      </select>
                    </Field>
                  );
                }
                return (
                  <Field key={f.key} label={label} hint={bad(err(`deploy.${f.key}`)) ?? f.hint}>
                    <input className={`input ${f.type === "text" && f.key !== "domain" ? "su-mono" : ""}`} type={f.type === "number" ? "number" : "text"} min={f.min} max={f.max} placeholder={f.placeholder} value={String(deploy[f.key] ?? (f.type === "number" ? f.default ?? "" : ""))} onChange={(e) => setField(f, e.target.value)} />
                  </Field>
                );
              };
  const advanced = (target?.fields ?? []).filter((f) => f.advanced);
  const smtp = (deploy.smtp ?? {}) as Rec;
  const emailConnected = ((file.connections ?? []) as Rec[]).some((c) => c.kind === "email" && c.enabled && c.provider === "smtp");
  return (
    <div className="su-stack">
      <section className="su-where" role="radiogroup" aria-label="Where it runs">
        {!packageOnly && (
          <button type="button" role="radio" aria-checked={finish === "here"} className={`su-where-row ${finish === "here" ? "on" : ""}`} onClick={() => setFinish("here")}>
            <span><strong>This copy, right here</strong><small>What you're signed in to becomes this company, straight away, to try it out. You can package it whenever it's right.</small></span>
            <Status tone="ok">Ready now</Status>
          </button>
        )}
        {info.packages ? info.targets.map((t) => {
          const on = finish === "package" && deploy.target === t.key;
          return (
            <button key={t.key} type="button" role="radio" aria-checked={on} className={`su-where-row ${on ? "on" : ""}`} onClick={() => pick(t.key)}>
              <span><strong>{t.label}</strong><small>{(t.needs ?? []).join(" · ")}</small></span>
              <Status tone={t.state === "tested" ? "ok" : t.state === "dry-run" ? "wait" : "mute"}>{t.state === "tested" ? "Tested" : t.state === "dry-run" ? "Dry run only" : "Script only"}</Status>
            </button>
          );
        }) : <p className="su-note">This copy doesn't make packages for other companies. Its server setting SETUP_PACKAGES turns them off.</p>}
      </section>

      {finish === "package" && target && (
        <>
          <SettingsSection title={`Settings for ${target.label}`} description={target.state === "tested" ? undefined : target.state === "dry-run" ? "Its script has been checked as a dry run, but not yet run against a real project." : "Its script has been written, but not yet run for real."}>
            <div className="su-pad grid-2">
              {(target.fields ?? []).filter((f) => !f.advanced).map(fieldControl)}
            </div>
            {advanced.length > 0 && (
              <details className="su-more-settings" open={advanced.some((f) => deploy[f.key] !== undefined && String(deploy[f.key]) !== String(f.default ?? ""))}>
                <summary>More options</summary>
                <div className="grid-2">{advanced.map(fieldControl)}</div>
              </details>
            )}
          </SettingsSection>
          {!emailConnected && (
            <SettingsSection title="E-mail server" description={err("deploy.smtp") ?? "Optional. With one, people get invitations and password resets by e-mail. Without one, the owner signs in with a password you set in OWNER_PASSWORD, and sets everyone else's under Users."}>
              <div className="su-pad grid-2">
                <Field label="Server"><input className="input su-mono" value={String(smtp.host ?? "")} onChange={(e) => set("deploy.smtp", e.target.value ? { port: 587, ...smtp, host: e.target.value.trim() } : undefined)} placeholder="smtp.example.com" /></Field>
                <Field label="Port" hint={bad(err("deploy.smtp.port")) ?? (smtp.port !== undefined && !(Number.isInteger(smtp.port) && smtp.port >= 1 && smtp.port <= 65535) ? "A whole number from 1 to 65535." : "Usually 587. Leave it empty for that.")}><input className="input" type="number" min={1} max={65535} disabled={!smtp.host} value={String(smtp.port ?? "")} placeholder="587" onChange={(e) => set("deploy.smtp.port", e.target.value === "" ? undefined : Number(e.target.value))} /></Field>
                <Field label="E-mails come from" hint={bad(err("deploy.smtp.from"))}><input className="input" disabled={!smtp.host} value={String(smtp.from ?? "")} onChange={(e) => set("deploy.smtp.from", e.target.value)} placeholder="Acme Fleet <fleet@acme.example>" /></Field>
                <Field label="Account" hint="Its password is one of the secrets in the next step."><input className="input" disabled={!smtp.host} value={String(smtp.user ?? "")} onChange={(e) => set("deploy.smtp.user", e.target.value.trim())} /></Field>
              </div>
            </SettingsSection>
          )}
        </>
      )}
    </div>
  );
}

/* ---------- Review ---------- */

export const STEP_WORDS: Record<string, string> = { company: "Company details", settings: "Settings", owner: "The owner", clear: "Clearing this copy" };
const OUTCOME: Record<string, { tone: "ok" | "wait" | "bad" | "info" | "mute"; word: string }> = {
  created: { tone: "ok", word: "Added" }, updated: { tone: "ok", word: "Updated" }, unchanged: { tone: "mute", word: "No change" }, skipped: { tone: "wait", word: "Skipped" }, failed: { tone: "bad", word: "Failed" },
};
export const stepName = (step: string) => STEP_WORDS[step]
  ?? step.replace(/^data data\//, "Spreadsheet ").replace(/^brand files\//, "Logo ").replace(/^sample data$/, "Sample data").replace(/^usual lists$/, "The usual lists").replace(/^role /, "Role ").replace(/^connection /, "Connection ").replace(/^staff /, "").replace(/^currency /, "Currency ").replace(/^country /, "Country ").replace(/^regional /, "Region: ");

export interface Result { step: string; outcome: string; detail?: string }
/** The server lists what it changed by field; this says it in words. */
const SETTING_WORDS: Record<string, string> = {
  timezone: "time zone", dateFormat: "date format", fiscalYearStartMonth: "financial year", regional: "clock and number style", countryId: "country",
  baseCurrencyId: "base currency", vocabulary: "words", stages: "trip stages", desks: "desks", modules: "areas", allowSelfRegistration: "signing up",
  legalName: "legal name", tradingName: "trading name", registrationNumber: "registration number", taxId: "tax ID", address: "address", phone: "phone", email: "e-mail", website: "website",
  freight: "freight rules", rateFeed: "other currencies", productName: "product name", operations: "trip rules", maintenance: "maintenance rules", watermark: "watermark", brand: "brand",
};
const detailWords = (r: Result) => ((r.step === "settings" || r.step === "company") && r.detail && /^[\w\s,()]+$/.test(r.detail)
  ? r.detail.replace(/\s*\([^)]*\)/g, "").split(", ").map((k) => SETTING_WORDS[k] ?? k).join(", ").replace(/^./, (c) => c.toUpperCase())
  : r.detail);
export function ResultList({ results }: { results: Result[] }) {
  const { file } = useSetUp();
  /** A connection by its name, not the code it's kept under. */
  const named = (step: string) => {
    const place = /^(currency|country) ([A-Z]{2,3})$/.exec(step);
    if (place) return (place[1] === "country" ? countryOf(place[2])?.name : CURRENCIES.find((c) => c.code === place[2])?.name) ?? stepName(step);
    const code = /^connection (.+)$/.exec(step)?.[1];
    return (code && ((file.connections ?? []) as Rec[]).find((c) => c.code === code)?.name as string | undefined) || stepName(step);
  };
  return (
    <ul className="su-results" aria-live="polite">
      {results.map((r, i) => (
        <li key={i} className={r.outcome === "failed" ? "bad" : ""}>
          <span className="su-result-step">{named(r.step)}</span>
          <span className="su-result-detail">{detailWords(r)}</span>
          <Status tone={OUTCOME[r.outcome]?.tone ?? "mute"}>{OUTCOME[r.outcome]?.word ?? r.outcome}</Status>
        </li>
      ))}
    </ul>
  );
}

/** Each step in a line, as the person answered it. */
export function useSummaries(): Record<string, string> {
  const { file, finish, info } = useSetUp();
  return useMemo(() => {
    const c = (file.company ?? {}) as Rec;
    const r = (file.regional ?? {}) as Rec;
    const b = (file.brand ?? {}) as Rec;
    const areas = file.areas as string[] | undefined;
    const staff = ((file.staff ?? []) as Rec[]).length;
    const connected = ((file.connections ?? []) as Rec[]).filter((x) => x.enabled).map((x) => String(x.name));
    const spreadsheets = ((file.data?.files ?? []) as Rec[]).length;
    const words = Object.keys(file.workspace?.vocabulary ?? {}).length;
    // How it works (#102): every setting the person changed counts, the kinds of cargo by name.
    const cargo = (file.operations?.cargoKinds as string[] | undefined) ?? [];
    const CARGO_WORD: Record<string, string> = { volume: "liquids", weighed: "weighed loads", counted: "counted goods" };
    // Changed from what the company has now, so a set-up nobody has touched says so.
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const settingsChanged = (["operations", "maintenance"] as const).flatMap((part) => Object.entries((file[part] ?? {}) as Rec).filter(([k, v]) => v !== undefined && k !== "cargoKinds" && !same(v, info.file[part]?.[k]))).length
      + (Array.isArray(file.workspace?.desks) && !same(file.workspace.desks, info.file.workspace?.desks) ? 1 : 0);
    const asIs = info.lastApplied ? "As it is now" : "The usual";
    const locks = Object.values((file.connectionRules ?? {}) as Record<string, { locked?: boolean }>).filter((r) => r.locked).length;
    const target = info.targets.find((t) => t.key === file.deploy?.target)?.label;
    const masterChanges = new Set([...((file.masters?.layouts ?? []) as Rec[]).map((l) => String(l.entity)), ...((file.masters?.fields ?? []) as Rec[]).map((f) => String(f.entity))]).size + ((file.masters?.customMasters ?? []) as Rec[]).length;
    const kept = (part: string, mine: string) => (info.locked.includes(part) ? "Set by whoever runs the app" : mine);
    return {
      start: info.purpose !== "demo" ? (info.locked.includes("regional") ? "Name and currency" : "Name, country and currency") : file.purpose === "demo" ? "A demonstration" : "A real company",
      company: String(c.tradingName || c.legalName || ""),
      masters: masterChanges ? `${masterChanges} changed` : "The usual",
      region: [countryOf(r.country)?.name ?? r.country, r.baseCurrency].filter(Boolean).join(" · "),
      brand: kept("brand", [b.files?.logo ? "Logo" : "", b.accent ? String(b.accent) : ""].filter(Boolean).join(" · ") || "The usual colour, no logo yet"),
      areas: kept("areas", areas ? `${areas.length} switched on` : "The usual"),
      work: [
        cargo.length && cargo.length < 3 ? `Carries ${cargo.map((k) => CARGO_WORD[k] ?? k).join(" and ")}` : "",
        settingsChanged ? `${settingsChanged} ${settingsChanged === 1 ? "setting" : "settings"} changed` : "",
        words ? `${words} ${words === 1 ? "word" : "words"} changed` : "",
      ].filter(Boolean).join(" · ") || asIs,
      people: `Owner${staff ? ` and ${staff} ${staff === 1 ? "person" : "people"}` : ""}`,
      connections: kept("connections", `${connected.length ? connected.join(", ") : "All simulated"}${locks ? ` · ${locks} locked` : ""}`),
      data: [file.data?.sample === "starter" ? "The usual lists" : file.data?.sample === "small" || file.data?.sample === "full" ? `${String(file.data.sample) === "full" ? "Full" : "Small"} sample` : "", spreadsheets ? `${spreadsheets} spreadsheet${spreadsheets === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") || (info.lastApplied ? "Nothing to add" : "Starts empty"),
      where: finish === "here" ? "This copy" : target ?? "",
      guide: "Secrets and steps",
    };
  }, [file, finish, info]);
}
