import { useState, type FormEvent, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Drawer, Empty, Field, Modal, Segmented, Status, SwitchField } from "../ui/kit";

/**
 * The platform dashboard (multi-tenant), at /platform: for the developers who run this server, not for any
 * company. It lists every company with its people, trucks, trips and storage, makes new ones with their Owner,
 * changes their kind (demonstration, trial, live) and simulator, suspends and resumes them, resets a
 * demonstration, opens a company as its Owner for support, deletes one, runs the upgrades on all of them, and
 * keeps the developers and a log of what was done. It signs in with a developer account, separate from every
 * company's accounts.
 */

const KEY = "fleet.platform.session";
interface Session { token: string; expiresAt: string }
interface Developer { id: string; email: string; name: string; status: "active" | "disabled"; mustChangePassword: boolean; lastLoginAt: string | null }
type Purpose = "demo" | "trial" | "production";
interface Company {
  id: string; slug: string; name: string; dbName: string; status: "active" | "suspended"; isDefault: boolean;
  settings: { copyPurpose: Purpose; driverPhoneSimulator: boolean; trialEnds: string | null; fromServer: boolean };
  companyName: string | null; notes: string | null; suspendedReason: string | null;
  createdAt: string | null; lastStartedAt: string | null; lastStartError: string | null;
  counts: { users: number; trucks: number; drivers: number; trips: number; tripsOpen: number };
  lastActivityAt: string | null;
  storage: { dataBytes: number; storageBytes: number; collections: number } | null;
}
interface LogEntry { _id: string; at: string; developerEmail?: string; action: string; tenantSlug?: string; summary: string }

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

class PlatformError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

