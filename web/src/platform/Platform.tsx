import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Drawer, Empty, Field, Modal, SaveBar, Segmented, SettingRow, SettingsSection, Status, Switch, SwitchField, UnitInput } from "../ui/kit";
import { appAddress, call, LIMIT_WORDS, may, PURPOSE, ROLE_WORDS, session, setSession, STANDING, when, whenExpired, type AttentionKey, type Banner, type Company, type CopyStep, type Developer, type DeveloperRole, type LimitKey, type LogEntry, type Purpose, type Session, type SharedKey, type Standing } from "./api";
import { Bulk } from "./Bulk";
import { YourAccount } from "./Account";
import { CompanyPage } from "./CompanyPage";
import { CopyChoice, CopyResult } from "./Models";
import { UnsavedGuard, useLeave, useUnsaved } from "./unsaved";
import { PlatformTable, useTabInView } from "./Table";

/**
 * The platform dashboard (multi-tenant), at /platform: for the developers who run this server, not for any
 * company. It lists every company with its people, trucks, drivers and trips, makes new ones with their Owner,
 * changes their kind (demonstration, trial, live) and simulator, suspends and resumes them, resets a
 * demonstration, opens a company as its Owner for support, deletes one, runs the upgrades on all of them, and
 * keeps the developers and a log of what was done. It signs in with a developer account, separate from every
 * company's accounts.
 */

const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

export default function Platform() {
  return (
    <QueryClientProvider client={client}>
      <PlatformApp />
    </QueryClientProvider>
  );
}

function PlatformApp() {
  const [signedIn, setSignedIn] = useState(Boolean(session));
  whenExpired(() => setSignedIn(false));
  const me = useQuery({ queryKey: ["platform-me"], queryFn: () => call<Developer>("/me"), enabled: signedIn });
  if (!signedIn) return <SignIn onDone={() => { client.clear(); setSignedIn(true); }} />;
  if (me.isLoading) return <Shell><p className="muted">Loading…</p></Shell>;
  if (!me.data) return <Shell><p className="muted">{(me.error as Error)?.message ?? "Could not reach the server."}</p></Shell>;
  if (me.data.mustChangePassword) return <ChoosePassword developer={me.data} onDone={() => client.invalidateQueries()} />;
  return <UnsavedGuard><Dashboard developer={me.data} onSignOut={() => { setSession(null); client.clear(); setSignedIn(false); }} /></UnsavedGuard>;
}

function Shell({ children, developer, onSignOut }: { children: ReactNode; developer?: Developer; onSignOut?: () => void }) {
  return (
    <div className="platform">
      <header className="platform-bar">
        <strong>Platform</strong>
        {developer && (
          <span className="platform-who">
            {developer.email}
            <Button size="sm" tone="quiet" onClick={onSignOut}>Sign out</Button>
          </span>
        )}
      </header>
      <main className="platform-main">{children}</main>
    </div>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [askCode, setAskCode] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await call<(Session & { developer: Developer }) | { secondFactor: true }>("/auth/login", { method: "POST", body: { email: email.trim(), password, ...(askCode ? { code } : {}) } });
      if ("secondFactor" in res) {
        setAskCode(true);
        return;
      }
      setSession({ token: res.token, expiresAt: res.expiresAt });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <h1>Developer sign-in</h1>
      <p className="muted platform-lead">For the people who run this server. Companies sign in on the app's own page, with their company code.</p>
      <form className="signin" onSubmit={submit}>
        {!askCode ? (
          <>
            <Field label="E-mail"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required /></Field>
            <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></Field>
          </>
        ) : (
          <Field label="Code from your authenticator app" hint="Six digits. Lost your phone? Type one of your recovery codes instead.">
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" inputMode="text" spellCheck={false} required autoFocus />
          </Field>
        )}
        {error && <p className="signin-error" role="alert">{error}</p>}
        <div className="signin-actions">
          {askCode && <Button type="button" tone="quiet" onClick={() => { setAskCode(false); setCode(""); setError(""); }}>Back</Button>}
          <Button tone="primary" type="submit" busy={busy}>{askCode ? "Check the code" : "Sign in"}</Button>
        </div>
      </form>
    </Shell>
  );
}

function ChoosePassword({ developer, onDone }: { developer: Developer; onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await call<Session>("/me/password", { method: "POST", body: { current, password: next } });
      setSession({ token: res.token, expiresAt: res.expiresAt });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell developer={developer}>
      <h1>Choose your password</h1>
      <p className="muted platform-lead">The password you were given was known to someone else. Choose your own before anything opens.</p>
      <form className="signin" onSubmit={submit}>
        <Field label="Current password"><input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required /></Field>
        <Field label="New password" hint="At least 12 characters, with a letter and a digit."><input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required minLength={12} /></Field>
        {error && <p className="signin-error" role="alert">{error}</p>}
        <div className="signin-actions"><Button tone="primary" type="submit" busy={busy}>Save password</Button></div>
      </form>
    </Shell>
  );
}

type Section = "companies" | "settings" | "developers" | "log" | "system";

