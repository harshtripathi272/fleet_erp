import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Drawer, Empty, Field, Modal, SaveBar, Segmented, SettingRow, SettingsSection, Status, Switch, SwitchField } from "../ui/kit";
import { appAddress, call, LIMIT_WORDS, may, PURPOSE, ROLE_WORDS, session, setSession, STANDING, when, whenExpired, type Banner, type Company, type Developer, type DeveloperRole, type LimitKey, type LogEntry, type Purpose, type Session } from "./api";
import { CompanyPage } from "./CompanyPage";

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
  return <Dashboard developer={me.data} onSignOut={() => { setSession(null); client.clear(); setSignedIn(false); }} />;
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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await call<Session & { developer: Developer }>("/auth/login", { method: "POST", body: { email: email.trim(), password } });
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
        <Field label="E-mail"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required /></Field>
        <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></Field>
        {error && <p className="signin-error" role="alert">{error}</p>}
        <div className="signin-actions"><Button tone="primary" type="submit" busy={busy}>Sign in</Button></div>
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
  return (
    <Shell developer={developer} onSignOut={onSignOut}>
      <nav className="platform-tabs platform-top" aria-label="Platform sections">
        {(["companies", "settings", "developers", "log", "system"] as const).map((t) => (
          <button key={t} type="button" className={tab === t ? "is-on" : ""} aria-current={tab === t ? "page" : undefined} onClick={() => { setTab(t); setCompany(null); }}>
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

function Companies({ developer, onOpen }: { developer: Developer; onOpen: (id: string) => void }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const [adding, setAdding] = useState(false);
  const [upgrade, setUpgrade] = useState<{ slug: string; ok: boolean; error?: string }[] | null>(null);
  const runUpgrade = useMutation({ mutationFn: () => call<{ slug: string; ok: boolean; error?: string }[]>("/upgrade", { method: "POST", body: {} }), onSuccess: (r) => { setUpgrade(r); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); } });
  const companies = list.data ?? [];
  const totals = companies.reduce((t, c) => ({ users: t.users + c.counts.users, trucks: t.trucks + c.counts.trucks, trips: t.trips + c.counts.tripsOpen }), { users: 0, trucks: 0, trips: 0 });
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
        <div><dt>Active people</dt><dd>{totals.users}</dd></div>
        <div><dt>Trucks</dt><dd>{totals.trucks}</dd></div>
        <div><dt>Trips under way</dt><dd>{totals.trips}</dd></div>
      </dl>
      {list.isLoading ? <p className="muted">Loading…</p> : !companies.length ? <Empty title="No companies yet" /> : (
        <div className="card platform-table">
          <table className="table">
            <thead>
              <tr>
                <th>Company</th><th>Code</th><th>Kind</th><th>Plan</th><th>Standing</th>
                <th className="right">People</th><th className="right">Trucks</th><th className="right">Drivers</th><th className="right">Trips (open)</th>
                <th>Last activity</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => onOpen(c.id)}>
                  <td><button type="button" className="platform-link" onClick={(e) => { e.stopPropagation(); onOpen(c.id); }}>{c.name}</button>{c.isDefault && <span className="muted"> · first company</span>}</td>
                  <td className="mono">{c.slug}</td>
                  <td>{PURPOSE[c.settings.copyPurpose]}{c.settings.copyPurpose === "trial" && c.settings.trialEnds ? ` to ${c.settings.trialEnds}` : ""}</td>
                  <td>{c.plan ?? "—"}</td>
                  <td>{c.lastStartError && c.status === "active" ? <Status tone="bad">Did not start</Status> : <Status tone={c.status === "active" ? "ok" : c.status === "read-only" ? "wait" : "mute"}>{STANDING[c.status]}</Status>}{c.database ? <span className="muted"> · own database</span> : null}</td>
                  <td className="right">{c.counts.users}</td>
                  <td className="right">{c.counts.trucks}</td>
                  <td className="right">{c.counts.drivers}</td>
                  <td className="right">{c.counts.trips} ({c.counts.tripsOpen})</td>
                  <td>{when(c.lastActivityAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <NewCompany onClose={() => setAdding(false)} />}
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
  const others = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const [done, setDone] = useState<{ slug: string; email: string; password?: string } | null>(null);
  const create = useMutation({
    mutationFn: () => call<{ tenant: Company; owner: { email: string; password?: string } }>("/tenants", {
      method: "POST",
      body: {
        name: name.trim(), slug: slug.trim(), ownerEmail: ownerEmail.trim(), ...(ownerName.trim() ? { ownerName: ownerName.trim() } : {}),
        settings: { copyPurpose: purpose, driverPhoneSimulator: purpose !== "production" && simulator, ...(purpose === "trial" && trialEnds ? { trialEnds } : {}) },
        ...(plan.trim() ? { plan: plan.trim() } : {}), ...(templateFrom ? { templateFrom } : {}),
      },
    }),
    onSuccess: (r) => { setDone({ slug: r.tenant.slug, email: r.owner.email, password: r.owner.password }); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); },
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
      </Modal>
    );
  }
  return (
    <Drawer open title="New company" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button tone="primary" busy={create.isPending} disabled={!name.trim() || !slug.trim() || !ownerEmail.trim()} onClick={() => create.mutate()}>Make the company</Button></>}>
      <div className="platform-form">
        <Field label="Company name"><input value={name} onChange={(e) => { setName(e.target.value); if (!slugTouched) setSlug(slugOf(e.target.value)); }} required /></Field>
        <Field label="Company code" hint="What its people type at sign-in, and what its links carry. Lowercase letters, digits and dashes; it can't change later.">
          <input value={slug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value.toLowerCase()); }} className="mono" required />
        </Field>
        <Field label="Owner's e-mail"><input type="email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} required /></Field>
        <Field label="Owner's name"><input value={ownerName} onChange={(e) => setOwnerName(e.target.value)} /></Field>
        <PurposeFields purpose={purpose} setPurpose={setPurpose} simulator={simulator} setSimulator={setSimulator} trialEnds={trialEnds} setTrialEnds={setTrialEnds} />
        <Field label="Plan" hint="Your own label: Trial, Basic, Pro…"><input value={plan} onChange={(e) => setPlan(e.target.value)} /></Field>
        <Field label="Set up like" hint="Starts with another company's settings, areas, desks, roles and lists; never its people or records.">
          <select value={templateFrom} onChange={(e) => setTemplateFrom(e.target.value)}>
            <option value="">Nothing: start empty</option>
            {(others.data ?? []).map((o) => <option key={o.id} value={o.id}>{o.name} ({o.slug})</option>)}
          </select>
        </Field>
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
  admin: "Everything about companies: making, changing, suspending, deleting.",
  support: "Sees everything; opens a company as a person, helps people sign in, runs jobs.",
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
  return (
    <>
      <h1>Developers</h1>
      <p className="muted platform-lead">The people who run this server. {Object.entries(ROLE_HELP).map(([r, t]) => `${ROLE_WORDS[r as DeveloperRole]}: ${t}`).join(" ")}</p>
      <div className="card platform-table">
        <table className="table">
          <thead><tr><th>Name</th><th>E-mail</th><th>Role</th><th>Standing</th><th>Last sign-in</th><th /></tr></thead>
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
                <td>{when(d.lastLoginAt)}</td>
                <td className="right platform-row-actions">
                  {owner && d.id !== me.id && <Button size="sm" onClick={() => reset.mutate(d)}>New password</Button>}
                  {owner && d.id !== me.id && <Button size="sm" tone={d.status === "active" ? "danger" : "secondary"} onClick={() => status.mutate(d)}>{d.status === "active" ? "Switch off" : "Switch on"}</Button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
    </>
  );
}

interface PlatformSettingsValue {
  maintenance: { on: boolean; message?: string };
  banner: Banner | null;
  newCompany: { trialDays: number; copyPurpose: Purpose; plan?: string; limits?: Partial<Record<LimitKey, number>>; allowedAreas?: string[] | null };
  trialEndAction: "read-only" | "suspend" | "nothing";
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
    } }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["platform-settings"] }); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); },
  });
  if (!f) return <p className="muted">Loading…</p>;
  const readOnly = !may(developer, "owner");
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
    <div className="card platform-table">
      <table className="table">
        <thead><tr><th>When</th><th>Who</th><th>Company</th><th>What</th></tr></thead>
        <tbody>
          {entries.map((l) => (
            <tr key={l._id}><td>{when(l.at)}</td><td className="mono">{l.developerEmail ?? "the server"}</td><td className="mono">{l.tenantSlug ?? "—"}</td><td>{l.summary}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