let session = readSession();
let onExpired: () => void = () => undefined;

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api/v1/platform${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(session ? { Authorization: `Bearer ${session.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && session) { session = null; saveSession(null); onExpired(); }
  if (!res.ok) {
    const details = body.error?.details as Record<string, string[]> | undefined;
    const first = details && Object.values(details).flat().find((v) => typeof v === "string");
    throw new PlatformError(body.error?.message && first && !String(body.error.message).includes(first) ? `${body.error.message}: ${first}` : body.error?.message ?? res.statusText, res.status);
  }
  return body.data as T;
}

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
  onExpired = () => setSignedIn(false);
  const me = useQuery({ queryKey: ["platform-me"], queryFn: () => call<Developer>("/me"), enabled: signedIn });
  if (!signedIn) return <SignIn onDone={() => { client.clear(); setSignedIn(true); }} />;
  if (me.isLoading) return <Shell><p className="muted">Loading…</p></Shell>;
  if (!me.data) return <Shell><p className="muted">{(me.error as Error)?.message ?? "Could not reach the server."}</p></Shell>;
  if (me.data.mustChangePassword) return <ChoosePassword developer={me.data} onDone={() => client.invalidateQueries()} />;
  return <Dashboard developer={me.data} onSignOut={() => { session = null; saveSession(null); client.clear(); setSignedIn(false); }} />;
}

function Shell({ children, developer, onSignOut }: { children: ReactNode; developer?: Developer; onSignOut?: () => void }) {
  return (
    <div className="platform">
      <header className="platform-bar">
        <strong>Marichi Fleet platform</strong>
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
      session = { token: res.token, expiresAt: res.expiresAt };
      saveSession(session);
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
      session = { token: res.token, expiresAt: res.expiresAt };
      saveSession(session);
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

const PURPOSE: Record<Purpose, string> = { demo: "Demonstration", trial: "Trial", production: "Live" };
const megabytes = (bytes: number) => `${(bytes / 1048576).toLocaleString("en", { maximumFractionDigits: bytes < 10485760 ? 1 : 0 })} MB`;
const when = (iso: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
const appAddress = (slug: string) => `${location.origin}/?company=${slug}`;

function Dashboard({ developer, onSignOut }: { developer: Developer; onSignOut: () => void }) {
  const [tab, setTab] = useState<"companies" | "developers" | "log">("companies");
  return (
    <Shell developer={developer} onSignOut={onSignOut}>
      <h1>Companies on this server</h1>
      <nav className="platform-tabs" aria-label="Platform sections">
        {(["companies", "developers", "log"] as const).map((t) => (
          <button key={t} type="button" className={tab === t ? "is-on" : ""} aria-current={tab === t ? "page" : undefined} onClick={() => setTab(t)}>
            {{ companies: "Companies", developers: "Developers", log: "Log" }[t]}
          </button>
        ))}
      </nav>
      {tab === "companies" && <Companies />}
      {tab === "developers" && <Developers me={developer} />}
      {tab === "log" && <Log />}
    </Shell>
  );
}

function Companies() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["tenants"], queryFn: () => call<Company[]>("/tenants") });
  const [open, setOpen] = useState<Company | null>(null);
  const [adding, setAdding] = useState(false);
  const [upgrade, setUpgrade] = useState<{ slug: string; ok: boolean; error?: string }[] | null>(null);
  const runUpgrade = useMutation({ mutationFn: () => call<{ slug: string; ok: boolean; error?: string }[]>("/upgrade", { method: "POST", body: {} }), onSuccess: (r) => { setUpgrade(r); void queryClient.invalidateQueries({ queryKey: ["tenants"] }); } });
  const companies = list.data ?? [];
  const totals = companies.reduce((t, c) => ({ users: t.users + c.counts.users, trucks: t.trucks + c.counts.trucks, trips: t.trips + c.counts.tripsOpen, bytes: t.bytes + (c.storage?.storageBytes ?? 0) }), { users: 0, trucks: 0, trips: 0, bytes: 0 });
  return (
    <>
      <div className="platform-actions">
        <Button tone="primary" onClick={() => setAdding(true)}>New company</Button>
        <Button busy={runUpgrade.isPending} onClick={() => runUpgrade.mutate()}>Run the upgrades on every company</Button>
      </div>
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
        <div><dt>Storage</dt><dd>{megabytes(totals.bytes)}</dd></div>
      </dl>
      {list.isLoading ? <p className="muted">Loading…</p> : !companies.length ? <Empty title="No companies yet" /> : (
        <div className="card platform-table">
          <table className="table">
            <thead>
              <tr>
                <th>Company</th><th>Code</th><th>Kind</th><th>Standing</th>
                <th className="right">People</th><th className="right">Trucks</th><th className="right">Drivers</th><th className="right">Trips (open)</th>
                <th>Last activity</th><th className="right">Storage</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => setOpen(c)}>
                  <td><strong>{c.name}</strong>{c.isDefault && <span className="muted"> · first company</span>}</td>
                  <td className="mono">{c.slug}</td>
                  <td>{PURPOSE[c.settings.copyPurpose]}{c.settings.driverPhoneSimulator ? " · simulator on" : ""}</td>
                  <td>{c.status === "active" ? (c.lastStartError ? <Status tone="bad">Did not start</Status> : <Status tone="ok">Active</Status>) : <Status tone="mute">Suspended</Status>}</td>
                  <td className="right">{c.counts.users}</td>
                  <td className="right">{c.counts.trucks}</td>
                  <td className="right">{c.counts.drivers}</td>
                  <td className="right">{c.counts.trips} ({c.counts.tripsOpen})</td>
                  <td>{when(c.lastActivityAt)}</td>
                  <td className="right">{c.storage ? megabytes(c.storage.storageBytes) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && <NewCompany onClose={() => setAdding(false)} />}
      {open && <CompanyDrawer company={companies.find((c) => c.id === open.id) ?? open} onClose={() => setOpen(null)} />}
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
  const [done, setDone] = useState<{ slug: string; email: string; password?: string } | null>(null);
  const create = useMutation({
    mutationFn: () => call<{ tenant: Company; owner: { email: string; password?: string } }>("/tenants", {
      method: "POST",
      body: {
        name: name.trim(), slug: slug.trim(), ownerEmail: ownerEmail.trim(), ...(ownerName.trim() ? { ownerName: ownerName.trim() } : {}),
        settings: { copyPurpose: purpose, driverPhoneSimulator: purpose !== "production" && simulator, ...(purpose === "trial" && trialEnds ? { trialEnds } : {}) },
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
        <p className="muted">It gets its own empty database. Its Owner signs in with a first password shown once, then sets up the company from inside.</p>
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
      {purpose === "trial" && <Field label="Trial ends" hint="Shown to the company from three days before. Nothing is switched off."><input type="date" value={trialEnds} onChange={(e) => setTrialEnds(e.target.value)} /></Field>}
    </>
  );
}

function CompanyDrawer({ company, onClose }: { company: Company; onClose: () => void }) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["tenants"] });
  const [name, setName] = useState(company.name);
  const [purpose, setPurpose] = useState<Purpose>(company.settings.copyPurpose);
  const [simulator, setSimulator] = useState(company.settings.driverPhoneSimulator);
  const [trialEnds, setTrialEnds] = useState(company.settings.trialEnds ?? "");
  const [notes, setNotes] = useState(company.notes ?? "");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState("");
  const [asking, setAsking] = useState<"" | "suspend" | "delete" | "reset">("");
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [logins, setLogins] = useState<{ role: string; login: string; password: string }[] | null>(null);
  const act = useMutation({
    mutationFn: async (what: "save" | "suspend" | "resume" | "delete" | "reset" | "support") => {
      const base = `/tenants/${company.id}`;
      if (what === "save") return call(base, { method: "PATCH", body: { name: name.trim(), notes: notes.trim() ? notes : null, settings: { copyPurpose: purpose, driverPhoneSimulator: purpose !== "production" && simulator, ...(trialEnds ? { trialEnds } : {}) } } });
      if (what === "suspend") return call(`${base}/suspend`, { method: "POST", body: reason.trim() ? { reason: reason.trim() } : {} });
      if (what === "resume") return call(`${base}/resume`, { method: "POST", body: {} });
      if (what === "delete") return call(`${base}/delete`, { method: "POST", body: { confirm } });
      if (what === "reset") return call<{ logins?: typeof logins }>(`${base}/reset-demo`, { method: "POST", body: {} });
      return call<{ company: string; accessToken: string; refreshToken: string }>(`${base}/support-session`, { method: "POST", body: {} });
    },
    onSuccess: (result, what) => {
      setAsking("");
      if (what === "support") {
        const s = result as { company: string; accessToken: string; refreshToken: string };
        // The company's own sign-in on this device, kept under its code, then the app opens on that company.
        try { localStorage.setItem(`fleet.fleet.session.${s.company}`, JSON.stringify({ accessToken: s.accessToken, refreshToken: s.refreshToken })); } catch { /* private mode */ }
        window.open(appAddress(s.company), "_blank", "noopener");
        setMessage({ text: "Opened in a new tab as the Owner. The company's log records it." });
        return;
      }
      if (what === "reset") setLogins((result as { logins?: typeof logins }).logins ?? []);
      if (what === "delete") { void refresh(); onClose(); return; }
      setMessage({ text: { save: "Saved.", suspend: "Suspended: nobody can sign in or work in it.", resume: "Resumed.", reset: "Reset to its made-up data." }[what] });
      void refresh();
    },
    onError: (err) => setMessage({ text: (err as Error).message, bad: true }),
  });
  const dirty = name.trim() !== company.name || purpose !== company.settings.copyPurpose || simulator !== company.settings.driverPhoneSimulator || trialEnds !== (company.settings.trialEnds ?? "") || notes !== (company.notes ?? "");
  return (
    <Drawer open width={600} title={company.name} onClose={onClose} footer={<><Button onClick={onClose}>Close</Button><Button tone="primary" disabled={!dirty || !name.trim()} busy={act.isPending && act.variables === "save"} onClick={() => act.mutate("save")}>Save</Button></>}>
      <div className="platform-form">
        <dl className="platform-handover">
          <dt>Code</dt><dd className="mono">{company.slug}</dd>
          <dt>Address</dt><dd className="mono">{appAddress(company.slug)}</dd>
          <dt>Database</dt><dd className="mono">{company.dbName}</dd>
          <dt>Made</dt><dd>{when(company.createdAt)}</dd>
          <dt>Last started</dt><dd>{when(company.lastStartedAt)}</dd>
          {company.lastStartError && <><dt>Start error</dt><dd className="signin-error">{company.lastStartError}</dd></>}
          {company.suspendedReason && <><dt>Suspended because</dt><dd>{company.suspendedReason}</dd></>}
        </dl>
        {message && <p className={message.bad ? "signin-error" : "signin-notice"} role={message.bad ? "alert" : "status"}>{message.text}</p>}
        <div className="platform-actions">
          <Button busy={act.isPending && act.variables === "support"} disabled={company.status !== "active"} onClick={() => act.mutate("support")}>Open as its Owner</Button>
          {company.settings.copyPurpose === "demo" && <Button disabled={company.status !== "active"} onClick={() => setAsking("reset")}>Reset the demonstration</Button>}
        </div>
        <h3>Settings</h3>
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        {company.settings.fromServer && <p className="muted">This company still takes its kind and simulator from the server's settings (COPY_PURPOSE, DRIVER_PHONE_SIMULATOR). Saving here sets them for it.</p>}
        <PurposeFields purpose={purpose} setPurpose={setPurpose} simulator={simulator} setSimulator={setSimulator} trialEnds={trialEnds} setTrialEnds={setTrialEnds} />
        <Field label="Notes" hint="For developers only: who the contact is, what was agreed."><textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        <h3>Standing</h3>
        {company.status === "active" ? (
          <>
            <p className="muted">Suspending closes the company at once: nobody can sign in, and its timers stop. Nothing is deleted.</p>
            <Button tone="danger" onClick={() => setAsking("suspend")}>Suspend</Button>
          </>
        ) : (
          <>
            <p className="muted">Suspended. Resume to open it again, or delete it with its database.</p>
            <div className="platform-actions">
              <Button busy={act.isPending && act.variables === "resume"} onClick={() => act.mutate("resume")}>Resume</Button>
              {!company.isDefault && <Button tone="danger" onClick={() => setAsking("delete")}>Delete</Button>}
            </div>
          </>
        )}
        {logins && (
          <>
            <h3>Sign-ins after the reset</h3>
            <p className="muted">Each password is shown only now.</p>
            <table className="table">
              <thead><tr><th>Desk</th><th>Sign in with</th><th>Password</th></tr></thead>
              <tbody>{logins.map((l, i) => <tr key={i}><td>{l.role}</td><td className="mono">{l.login}</td><td className="mono">{l.password}</td></tr>)}</tbody>
            </table>
          </>
        )}
      </div>
      <Modal open={asking !== ""} title={{ suspend: `Suspend ${company.name}?`, delete: `Delete ${company.name}?`, reset: `Reset ${company.name}?`, "": "" }[asking]} onClose={() => setAsking("")}
        footer={<><Button onClick={() => setAsking("")}>Cancel</Button><Button tone="danger" busy={act.isPending} disabled={asking === "delete" && confirm.trim() !== company.slug} onClick={() => act.mutate(asking as "suspend" | "delete" | "reset")}>{{ suspend: "Suspend", delete: "Delete for good", reset: "Reset", "": "" }[asking]}</Button></>}>
        {asking === "suspend" && <Field label="Reason" hint="Shown here, not to the company."><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
        {asking === "reset" && <p>Every record goes, and its made-up data comes back with a fresh sign-in for each desk. The Owner's account stays.</p>}
        {asking === "delete" && (
          <>
            <p>The company and its whole database ({company.dbName}) are deleted. This can't be undone.</p>
            <Field label={`Type ${company.slug} to confirm`}><input value={confirm} onChange={(e) => setConfirm(e.target.value)} className="mono" /></Field>
          </>
        )}
      </Modal>
    </Drawer>
  );
}

function Developers({ me }: { me: Developer }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["developers"], queryFn: () => call<Developer[]>("/developers") });
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [made, setMade] = useState<{ email: string; password?: string } | null>(null);
  const add = useMutation({
    mutationFn: () => call<{ developer: Developer; password?: string }>("/developers", { method: "POST", body: { email: email.trim(), name: name.trim() } }),
    onSuccess: (r) => { setMade({ email: r.developer.email, password: r.password }); setEmail(""); setName(""); void queryClient.invalidateQueries({ queryKey: ["developers"] }); },
  });
  const status = useMutation({
    mutationFn: (d: Developer) => call(`/developers/${d.id}/status`, { method: "POST", body: { status: d.status === "active" ? "disabled" : "active" } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["developers"] }),
  });
  return (
    <>
      <div className="card platform-table">
        <table className="table">
          <thead><tr><th>Name</th><th>E-mail</th><th>Standing</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>
            {(list.data ?? []).map((d) => (
              <tr key={d.id}>
                <td>{d.name}</td>
                <td className="mono">{d.email}</td>
                <td>{d.status === "active" ? <Status tone="ok">Active</Status> : <Status tone="mute">Switched off</Status>}</td>
                <td>{when(d.lastLoginAt)}</td>
                <td className="right">{d.id !== me.id && <Button size="sm" onClick={() => status.mutate(d)}>{d.status === "active" ? "Switch off" : "Switch on"}</Button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {status.error && <p className="signin-error" role="alert">{(status.error as Error).message}</p>}
      <h3>Add a developer</h3>
      <form className="platform-inline" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required /></Field>
        <Field label="E-mail"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
        <Button tone="primary" type="submit" busy={add.isPending}>Add</Button>
      </form>
      {add.error && <p className="signin-error" role="alert">{(add.error as Error).message}</p>}
      {made && <p className="platform-note" role="status">{made.email} can sign in{made.password ? <> with <span className="mono">{made.password}</span> (shown only now)</> : ""}, and chooses their own password first.</p>}
    </>
  );
}

function Log() {
  const list = useQuery({ queryKey: ["platform-log"], queryFn: () => call<LogEntry[]>("/log?limit=200") });
  if (list.isLoading) return <p className="muted">Loading…</p>;
  if (!list.data?.length) return <Empty title="Nothing done yet" />;
  return (
    <div className="card platform-table">
      <table className="table">
        <thead><tr><th>When</th><th>Who</th><th>Company</th><th>What</th></tr></thead>
        <tbody>
          {list.data.map((l) => (
            <tr key={l._id}><td>{when(l.at)}</td><td className="mono">{l.developerEmail ?? "the server"}</td><td className="mono">{l.tenantSlug ?? "—"}</td><td>{l.summary}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