function Dashboard({ developer, onSignOut }: { developer: Developer; onSignOut: () => void }) {
  const [tab, setTab] = useState<Section>("companies");
  const [company, setCompany] = useState<string | null>(null);
  const tabs = useTabInView(tab);
  const leave = useLeave();
  return (
    <Shell developer={developer} onSignOut={() => leave(onSignOut)}>
      <nav ref={tabs} className="platform-tabs platform-top" aria-label="Platform sections">
        {(["companies", "settings", "developers", "log", "system"] as const).map((t) => (
          <button key={t} type="button" className={tab === t ? "is-on" : ""} aria-current={tab === t ? "page" : undefined} onClick={() => leave(() => { setTab(t); setCompany(null); })}>
            {{ companies: "Companies", settings: "Platform settings", developers: "Developers", log: "Log", system: "Server" }[t]}
          </button>
        ))}
      </nav>
      {tab === "companies" && (company ? <CompanyPage id={company} developer={developer} onBack={() => setCompany(null)} /> : <Companies developer={developer} onOpen={setCompany} />)}
      {tab === "settings" && <PlatformSettings developer={developer} />}
      {tab === "developers" && <Developers me={developer} />}
      {tab === "log" && <Log />}
      {tab === "system" && <System />}
    </Shell>
  );
}

type Sort = "attention" | "name" | "activity" | "created" | "trial" | "trips";
const ATTENTION_WORDS: Record<AttentionKey, string> = {
  "trial-ending": "Trial ending", "trial-ended": "Trial ended", "did-not-start": "Did not start", "nobody-signed-in": "Nobody signed in",
  "no-trips": "No trips yet", quiet: "Gone quiet", "over-limit": "Over a limit", "failed-messages": "Failed messages",
};
const time = (iso: string | null) => (iso ? Date.parse(iso) : 0);

/** The list's search, filters and sort, kept in the address so a reload or a shared link keeps them. */
function useListState() {
  const read = () => new URLSearchParams(location.search);
  const [state, setState] = useState(() => {
    const q = read();
    return { q: q.get("q") ?? "", standing: q.get("standing") ?? "", kind: q.get("kind") ?? "", plan: q.get("plan") ?? "", attention: q.get("attention") ?? "", sort: (q.get("sort") ?? "attention") as Sort };
  });
  useEffect(() => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(state)) if (v && !(k === "sort" && v === "attention")) q.set(k, v);
    const next = `${location.pathname}${q.toString() ? `?${q}` : ""}`;
    if (next !== `${location.pathname}${location.search}`) history.replaceState(null, "", next);
  }, [state]);
  return [state, (change: Partial<typeof state>) => setState((s) => ({ ...s, ...change }))] as const;
}

function Companies({ developer, onOpen }: { developer: Developer; onOpen: (id: string) => void }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [changing, setChanging] = useState(false);
  const [upgrade, setUpgrade] = useState<{ slug: string; ok: boolean; error?: string }[] | null>(null);
  const runUpgrade = useMutation({ mutationFn: () => call<{ slug: string; ok: boolean; error?: string }[]>("/upgrade", { method: "POST", body: {} }), onSuccess: (r) => { setUpgrade(r); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); } });
  const [f, setF] = useListState();
  const companies = list.data ?? [];
  const plans = [...new Set(companies.map((c) => c.plan).filter((p): p is string => Boolean(p)))].sort();
  const needing = companies.filter((c) => c.attention.length);
  const words = f.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = companies
    .filter((c) => words.every((w) => [c.name, c.slug, c.companyName ?? "", c.plan ?? "", c.contact?.name ?? "", c.contact?.email ?? ""].join(" ").toLowerCase().includes(w)))
    .filter((c) => !f.standing || c.status === f.standing)
    .filter((c) => !f.kind || (f.kind === "model" ? Boolean(c.model) : c.settings.copyPurpose === f.kind))
    .filter((c) => !f.plan || (f.plan === "none" ? !c.plan : c.plan === f.plan))
    .filter((c) => !f.attention || (f.attention === "any" ? c.attention.length > 0 : c.attention.some((a) => a.key === f.attention)))
    .sort((a, b) => {
      switch (f.sort) {
        case "name": return a.name.localeCompare(b.name);
        case "activity": return time(b.lastActivityAt) - time(a.lastActivityAt);
        case "created": return time(b.createdAt) - time(a.createdAt);
        case "trips": return b.counts.tripsThisMonth - a.counts.tripsThisMonth || b.counts.trips - a.counts.trips;
        case "trial": return (a.settings.trialEnds ?? "9999") .localeCompare(b.settings.trialEnds ?? "9999");
        default: return b.attention.length - a.attention.length || a.name.localeCompare(b.name);
      }
    });
  const totals = companies.reduce((t, c) => ({ users: t.users + c.counts.users, trucks: t.trucks + c.counts.trucks, trips: t.trips + c.counts.tripsOpen, month: t.month + c.counts.tripsThisMonth }), { users: 0, trucks: 0, trips: 0, month: 0 });
  const filtered = Boolean(f.q || f.standing || f.kind || f.plan || f.attention);
  const admin = may(developer, "admin");
  const pickedHere = picked.filter((id) => companies.some((c) => c.id === id));
  const allShownPicked = shown.length > 0 && shown.every((c) => pickedHere.includes(c.id));
  const pick = (id: string, on: boolean) => setPicked((p) => (on ? [...new Set([...p, id])] : p.filter((x) => x !== id)));
  return (
    <>
      <h1>Companies on this server</h1>
      {may(developer, "admin") && (
        <div className="platform-actions">
          <Button tone="primary" onClick={() => setAdding(true)}>New company</Button>
          <Button busy={runUpgrade.isPending} onClick={() => runUpgrade.mutate()}>Run the upgrades on every company</Button>
        </div>
      )}
      {runUpgrade.error && <p className="signin-error" role="alert">{(runUpgrade.error as Error).message}</p>}
      {upgrade && (
        <p className="platform-note" role="status">
          Upgrades ran on {upgrade.length} {upgrade.length === 1 ? "company" : "companies"}.{" "}
          {upgrade.filter((r) => !r.ok).length ? `Failed: ${upgrade.filter((r) => !r.ok).map((r) => `${r.slug} (${r.error})`).join("; ")}.` : "All went through."}
        </p>
      )}
      {list.error && <p className="signin-error" role="alert">{(list.error as Error).message}</p>}
      <dl className="platform-figures">
        <div><dt>Companies</dt><dd>{companies.length}</dd></div>
        <div><dt>Need attention</dt><dd>{needing.length ? <button type="button" className="platform-link" onClick={() => setF({ attention: "any", sort: "attention" })}>{needing.length}</button> : 0}</dd></div>
        <div><dt>Active people</dt><dd>{totals.users}</dd></div>
        <div><dt>Trucks</dt><dd>{totals.trucks}</dd></div>
        <div><dt>Trips this month</dt><dd>{totals.month}</dd></div>
        <div><dt>Trips under way</dt><dd>{totals.trips}</dd></div>
      </dl>
      <div className="platform-filters" role="search">
        <input className="input platform-search" type="search" aria-label="Search companies" placeholder="Search name, code, plan or contact" value={f.q} onChange={(e) => setF({ q: e.target.value })} />
        <select className="input" aria-label="Standing" value={f.standing} onChange={(e) => setF({ standing: e.target.value })}>
          <option value="">Any standing</option>
          {(Object.keys(STANDING) as Standing[]).map((k) => <option key={k} value={k}>{STANDING[k]}</option>)}
        </select>
        <select className="input" aria-label="Kind" value={f.kind} onChange={(e) => setF({ kind: e.target.value })}>
          <option value="">Any kind</option>
          {(Object.keys(PURPOSE) as Purpose[]).map((k) => <option key={k} value={k}>{PURPOSE[k]}</option>)}
          <option value="model">Model companies</option>
        </select>
        <select className="input" aria-label="Plan" value={f.plan} onChange={(e) => setF({ plan: e.target.value })}>
          <option value="">Any plan</option>
          <option value="none">No plan</option>
          {plans.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <select className="input" aria-label="Needs attention" value={f.attention} onChange={(e) => setF({ attention: e.target.value })}>
          <option value="">With or without problems</option>
          <option value="any">Needs attention</option>
          {(Object.keys(ATTENTION_WORDS) as AttentionKey[]).map((k) => <option key={k} value={k}>{ATTENTION_WORDS[k]}</option>)}
        </select>
        <select className="input" aria-label="Sort by" value={f.sort} onChange={(e) => setF({ sort: e.target.value as Sort })}>
          <option value="attention">Needing attention first</option>
          <option value="name">Name</option>
          <option value="activity">Last activity</option>
          <option value="created">Newest first</option>
          <option value="trial">Trial ending first</option>
          <option value="trips">Most trips this month</option>
        </select>
        {filtered && <Button size="sm" tone="quiet" onClick={() => setF({ q: "", standing: "", kind: "", plan: "", attention: "" })}>Clear</Button>}
      </div>
      {filtered && !list.isLoading && <p className="muted">{shown.length} of {companies.length} companies.</p>}
      {admin && pickedHere.length > 0 && (
        <div className="platform-picked" role="status">
          <span>{pickedHere.length} {pickedHere.length === 1 ? "company" : "companies"} picked</span>
          <Button size="sm" tone="primary" onClick={() => setChanging(true)}>Change them</Button>
          <Button size="sm" tone="quiet" onClick={() => setPicked([])}>Clear</Button>
        </div>
      )}
      {list.isLoading ? <p className="muted">Loading…</p> : !companies.length ? <Empty title="No companies yet" /> : !shown.length ? <Empty title="No company matches">Change the search or the filters.</Empty> : (
        <PlatformTable>
            <thead>
              <tr>
                {admin && <th className="platform-pick"><input type="checkbox" aria-label="Pick every company shown" checked={allShownPicked} onChange={(e) => setPicked(e.target.checked ? [...new Set([...pickedHere, ...shown.map((c) => c.id)])] : pickedHere.filter((id) => !shown.some((c) => c.id === id)))} /></th>}
                <th>Company</th><th>Code</th><th>Kind</th><th>Plan</th><th>Standing</th><th>Shared</th><th>Needs attention</th>
                <th className="right">People</th><th className="right">Trucks</th><th className="right">Trips (month)</th>
                <th>Last activity</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id} className={`clickable${pickedHere.includes(c.id) ? " is-picked" : ""}`} onClick={() => onOpen(c.id)}>
                  {admin && <td className="platform-pick" onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Pick ${c.name}`} checked={pickedHere.includes(c.id)} onChange={(e) => pick(c.id, e.target.checked)} /></td>}
                  <td><button type="button" className="platform-link" onClick={(e) => { e.stopPropagation(); onOpen(c.id); }}>{c.name}</button>{c.isDefault && <span className="muted"> · first company</span>}{c.model && <span className="muted" title={c.model.description}> · model</span>}</td>
                  <td className="mono">{c.slug}</td>
                  <td>{PURPOSE[c.settings.copyPurpose]}{c.settings.copyPurpose === "trial" && c.settings.trialEnds ? ` to ${c.settings.trialEnds}` : ""}</td>
                  <td>{c.plan ?? "—"}</td>
                  <td><Status tone={c.status === "active" ? "ok" : c.status === "read-only" ? "wait" : "mute"}>{STANDING[c.status]}</Status>{c.database ? <span className="muted"> · own database</span> : null}</td>
                  <td className="platform-cut" title={sharedTitle(c)}>{sharedLine(c)}</td>
                  <td className="platform-cut" title={c.attention.map((a) => a.text).join("; ")}>{c.attention.length ? c.attention.map((a) => a.text).join("; ") : <span className="muted">—</span>}</td>
                  <td className="right">{c.counts.users}</td>
                  <td className="right">{c.counts.trucks}</td>
                  <td className="right">{c.counts.trips} ({c.counts.tripsThisMonth})</td>
                  <td>{when(c.lastActivityAt)}</td>
                </tr>
              ))}
            </tbody>
        </PlatformTable>
      )}
      {adding && <NewCompany onClose={() => setAdding(false)} />}
      {changing && <Bulk companies={companies.filter((c) => pickedHere.includes(c.id))} onClose={() => setChanging(false)} />}
    </>
  );
}

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);

function NewCompany({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [purpose, setPurpose] = useState<Purpose>("trial");
  const [simulator, setSimulator] = useState(false);
  const [trialEnds, setTrialEnds] = useState("");
  const [plan, setPlan] = useState("");
  const [templateFrom, setTemplateFrom] = useState("");
  const [templateParts, setTemplateParts] = useState<string[] | null>(null);
  const others = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const models = (others.data ?? []).filter((o) => o.model);
  const rest = (others.data ?? []).filter((o) => !o.model);
  const [done, setDone] = useState<{ slug: string; email: string; password?: string; copied?: CopyStep[]; from?: string } | null>(null);
  const create = useMutation({
    mutationFn: () => call<{ tenant: Company; owner: { email: string; password?: string }; copied?: CopyStep[]; from?: string }>("/tenants", {
      method: "POST",
      body: {
        name: name.trim(), slug: slug.trim(), ownerEmail: ownerEmail.trim(), ...(ownerName.trim() ? { ownerName: ownerName.trim() } : {}),
        settings: { copyPurpose: purpose, driverPhoneSimulator: purpose !== "production" && simulator, ...(purpose === "trial" && trialEnds ? { trialEnds } : {}) },
        ...(plan.trim() ? { plan: plan.trim() } : {}), ...(templateFrom ? { templateFrom, ...(templateParts ? { templateParts } : {}) } : {}),
      },
    }),
    onSuccess: (r) => { setDone({ slug: r.tenant.slug, email: r.owner.email, password: r.owner.password, copied: r.copied, from: r.from }); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); },
  });
  if (done) {
    return (
      <Modal open title="Company made" onClose={onClose} footer={<Button tone="primary" onClick={onClose}>Done</Button>}>
        <p>Give the Owner these. The password is shown only now; they choose their own at their first sign-in.</p>
        <dl className="platform-handover">
          <dt>Address</dt><dd className="mono">{appAddress(done.slug)}</dd>
          <dt>Company code</dt><dd className="mono">{done.slug}</dd>
          <dt>E-mail</dt><dd className="mono">{done.email}</dd>
          {done.password && <><dt>First password</dt><dd className="mono">{done.password}</dd></>}
        </dl>
        {done.copied && <><h3>Set up like {done.from}</h3><CopyResult steps={done.copied} /></>}
      </Modal>
    );
  }
  return (
    <Drawer open title="New company" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button tone="primary" busy={create.isPending} disabled={!name.trim() || !slug.trim() || !ownerEmail.trim() || (Boolean(templateFrom) && templateParts === null)} onClick={() => create.mutate()}>Make the company</Button></>}>
      <div className="platform-form">
        <Field label="Company name"><input value={name} onChange={(e) => { setName(e.target.value); if (!slugTouched) setSlug(slugOf(e.target.value)); }} required /></Field>
        <Field label="Company code" hint="What its people type at sign-in, and what its links carry. Lowercase letters, digits and dashes; it can't change later.">
          <input value={slug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value.toLowerCase()); }} className="mono" required />
        </Field>
        <Field label="Owner's e-mail"><input type="email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} required /></Field>
        <Field label="Owner's name"><input value={ownerName} onChange={(e) => setOwnerName(e.target.value)} /></Field>
        <PurposeFields purpose={purpose} setPurpose={setPurpose} simulator={simulator} setSimulator={setSimulator} trialEnds={trialEnds} setTrialEnds={setTrialEnds} />
        <Field label="Plan" hint="Your own label: Trial, Basic, Pro…"><input value={plan} onChange={(e) => setPlan(e.target.value)} /></Field>
        <Field label="Start from" hint={models.length ? "A model company's set-up: its areas, stages, words, roles, approval policies, own fields and masters, document types and message templates. Never its people or records." : "No company is marked as a model yet: mark one on its Overview. Any company's set-up can still be copied."}>
          <select value={templateFrom} onChange={(e) => { setTemplateFrom(e.target.value); setTemplateParts(null); }}>
            <option value="">Nothing: start empty</option>
            {models.length > 0 && <optgroup label="Model companies">{models.map((o) => <option key={o.id} value={o.id}>{o.name}: {o.model!.description}</option>)}</optgroup>}
            {rest.length > 0 && <optgroup label="Other companies">{rest.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.slug})</option>)}</optgroup>}
          </select>
        </Field>
        {templateFrom && <CopyChoice from={templateFrom} parts={templateParts} onParts={setTemplateParts} />}
        <p className="muted">Its Owner signs in with a first password shown once, then sets up the company from inside. Limits, allowed areas and the trial length come from the platform's settings; change them on the company afterwards.</p>
        {create.error && <p className="signin-error" role="alert">{(create.error as Error).message}</p>}
      </div>
    </Drawer>
  );
}

function PurposeFields({ purpose, setPurpose, simulator, setSimulator, trialEnds, setTrialEnds }: {
  purpose: Purpose; setPurpose: (p: Purpose) => void; simulator: boolean; setSimulator: (on: boolean) => void; trialEnds: string; setTrialEnds: (v: string) => void;
}) {
  return (
    <>
      <div className="field">
        <span className="field-label">Kind</span>
        <Segmented<Purpose> label="Kind" choice value={purpose} onChange={(p) => { setPurpose(p); if (p === "production") setSimulator(false); }} options={[{ value: "trial", label: "Trial" }, { value: "demo", label: "Demonstration" }, { value: "production", label: "Live" }]} />
        <span className="field-hint">{{ trial: "A company trying the app with its own data.", demo: "Made-up data, for showing the app. It can be reset, which removes every record.", production: "A company running on the app. Nothing can be reset or simulated." }[purpose]}</span>
      </div>
      <SwitchField label="Simulated driver phone" hint={purpose === "production" ? "Never on a live company." : "Staff can act as a driver's WhatsApp and drive a trip, labelled \"simulated\"."} checked={simulator} onChange={setSimulator} disabled={purpose === "production"} />
      {purpose === "trial" && <Field label="Trial ends" hint="Empty: the platform's trial length from today. Afterwards the company turns read-only, or what the platform's settings say."><input type="date" value={trialEnds} onChange={(e) => setTrialEnds(e.target.value)} /></Field>}
    </>
  );
}

const ROLE_HELP: Record<DeveloperRole, string> = {
  owner: "Everything, including developers and the platform's settings.",
  admin: "Everything about companies: making, changing several at once, suspending, deleting, opening one with changes allowed.",
  support: "Sees everything; opens a company as a person to look (read-only), helps people sign in, runs jobs.",
  viewer: "Sees everything, changes nothing.",
};

function Developers({ me }: { me: Developer }) {
  const queryClient = useQueryClient();
  const reload = () => queryClient.invalidateQueries({ queryKey: ["developers"] });
  const list = useQuery({ queryKey: ["developers"], queryFn: () => call<Developer[]>("/developers") });
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<DeveloperRole>("viewer");
  const [made, setMade] = useState<{ email: string; password?: string } | null>(null);
  const owner = may(me, "owner");
  const add = useMutation({
    mutationFn: () => call<{ developer: Developer; password?: string }>("/developers", { method: "POST", body: { email: email.trim(), name: name.trim(), role } }),
    onSuccess: (r) => { setMade({ email: r.developer.email, password: r.password }); setEmail(""); setName(""); void reload(); },
  });
  const status = useMutation({ mutationFn: (d: Developer) => call(`/developers/${d.id}/status`, { method: "POST", body: { status: d.status === "active" ? "disabled" : "active" } }), onSuccess: reload });
  const changeRole = useMutation({ mutationFn: ({ d, role }: { d: Developer; role: DeveloperRole }) => call(`/developers/${d.id}`, { method: "PATCH", body: { role } }), onSuccess: reload });
  const reset = useMutation({ mutationFn: (d: Developer) => call<{ developer: Developer; password: string }>(`/developers/${d.id}/password`, { method: "POST" }), onSuccess: (r) => setMade({ email: r.developer.email, password: r.password }) });
  const [resetting, setResetting] = useState<Developer | null>(null);
  const resetFactor = useMutation({ mutationFn: (d: Developer) => call<Developer>(`/developers/${d.id}/second-factor/reset`, { method: "POST" }), onSuccess: () => { setResetting(null); void reload(); } });
  return (
    <>
      <h1>Developers</h1>
      <p className="muted platform-lead">The people who run this server. {Object.entries(ROLE_HELP).map(([r, t]) => `${ROLE_WORDS[r as DeveloperRole]}: ${t}`).join(" ")}</p>
      <PlatformTable>
          <thead><tr><th>Name</th><th>E-mail</th><th>Role</th><th>Standing</th><th>Second step</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>
            {(list.data ?? []).map((d) => (
              <tr key={d.id}>
                <td>{d.name}{d.id === me.id ? <span className="muted"> · you</span> : null}</td>
                <td className="mono">{d.email}</td>
                <td>
                  {owner && d.id !== me.id ? (
                    <select aria-label={`Role of ${d.email}`} value={d.role} onChange={(e) => changeRole.mutate({ d, role: e.target.value as DeveloperRole })}>
                      {(Object.keys(ROLE_WORDS) as DeveloperRole[]).map((r) => <option key={r} value={r}>{ROLE_WORDS[r]}</option>)}
                    </select>
                  ) : ROLE_WORDS[d.role]}
                </td>
                <td>{d.status === "active" ? <Status tone="ok">Active</Status> : <Status tone="mute">Switched off</Status>}{d.mustChangePassword ? <span className="muted"> · new password due</span> : null}</td>
                <td>{d.secondFactor ? "On" : <span className="muted">Off</span>}</td>
                <td>{when(d.lastLoginAt)}</td>
                <td className="right platform-row-actions">
                  {owner && d.id !== me.id && d.secondFactor && <Button size="sm" onClick={() => setResetting(d)}>Reset second step</Button>}
                  {owner && d.id !== me.id && <Button size="sm" onClick={() => reset.mutate(d)}>New password</Button>}
                  {owner && d.id !== me.id && <Button size="sm" tone={d.status === "active" ? "danger" : "secondary"} onClick={() => status.mutate(d)}>{d.status === "active" ? "Switch off" : "Switch on"}</Button>}
                </td>
              </tr>
            ))}
          </tbody>
      </PlatformTable>
      <Modal open={Boolean(resetting)} title={`Reset the second step of ${resetting?.email ?? ""}?`} onClose={() => setResetting(null)}
        footer={<><Button onClick={() => setResetting(null)}>Cancel</Button><Button tone="danger" busy={resetFactor.isPending} onClick={() => resetting && resetFactor.mutate(resetting)}>Reset it</Button></>}>
        <p>For a lost phone with no recovery codes left. They are signed out everywhere and sign in with their password alone until they turn the second step on again. Check it is really them asking first.</p>
        {resetFactor.error && <p className="signin-error" role="alert">{(resetFactor.error as Error).message}</p>}
      </Modal>
      {[status.error, changeRole.error, reset.error].filter(Boolean).map((e, i) => <p key={i} className="signin-error" role="alert">{(e as Error).message}</p>)}
      {made && <p className="platform-note" role="status">{made.email} can sign in{made.password ? <> with <span className="mono">{made.password}</span> (shown only now)</> : ""}, and chooses their own password first.</p>}
      {owner && (
        <>
          <h3>Add a developer</h3>
          <form className="platform-inline" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
            <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required /></Field>
            <Field label="E-mail"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
            <Field label="Role">
              <select value={role} onChange={(e) => setRole(e.target.value as DeveloperRole)}>{(Object.keys(ROLE_WORDS) as DeveloperRole[]).map((r) => <option key={r} value={r}>{ROLE_WORDS[r]}</option>)}</select>
            </Field>
            <Button tone="primary" type="submit" busy={add.isPending}>Add</Button>
          </form>
          {add.error && <p className="signin-error" role="alert">{(add.error as Error).message}</p>}
        </>
      )}
      <div className="platform-secrets"><YourAccount me={me} /></div>
    </>
  );
}

interface PlatformSettingsValue {
  maintenance: { on: boolean; message?: string };
  banner: Banner | null;
  newCompany: { trialDays: number; copyPurpose: Purpose; plan?: string; limits?: Partial<Record<LimitKey, number>>; allowedAreas?: string[] | null };
  trialEndAction: "read-only" | "suspend" | "nothing";
  attention: { trialEndingDays: number; signInWithinDays: number; firstTripWithinDays: number; quietDays: number };
}

function PlatformSettings({ developer }: { developer: Developer }) {
  const queryClient = useQueryClient();
  const data = useQuery({ queryKey: ["platform-settings"], queryFn: () => call<PlatformSettingsValue>("/settings") });
  const initial = JSON.stringify(data.data ?? null);
  const [f, setF] = useState<PlatformSettingsValue | null>(null);
  useEffect(() => setF(data.data ? JSON.parse(initial) : null), [initial]);
  const save = useMutation({
    mutationFn: () => call("/settings", { method: "PUT", body: {
      maintenance: { on: f!.maintenance.on, ...(f!.maintenance.message ? { message: f!.maintenance.message } : {}) },
      banner: f!.banner?.text?.trim() ? f!.banner : null,
      newCompany: { trialDays: f!.newCompany.trialDays, copyPurpose: f!.newCompany.copyPurpose, ...(f!.newCompany.plan ? { plan: f!.newCompany.plan } : {}), limits: Object.fromEntries(Object.entries(f!.newCompany.limits ?? {}).filter(([, v]) => typeof v === "number" && !Number.isNaN(v))) },
      trialEndAction: f!.trialEndAction,
      attention: f!.attention,
    } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["platform-settings"] }); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); },
  });
  const readOnly = !may(developer, "owner");
  useUnsaved(Boolean(f) && !readOnly && JSON.stringify(f) !== initial, "Your changes to the platform's settings aren't saved.");
  if (!f) return <p className="muted">Loading…</p>;
  const set = (next: Partial<PlatformSettingsValue>) => setF({ ...f, ...next });
  return (
    <div className="platform-page">
      <h1>Platform settings</h1>
      {readOnly && <p className="muted">Only a platform owner can change these.</p>}
      <SettingsSection title="Maintenance" description="Every company turns read-only with your message: people sign in and look, nothing changes. For upgrades and moves.">
        <SettingRow title="Maintenance"><Switch label="Maintenance" checked={f.maintenance.on} disabled={readOnly} onChange={(on) => set({ maintenance: { ...f.maintenance, on } })} /></SettingRow>
        <SettingRow title="Message" htmlFor="m-msg"><input id="m-msg" value={f.maintenance.message ?? ""} disabled={readOnly} onChange={(e) => set({ maintenance: { ...f.maintenance, message: e.target.value } })} placeholder="The server is under maintenance" /></SettingRow>
      </SettingsSection>
      <SettingsSection title="Notice to every company" description="Shown at the top of every screen of every company, under each company's own notice.">
        <SettingRow title="Text" htmlFor="p-banner"><input id="p-banner" value={f.banner?.text ?? ""} maxLength={300} disabled={readOnly} onChange={(e) => set({ banner: { text: e.target.value, tone: f.banner?.tone ?? "info" } })} placeholder="No notice" /></SettingRow>
        <SettingRow title="Kind"><Segmented<Banner["tone"]> label="Kind of notice" choice value={f.banner?.tone ?? "info"} disabled={readOnly} onChange={(tone) => set({ banner: { text: f.banner?.text ?? "", tone } })} options={[{ value: "info", label: "Information" }, { value: "warning", label: "Warning" }]} /></SettingRow>
      </SettingsSection>
      <SettingsSection title="Trials" description="What happens the day after a trial's last day. Extending the trial on the company opens it again.">
        <SettingRow title="When a trial ends">
          <Segmented<PlatformSettingsValue["trialEndAction"]> label="When a trial ends" choice value={f.trialEndAction} disabled={readOnly} onChange={(v) => set({ trialEndAction: v })} options={[{ value: "read-only", label: "Read-only" }, { value: "suspend", label: "Suspended" }, { value: "nothing", label: "Carries on" }]} />
        </SettingRow>
      </SettingsSection>
      <SettingsSection title="Needs attention" description="When the companies list says a company needs someone to look at it.">
        {([
          ["trialEndingDays", "Trial ending", "A trial this many days or fewer from its last day."],
          ["signInWithinDays", "Nobody signed in", "A company this many days old where nobody has signed in yet."],
          ["firstTripWithinDays", "No trips yet", "A trial or live company this many days old with no trip yet."],
          ["quietDays", "Gone quiet", "A company where nothing was done for this many days."],
        ] as const).map(([k, title, text]) => (
          <SettingRow key={k} title={title} description={text}>
            <span className="unit-wide"><UnitInput label={title} unit="days" step={1} disabled={readOnly} value={String(f.attention?.[k] ?? "")} onChange={(v) => set({ attention: { ...f.attention, [k]: Math.max(0, Math.round(Number(v) || 0)) } })} /></span>
          </SettingRow>
        ))}
      </SettingsSection>
      <SettingsSection title="A new company starts with" description="Change any of it on the company afterwards.">
        <SettingRow title="Kind"><Segmented<Purpose> label="Kind" choice value={f.newCompany.copyPurpose} disabled={readOnly} onChange={(v) => set({ newCompany: { ...f.newCompany, copyPurpose: v } })} options={[{ value: "trial", label: "Trial" }, { value: "demo", label: "Demonstration" }, { value: "production", label: "Live" }]} /></SettingRow>
        <SettingRow title="Trial length in days" htmlFor="n-days"><input id="n-days" type="number" min={1} max={365} className="platform-number" value={f.newCompany.trialDays} disabled={readOnly} onChange={(e) => set({ newCompany: { ...f.newCompany, trialDays: Number(e.target.value) } })} /></SettingRow>
        <SettingRow title="Plan" htmlFor="n-plan"><input id="n-plan" value={f.newCompany.plan ?? ""} disabled={readOnly} onChange={(e) => set({ newCompany: { ...f.newCompany, plan: e.target.value } })} placeholder="No plan label" /></SettingRow>
        {(Object.keys(LIMIT_WORDS) as LimitKey[]).map((k) => (
          <SettingRow key={k} title={LIMIT_WORDS[k]} htmlFor={`n-${k}`}>
            <input id={`n-${k}`} type="number" min={0} className="platform-number" placeholder="No limit" disabled={readOnly} value={f.newCompany.limits?.[k] ?? ""}
              onChange={(e) => set({ newCompany: { ...f.newCompany, limits: { ...(f.newCompany.limits ?? {}), [k]: e.target.value === "" ? undefined : Number(e.target.value) } } })} />
          </SettingRow>
        ))}
      </SettingsSection>
      {save.error && <p className="signin-error" role="alert">{(save.error as Error).message}</p>}
      <SaveBar dirty={!readOnly && JSON.stringify(f) !== initial} busy={save.isPending} onSave={() => save.mutate()} onDiscard={() => setF(JSON.parse(initial))} />
    </div>
  );
}

interface SystemValue { version: string | null; node: string; uptimeSeconds: number; memoryMb: number; database: { name: string; dataMb: number | null; storageMb: number | null; collections: number | null; indexes: number | null } }

function System() {
  const data = useQuery({ queryKey: ["platform-system"], queryFn: () => call<SystemValue>("/system") });
  const companies = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  if (!data.data) return <p className="muted">{data.error ? (data.error as Error).message : "Loading…"}</p>;
  const s = data.data;
  const own = (companies.data ?? []).filter((c) => c.database);
  return (
    <div className="platform-page">
      <h1>Server</h1>
      <SettingsSection title="This server">
        <SettingRow title="Version">{s.version ? <span className="mono">{s.version}</span> : "Not known"}</SettingRow>
        <SettingRow title="Running for">{Math.floor(s.uptimeSeconds / 3600)} h {Math.floor((s.uptimeSeconds % 3600) / 60)} min</SettingRow>
        <SettingRow title="Memory in use">{s.memoryMb} MB</SettingRow>
        <SettingRow title="Node">{s.node}</SettingRow>
      </SettingsSection>
      <SettingsSection title="Shared database" description="Every company without a database of its own. A free cluster holds 512 MB in all.">
        <SettingRow title="Name"><span className="mono">{s.database.name}</span></SettingRow>
        <SettingRow title="Data">{s.database.dataMb ?? "—"} MB</SettingRow>
        <SettingRow title="On disk">{s.database.storageMb ?? "—"} MB</SettingRow>
        <SettingRow title="Collections and indexes">{s.database.collections ?? "—"} collections, {s.database.indexes ?? "—"} indexes</SettingRow>
        <SettingRow title="Companies with their own database">{own.length ? own.map((c) => `${c.name} (${c.database})`).join(", ") : "None"}</SettingRow>
      </SettingsSection>
    </div>
  );
}

function Log() {
  const [company, setCompany] = useState("");
  const companies = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const list = useQuery({ queryKey: ["platform-log", company], queryFn: () => call<LogEntry[]>(`/log?limit=500${company ? `&tenant=${company}` : ""}`) });
  return (
    <>
      <h1>Log</h1>
      <p className="muted platform-lead">Everything done on the platform: sign-ins, companies made and changed, support sessions, moves.</p>
      <Field label="Company">
        <select value={company} onChange={(e) => setCompany(e.target.value)}>
          <option value="">Every company</option>
          {(companies.data ?? []).map((c) => <option key={c.id} value={c.slug}>{c.name}</option>)}
        </select>
      </Field>
      {list.isLoading ? <p className="muted">Loading…</p> : !list.data?.length ? <Empty title="Nothing done yet" /> : <LogTable entries={list.data} />}
    </>
  );
}

function LogTable({ entries }: { entries: LogEntry[] }) {
  return (
    <PlatformTable>
        <thead><tr><th>When</th><th>Who</th><th>Company</th><th>What</th></tr></thead>
        <tbody>
          {entries.map((l) => (
            <tr key={l._id}><td>{when(l.at)}</td><td className="mono">{l.developerEmail ?? "the server"}</td><td className="mono">{l.tenantSlug ?? "—"}</td><td className="platform-cut" title={l.reason ? `${l.summary}. Reason: ${l.reason}` : l.summary}>{l.summary}{l.reason ? `. Reason: ${l.reason}` : ""}</td></tr>
          ))}
        </tbody>
    </PlatformTable>
  );
}

/** What the platform shares with a company (#396), in one short line for the list: on ones, then the ones switched off. */
const SHARED_SHORT: Record<SharedKey, string> = { maps: "Map", routing: "Routes", email: "E-mail" };
function sharedLine(c: Company) {
  const keys = Object.keys(SHARED_SHORT) as SharedKey[];
  const on = keys.filter((k) => c.shared?.[k]?.on !== false && c.shared?.[k]?.platformHasIt !== false).map((k) => SHARED_SHORT[k]);
  const off = keys.filter((k) => c.shared?.[k]?.on === false).map((k) => SHARED_SHORT[k]);
  return <>{on.length ? on.join(", ") : <span className="muted">None</span>}{off.length > 0 && <span className="muted"> · {off.join(", ")} off</span>}</>;
}
function sharedTitle(c: Company) {
  return (Object.keys(SHARED_SHORT) as SharedKey[])
    .map((k) => `${SHARED_SHORT[k]}: ${c.shared?.[k]?.on === false ? "switched off" : c.shared?.[k]?.platformHasIt === false ? "on, but the platform's key isn't set" : "on"}`).join("; ");
}
