import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Empty, Field, Modal, SaveBar, Segmented, SettingRow, SettingsSection, Status, Switch } from "../ui/kit";
import {
  appAddress, call, download, LIMIT_WORDS, LOCK_WORDS, may, PURPOSE, STANDING, when,
  type Banner, type Company, type Developer, type LimitKey, type LockKey, type Purpose, type SharedKey, type Standing,
} from "./api";
import { PlatformCompanyData } from "./CompanyData";
import { CompanySettings, type Bundle } from "./CompanySettings";
import { SettingsHistory } from "./History";
import { ModelSection } from "./Models";
import { ConnectionSecrets, type SavedSecret, type SecretConnection, type Vault } from "./Secrets";
import { OpenSupport, SupportAccessList } from "./Support";
import { PlatformTable, useTabInView } from "./Table";
import { useLeave, useUnsaved } from "./unsaved";

/**
 * One company on the platform, all of it: its standing, plan and limits, which areas it may use and which parts of
 * its set-up are the platform's, its notice, every setting, its people and their sign-ins, roles, connections,
 * records and activity, jobs, and its database. What a developer can change follows their platform role.
 */

type Tab = "overview" | "onboarding" | "access" | "settings" | "history" | "people" | "roles" | "connections" | "data" | "records" | "jobs" | "database";
const TABS: [Tab, string][] = [
  ["overview", "Overview"], ["onboarding", "Getting started"], ["access", "Plan and access"], ["settings", "Settings"], ["history", "Settings history"], ["people", "People"], ["roles", "Roles"],
  ["connections", "Connections"], ["data", "Company data"], ["records", "Records and activity"], ["jobs", "Jobs"], ["database", "Database"],
];

type Plain = Record<string, unknown>;
const errorText = (e: unknown) => (e as Error | null)?.message ?? "";
function Problem({ error }: { error: unknown }) {
  return error ? <p className="signin-error" role="alert">{errorText(error)}</p> : null;
}
function Note({ children }: { children: ReactNode }) {
  return <p className="platform-note" role="status">{children}</p>;
}
const standingTone = (s: Standing) => (s === "active" ? "ok" : s === "read-only" ? "wait" : "mute") as "ok" | "wait" | "mute";

export function CompanyPage({ id, developer, onBack }: { id: string; developer: Developer; onBack: () => void }) {
  const [tab, setTab] = useState<Tab>("overview");
  const leave = useLeave();
  const tabs = useTabInView(tab);
  const company = useQuery({ queryKey: ["tenant", id], queryFn: () => call<Company>(`/tenants/${id}`) });
  if (company.isLoading) return <p className="muted">Loading…</p>;
  if (!company.data) return <><Button onClick={() => leave(onBack)}>All companies</Button><Problem error={company.error} /></>;
  const c = company.data;
  return (
    <>
      <div className="platform-crumbs"><Button size="sm" tone="quiet" onClick={() => leave(onBack)}>All companies</Button></div>
      <h1>{c.name}</h1>
      <p className="platform-subline">
        <span className="mono">{c.slug}</span> · <Status tone={standingTone(c.status)}>{STANDING[c.status]}</Status> · {PURPOSE[c.settings.copyPurpose]}{c.model ? " · model company" : ""}
        {c.plan ? ` · plan ${c.plan}` : ""}{c.database ? ` · own database ${c.database}` : ""}
      </p>
      <nav ref={tabs} className="platform-tabs" aria-label="Company sections">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" className={tab === key ? "is-on" : ""} aria-current={tab === key ? "page" : undefined} onClick={() => tab !== key && leave(() => setTab(key))}>{label}</button>
        ))}
      </nav>
      {tab === "overview" && <Overview c={c} dev={developer} onTab={(t) => setTab(t)} />}
      {tab === "onboarding" && <Onboarding c={c} dev={developer} />}
      {tab === "access" && <Access c={c} dev={developer} />}
      {tab === "settings" && <CompanySettings c={c} dev={developer} />}
      {tab === "history" && <SettingsHistory c={c} />}
      {tab === "people" && <People c={c} dev={developer} />}
      {tab === "roles" && <Roles c={c} dev={developer} />}
      {tab === "connections" && <Connections c={c} dev={developer} />}
      {tab === "data" && <PlatformCompanyData c={c} dev={developer} />}
      {tab === "records" && <Records c={c} dev={developer} />}
      {tab === "jobs" && <Jobs c={c} dev={developer} />}
      {tab === "database" && <Database c={c} dev={developer} onGone={onBack} />}
    </>
  );
}

function useRefresh(c: Company) {
  const qc = useQueryClient();
  return () => { void qc.invalidateQueries({ queryKey: ["tenant", c.id] }); void qc.invalidateQueries({ queryKey: ["tenants"] }); };
}

/* Overview */

function Overview({ c, dev, onTab }: { c: Company; dev: Developer; onTab: (t: Tab) => void }) {
  const refresh = useRefresh(c);
  const [logins, setLogins] = useState<{ role: string; login: string; password: string }[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [opening, setOpening] = useState(false);
  const [opened, setOpened] = useState("");
  const reset = useMutation({ mutationFn: () => call<{ logins?: typeof logins }>(`/tenants/${c.id}/reset-demo`, { method: "POST" }), onSuccess: (r) => { setAsking(false); setLogins(r.logins ?? []); refresh(); } });
  const used: [LimitKey, number][] = [["users", c.counts.users], ["vehicles", c.counts.trucks], ["drivers", c.counts.drivers], ["branches", c.counts.branches]];
  return (
    <div className="platform-page">
      <div className="platform-actions">
        {may(dev, "support") && <Button disabled={c.status === "suspended"} onClick={() => setOpening(true)}>Open as its Owner</Button>}
        {may(dev, "admin") && c.settings.copyPurpose === "demo" && <Button disabled={c.status !== "active"} onClick={() => setAsking(true)}>Reset the demonstration</Button>}
      </div>
      <Problem error={reset.error} />
      {opened && <Note>{opened}</Note>}
      {opening && <OpenSupport c={c} dev={dev} onClose={() => setOpening(false)} onOpened={setOpened} />}
      {c.attention.length > 0 && (
        <SettingsSection title="Needs attention" description="Worked out from its records each time the page opens.">
          {c.attention.map((a) => (
            <SettingRow key={a.key} title={a.text}>
              {a.key === "trial-ending" || a.key === "trial-ended" || a.key === "nobody-signed-in" || a.key === "no-trips" ? <Button size="sm" onClick={() => onTab("onboarding")}>Getting started</Button>
                : a.key === "over-limit" ? <Button size="sm" onClick={() => onTab("access")}>Plan and access</Button>
                : a.key === "failed-messages" ? <Button size="sm" onClick={() => onTab("connections")}>Connections</Button>
                : a.key === "did-not-start" ? <span className="signin-error">{c.lastStartError}</span> : null}
            </SettingRow>
          ))}
        </SettingsSection>
      )}
      <SettingsSection title="The company">
        <SettingRow title="Address people open">{<span className="mono">{appAddress(c.slug)}</span>}</SettingRow>
        <SettingRow title="Name in its own settings">{c.companyName ?? "—"}</SettingRow>
        <SettingRow title="Standing" description={c.status !== "active" ? c.readOnlyReason ?? c.suspendedReason ?? undefined : undefined}><Status tone={standingTone(c.status)}>{STANDING[c.status]}</Status></SettingRow>
        <SettingRow title="Kind">{PURPOSE[c.settings.copyPurpose]}{c.settings.driverPhoneSimulator ? ", simulated driver phone on" : ""}</SettingRow>
        {c.settings.copyPurpose === "trial" && <SettingRow title="Trial ends">{c.settings.trialEnds ?? "No end set"}</SettingRow>}
        <SettingRow title="Plan">{c.plan ?? "—"}</SettingRow>
        <SettingRow title="Contact">{c.contact ? [c.contact.name, c.contact.email, c.contact.phone].filter(Boolean).join(", ") || "—" : "—"}</SettingRow>
        <SettingRow title="Made">{when(c.createdAt)}{c.createdBy ? ` by ${c.createdBy}` : ""}</SettingRow>
        <SettingRow title="Last started">{when(c.lastStartedAt)}</SettingRow>
        {c.lastStartError && <SettingRow title="Start error"><span className="signin-error">{c.lastStartError}</span></SettingRow>}
        <SettingRow title="Last activity">{when(c.lastActivityAt)}</SettingRow>
        <SettingRow title="Database">{c.database ? <>Its own: <span className="mono">{c.database}</span></> : "Shared"}</SettingRow>
      </SettingsSection>
      <SettingsSection title="What it uses">
        {used.map(([key, n]) => (
          <SettingRow key={key} title={LIMIT_WORDS[key]}>{n}{c.limits[key] !== undefined ? ` of ${c.limits[key]}` : ", no limit"}</SettingRow>
        ))}
        <SettingRow title="Trips">{c.counts.trips} ({c.counts.tripsOpen} under way)</SettingRow>
      </SettingsSection>
      {c.notes && <SettingsSection title="Notes"><p className="platform-text">{c.notes}</p></SettingsSection>}
      <ModelSection c={c} dev={dev} />
      <SupportAccessList c={c} dev={dev} />
      {logins && (
        <>
          <h3>Sign-ins after the reset</h3>
          <p className="muted">Each password is shown only now.</p>
          <PlatformTable><thead><tr><th>Desk</th><th>Sign in with</th><th>Password</th></tr></thead>
            <tbody>{logins.map((l, i) => <tr key={i}><td>{l.role}</td><td className="mono">{l.login}</td><td className="mono">{l.password}</td></tr>)}</tbody>
          </PlatformTable>
        </>
      )}
      <Modal open={asking} title={`Reset ${c.name}?`} onClose={() => setAsking(false)} footer={<><Button onClick={() => setAsking(false)}>Cancel</Button><Button tone="danger" busy={reset.isPending} onClick={() => reset.mutate()}>Reset</Button></>}>
        <p>Every record goes, and its made-up data comes back with a fresh sign-in for each desk. The Owner's account stays.</p>
      </Modal>
    </div>
  );
}

/* Getting started */

interface Step { key: string; label: string; why: string; required: boolean; count: number; min: number; done: boolean }
interface OnboardingView {
  steps: Step[]; done: number; total: number; firstTripAt: string | null; lastActivityAt: string | null;
  month: { from: string; trips: number; activePeople: number; files: number; filesTotal: number; fileMb: number; messages: number; messagesFailed: number };
}

function Onboarding({ c, dev }: { c: Company; dev: Developer }) {
  const refresh = useRefresh(c);
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ["tenant-onboarding", c.id], queryFn: () => call<OnboardingView>(`/tenants/${c.id}/onboarding`) });
  const [days, setDays] = useState(14);
  const [asking, setAsking] = useState(false);
  const done = () => { refresh(); void qc.invalidateQueries({ queryKey: ["tenant-onboarding", c.id] }); };
  const extend = useMutation({ mutationFn: () => call(`/tenants/${c.id}/trial`, { method: "POST", body: { days } }), onSuccess: done });
  const live = useMutation({ mutationFn: () => call(`/tenants/${c.id}/make-live`, { method: "POST" }), onSuccess: () => { setAsking(false); done(); } });
  const admin = may(dev, "admin");
  const trial = c.settings.copyPurpose === "trial";
  if (data.isLoading) return <p className="muted">Loading…</p>;
  const o = data.data;
  const monthName = o ? new Date(o.month.from).toLocaleDateString("en-GB", { month: "long", year: "numeric" }) : "";
  return (
    <div className="platform-page">
      <Problem error={data.error ?? extend.error ?? live.error} />
      {extend.isSuccess && <Note>The trial now ends on {c.settings.trialEnds}.</Note>}
      {(trial || c.settings.copyPurpose === "demo") && (
        <SettingsSection title={trial ? "Trial" : "Demonstration"} description={`${trial ? `${c.settings.trialEnds ? `Ends on ${c.settings.trialEnds}.` : "No end date."} Extending it moves the end on from today, or from its end if that is later; a trial past its end opens again.` : "Made-up data for showing the app. Making it live keeps its records."}${admin ? "" : " Only a platform admin or owner can extend a trial or make a company live."}`}>
          {trial && (
            <SettingRow title="Extend the trial" htmlFor="trial-days">
              <span className="platform-inline-control">
                <select id="trial-days" className="input" value={days} disabled={!admin} onChange={(e) => setDays(Number(e.target.value))}>
                  {[7, 14, 30, 60, 90].map((d) => <option key={d} value={d}>{d} days</option>)}
                </select>
                <Button busy={extend.isPending} disabled={!admin} onClick={() => extend.mutate()}>Extend</Button>
              </span>
            </SettingRow>
          )}
          <SettingRow title="Make it live" description="It becomes a company running on the app: no end date, no simulated driver phone. Nothing is deleted.">
            <Button tone="primary" disabled={!admin} onClick={() => setAsking(true)}>Make it live</Button>
          </SettingRow>
        </SettingsSection>
      )}
      {o && (
        <>
          <SettingsSection title={`Set-up: ${o.done} of ${o.total} done`} description="Worked out from its records: what it has filled in and added so far.">
            {o.steps.map((s) => (
              <SettingRow key={s.key} title={s.label} description={s.why}>
                {s.done ? <Status tone="ok">{s.count > 1 ? `Done, ${s.count}` : "Done"}</Status> : <Status tone={s.required ? "wait" : "mute"}>{s.count ? `${s.count} of ${s.min}` : s.required ? "Not yet" : "Not yet (optional)"}</Status>}
              </SettingRow>
            ))}
            {o.firstTripAt && <SettingRow title="Date of the first trip">{when(o.firstTripAt)}</SettingRow>}
            <SettingRow title="Last activity">{when(o.lastActivityAt)}</SettingRow>
          </SettingsSection>
          <SettingsSection title={`Use in ${monthName}`} description="From the first of the month. Also what pricing will go by later.">
            <SettingRow title="Trips">{o.month.trips}</SettingRow>
            <SettingRow title="People who signed in">{o.month.activePeople}</SettingRow>
            <SettingRow title="Files uploaded" description={`${o.month.filesTotal} kept in all, ${o.month.fileMb} MB.`}>{o.month.files}</SettingRow>
            <SettingRow title="Messages sent" description={o.month.messagesFailed ? `${o.month.messagesFailed} failed in the last seven days.` : undefined}>{o.month.messages}</SettingRow>
          </SettingsSection>
        </>
      )}
      <Modal open={asking} title={`Make ${c.name} live?`} onClose={() => setAsking(false)} footer={<><Button onClick={() => setAsking(false)}>Cancel</Button><Button tone="primary" busy={live.isPending} onClick={() => live.mutate()}>Make it live</Button></>}>
        <p>{c.name} stops being a {trial ? "trial" : "demonstration"}: it has no end date, and the simulated driver phone is switched off. Its records and people stay as they are.</p>
      </Modal>
    </div>
  );
}

/* Plan and access */

interface AccessForm {
  name: string; purpose: Purpose; simulator: boolean; trialEnds: string; plan: string; contactName: string; contactEmail: string; contactPhone: string; notes: string;
  limits: Record<LimitKey, string>; everyArea: boolean; allowed: string[]; locks: Record<LockKey, boolean>; shared: Record<SharedKey, boolean>; bannerText: string; bannerTone: Banner["tone"];
}

/** What each shared service gives, and what the company gets with it off (#394). */
const SHARED_WORDS: Record<SharedKey, [string, string]> = {
  maps: ["Google Maps", "Google's map and satellite on every map. Off: the free map."],
  routing: ["Google road routes and address search", "Road distances, driving times and finding an address, from Google. Off: straight-line distances."],
  email: ["E-mail", "Trip, money and other e-mails go out through the platform's e-mail server, in the company's name. Off: simulated."],
};
const formOf = (c: Company, areaKeys: string[]): AccessForm => ({
  name: c.name, purpose: c.settings.copyPurpose, simulator: c.settings.driverPhoneSimulator, trialEnds: c.settings.trialEnds ?? "", plan: c.plan ?? "",
  contactName: c.contact?.name ?? "", contactEmail: c.contact?.email ?? "", contactPhone: c.contact?.phone ?? "", notes: c.notes ?? "",
  limits: { users: String(c.limits.users ?? ""), vehicles: String(c.limits.vehicles ?? ""), drivers: String(c.limits.drivers ?? ""), branches: String(c.limits.branches ?? "") },
  everyArea: !c.allowedAreas, allowed: c.allowedAreas ?? areaKeys,
  locks: { areas: !!c.locks.areas, brand: !!c.locks.brand, regional: !!c.locks.regional, workspace: !!c.locks.workspace, roles: !!c.locks.roles, connections: !!c.locks.connections },
  shared: { maps: c.shared?.maps?.on !== false, routing: c.shared?.routing?.on !== false, email: c.shared?.email?.on !== false },
  bannerText: c.banner?.text ?? "", bannerTone: c.banner?.tone ?? "info",
});


function Access({ c, dev }: { c: Company; dev: Developer }) {
  const refresh = useRefresh(c);
  const settings = useQuery({ queryKey: ["tenant-settings", c.id], queryFn: () => call<Bundle>(`/tenants/${c.id}/settings`) });
  const areas = (settings.data?.areas ?? []).filter((a) => !a.always && a.state !== "not-built");
  const initial = useMemo(() => formOf(c, areas.map((a) => a.key)), [c, areas.length]);
  const [f, setF] = useState(initial);
  useEffect(() => setF(initial), [initial]);
  const set = <K extends keyof AccessForm>(k: K, v: AccessForm[K]) => setF((x) => ({ ...x, [k]: v }));
  const readOnly = !may(dev, "admin");
  const dirty = JSON.stringify(f) !== JSON.stringify(initial);
  useUnsaved(dirty && !readOnly, `Your changes to ${c.name}'s plan and access aren't saved.`);
  const save = useMutation({
    mutationFn: () => call(`/tenants/${c.id}`, {
      method: "PATCH",
      body: {
        name: f.name.trim(), notes: f.notes.trim() ? f.notes : null, plan: f.plan.trim() || null,
        contact: f.contactName || f.contactEmail || f.contactPhone ? { name: f.contactName.trim(), email: f.contactEmail.trim(), phone: f.contactPhone.trim() } : null,
        settings: { copyPurpose: f.purpose, driverPhoneSimulator: f.purpose !== "production" && f.simulator, trialEnds: f.purpose === "trial" ? f.trialEnds : "" },
        limits: Object.fromEntries(Object.entries(f.limits).map(([k, v]) => [k, v.trim() === "" ? null : Number(v)])),
        allowedAreas: f.everyArea ? null : f.allowed, locks: f.locks, shared: f.shared,
        banner: f.bannerText.trim() ? { text: f.bannerText.trim(), tone: f.bannerTone } : null,
      },
    }),
    onSuccess: refresh,
  });
  const [standing, setStanding] = useState<Standing>(c.setStatus);
  const [reason, setReason] = useState("");
  const status = useMutation({ mutationFn: () => call(`/tenants/${c.id}/status`, { method: "POST", body: { status: standing, ...(reason.trim() ? { reason: reason.trim() } : {}) } }), onSuccess: () => { setReason(""); refresh(); } });
  return (
    <div className="platform-page">
      <SettingsSection title="Standing" description="Read-only: people sign in and see everything, and nothing can be changed. Suspended: nobody gets in and its timers stop. Nothing is deleted either way.">
        <SettingRow title="Standing" description={c.status !== c.setStatus ? `Now ${STANDING[c.status].toLowerCase()}: ${c.readOnlyReason ?? ""}` : undefined}>
          <Segmented<Standing> label="Standing" choice value={standing} disabled={readOnly} onChange={setStanding} options={(["active", "read-only", "suspended"] as Standing[]).map((s) => ({ value: s, label: STANDING[s] }))} />
        </SettingRow>
        {standing !== "active" && <SettingRow title="Reason" description={standing === "read-only" ? "Shown to the company's people." : "Kept here, for developers."} htmlFor="standing-reason"><input id="standing-reason" value={reason} onChange={(e) => setReason(e.target.value)} disabled={readOnly} /></SettingRow>}
        {standing !== c.setStatus && <SettingRow title=""><Button tone={standing === "active" ? "primary" : "danger"} busy={status.isPending} onClick={() => status.mutate()}>Make it {STANDING[standing].toLowerCase()}</Button></SettingRow>}
        <Problem error={status.error} />
      </SettingsSection>

      <SettingsSection title="The company">
        <SettingRow title="Name" htmlFor="a-name"><input id="a-name" value={f.name} onChange={(e) => set("name", e.target.value)} disabled={readOnly} /></SettingRow>
        <SettingRow title="Kind" description={{ trial: "A company trying the app with its own data.", demo: "Made-up data, for showing the app; it can be reset.", production: "A company running on the app. Nothing can be reset or simulated." }[f.purpose]}>
          <Segmented<Purpose> label="Kind" choice value={f.purpose} disabled={readOnly} onChange={(p) => { set("purpose", p); if (p === "production") set("simulator", false); }} options={[{ value: "trial", label: "Trial" }, { value: "demo", label: "Demonstration" }, { value: "production", label: "Live" }]} />
        </SettingRow>
        {f.purpose === "trial" && <SettingRow title="Trial ends" description="After this day the company turns read-only, or whatever the platform's settings say." htmlFor="a-trial"><input id="a-trial" type="date" value={f.trialEnds} onChange={(e) => set("trialEnds", e.target.value)} disabled={readOnly} /></SettingRow>}
        <SettingRow title="Simulated driver phone" description="Staff can act as a driver's WhatsApp and drive a trip, labelled simulated. Never on a live company."><Switch label="Simulated driver phone" checked={f.simulator} disabled={readOnly || f.purpose === "production"} onChange={(v) => set("simulator", v)} /></SettingRow>
        <SettingRow title="Plan" description="Your own label for what the company pays for." htmlFor="a-plan"><input id="a-plan" value={f.plan} onChange={(e) => set("plan", e.target.value)} disabled={readOnly} placeholder="Trial, Basic, Pro…" /></SettingRow>
        <SettingRow title="Contact" description="Who to talk to about the account.">
          <div className="platform-stack">
            <input aria-label="Contact name" placeholder="Name" value={f.contactName} onChange={(e) => set("contactName", e.target.value)} disabled={readOnly} />
            <input aria-label="Contact e-mail" placeholder="E-mail" value={f.contactEmail} onChange={(e) => set("contactEmail", e.target.value)} disabled={readOnly} />
            <input aria-label="Contact phone" placeholder="Phone" value={f.contactPhone} onChange={(e) => set("contactPhone", e.target.value)} disabled={readOnly} />
          </div>
        </SettingRow>
        <SettingRow title="Notes" description="For developers only." htmlFor="a-notes"><textarea id="a-notes" rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} disabled={readOnly} /></SettingRow>
      </SettingsSection>

      <SettingsSection title="Limits" description="Past a limit the company can't add more; what it has stays. Leave a box empty for no limit. The platform itself is never held to them.">
        {(Object.keys(LIMIT_WORDS) as LimitKey[]).map((k) => (
          <SettingRow key={k} title={LIMIT_WORDS[k]} description={`Has ${{ users: c.counts.users, vehicles: c.counts.trucks, drivers: c.counts.drivers, branches: c.counts.branches }[k]} now.`} htmlFor={`l-${k}`}>
            <input id={`l-${k}`} type="number" min={0} className="platform-number" value={f.limits[k]} onChange={(e) => set("limits", { ...f.limits, [k]: e.target.value })} disabled={readOnly} placeholder="No limit" />
          </SettingRow>
        ))}
      </SettingsSection>

      <SettingsSection title="Areas it may use" description="An area not allowed is off for the company and its Owner can't switch it on. Its records are kept.">
        <SettingRow title="Every area"><Switch label="Every area" checked={f.everyArea} disabled={readOnly} onChange={(v) => set("everyArea", v)} /></SettingRow>
        {!f.everyArea && areas.map((a) => (
          <SettingRow key={a.key} title={a.name} description={a.state === "beta" ? "Early version." : undefined}>
            <Switch label={a.name} checked={f.allowed.includes(a.key)} disabled={readOnly} onChange={(on) => set("allowed", on ? [...f.allowed, a.key] : f.allowed.filter((k) => k !== a.key))} />
          </SettingRow>
        ))}
      </SettingsSection>

      <SettingsSection title="Shared by the platform" description="Services that run on your own keys, shared with this company. A connection of its own, if it has one, always comes first.">
        {(Object.keys(SHARED_WORDS) as SharedKey[]).map((k) => (
          <SettingRow key={k} title={SHARED_WORDS[k][0]} description={`${SHARED_WORDS[k][1]}${c.shared?.[k]?.platformHasIt === false ? " The platform's key isn't set on the server yet." : ""}`}>
            <Switch label={SHARED_WORDS[k][0]} checked={f.shared[k]} disabled={readOnly} onChange={(v) => set("shared", { ...f.shared, [k]: v })} />
          </SettingRow>
        ))}
      </SettingsSection>

      <SettingsSection title="Set by the platform" description="A part switched on here is shown to the company's people but only the platform can change it.">
        {(Object.keys(LOCK_WORDS) as LockKey[]).map((k) => (
          <SettingRow key={k} title={LOCK_WORDS[k][0]} description={LOCK_WORDS[k][1]}><Switch label={LOCK_WORDS[k][0]} checked={f.locks[k]} disabled={readOnly} onChange={(v) => set("locks", { ...f.locks, [k]: v })} /></SettingRow>
        ))}
      </SettingsSection>

      <SettingsSection title="Notice" description="Shown at the top of every screen of the company until you remove it.">
        <SettingRow title="Text" htmlFor="a-banner"><input id="a-banner" value={f.bannerText} maxLength={300} onChange={(e) => set("bannerText", e.target.value)} disabled={readOnly} placeholder="No notice" /></SettingRow>
        <SettingRow title="Kind"><Segmented<Banner["tone"]> label="Kind of notice" choice value={f.bannerTone} disabled={readOnly} onChange={(v) => set("bannerTone", v)} options={[{ value: "info", label: "Information" }, { value: "warning", label: "Warning" }]} /></SettingRow>
      </SettingsSection>
      <Problem error={save.error} />
      <SaveBar dirty={dirty && !readOnly} busy={save.isPending} onSave={() => save.mutate()} onDiscard={() => setF(initial)} />
    </div>
  );
}

/* People */

interface Person { id: string; name: string; email: string; phone: string | null; status: string; roles: { id: string; name: string }[]; lastLoginAt: string | null; locked: boolean; mustChangePassword: boolean }
interface Role { id: string; key: string; name: string; description: string | null; isSystem: boolean; status: string; permissions: { resource: string; actions: string[] }[]; version: number }
interface SessionRow { id: string; user: { name: string; email: string } | null; ip: string | null; userAgent: string | null; createdAt: string; lastUsedAt: string | null; open: boolean; revokedReason: string | null }

function People({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const people = useQuery({ queryKey: ["tenant-users", c.id], queryFn: () => call<Person[]>(`/tenants/${c.id}/users`) });
  const roles = useQuery({ queryKey: ["tenant-roles", c.id], queryFn: () => call<{ roles: Role[]; resources: string[] }>(`/tenants/${c.id}/roles`) });
  const sessions = useQuery({ queryKey: ["tenant-sessions", c.id], queryFn: () => call<SessionRow[]>(`/tenants/${c.id}/sessions`) });
  const reload = () => { void qc.invalidateQueries({ queryKey: ["tenant-users", c.id] }); void qc.invalidateQueries({ queryKey: ["tenant-sessions", c.id] }); void qc.invalidateQueries({ queryKey: ["tenant", c.id] }); };
  const [message, setMessage] = useState("");
  const act = useMutation({
    mutationFn: ({ user, path, body }: { user: Person; path: string; body?: Plain }) => call<{ company?: string; accessToken?: string; refreshToken?: string }>(`/tenants/${c.id}/users/${user.id}/${path}`, { method: "POST", body: body ?? {} }),
    onSuccess: (r, v) => {
      setMessage({ password: `New password set for ${v.user.email}; they choose their own at their next sign-in.`, unlock: `${v.user.email} can sign in again.`, "sign-out": `${v.user.email} is signed out everywhere.`, status: `${v.user.email} switched ${v.body?.status === "active" ? "on" : "off"}.`, roles: `Roles changed for ${v.user.email}.` }[v.path] ?? "Done.");
      setEditing(null); setPassword(""); reload();
    },
  });
  const [editing, setEditing] = useState<{ user: Person; what: "password" | "roles" } | null>(null);
  const [openingAs, setOpeningAs] = useState<Person | null>(null);
  const [password, setPassword] = useState("");
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [n, setN] = useState({ name: "", email: "", password: "", roleIds: [] as string[] });
  const add = useMutation({ mutationFn: () => call(`/tenants/${c.id}/users`, { method: "POST", body: { name: n.name.trim(), email: n.email.trim(), roleIds: n.roleIds, ...(n.password ? { password: n.password } : {}) } }), onSuccess: () => { setAdding(false); setN({ name: "", email: "", password: "", roleIds: [] }); setMessage("Added. Without a password, they get an invitation by e-mail."); reload(); } });
  const activeRoles = (roles.data?.roles ?? []).filter((r) => r.status === "active");
  return (
    <div className="platform-page">
      <div className="platform-actions">{may(dev, "admin") && <Button tone="primary" onClick={() => setAdding(true)}>Add a person</Button>}</div>
      {message && <Note>{message}</Note>}
      <Problem error={act.error ?? people.error} />
      {openingAs && <OpenSupport c={c} dev={dev} person={openingAs} onClose={() => setOpeningAs(null)} onOpened={setMessage} />}
      {!people.data?.length ? <Empty title="Nobody yet" /> : (
        <PlatformTable>
            <thead><tr><th>Name</th><th>E-mail</th><th>Roles</th><th>Standing</th><th>Last sign-in</th><th /></tr></thead>
            <tbody>
              {people.data.map((u) => (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong></td>
                  <td className="mono">{u.email}</td>
                  <td>{u.roles.map((r) => r.name).join(", ")}</td>
                  <td>{u.status === "active" ? (u.locked ? <Status tone="bad">Locked</Status> : <Status tone="ok">Active</Status>) : <Status tone="mute">Switched off</Status>}{u.mustChangePassword ? <span className="muted"> · new password due</span> : null}</td>
                  <td>{when(u.lastLoginAt)}</td>
                  <td className="right platform-row-actions">
                    {may(dev, "support") && u.status === "active" && <Button size="sm" disabled={c.status === "suspended"} onClick={() => setOpeningAs(u)}>Open as</Button>}
                    {may(dev, "support") && <Button size="sm" onClick={() => setEditing({ user: u, what: "password" })}>Set password</Button>}
                    {may(dev, "support") && u.locked && <Button size="sm" onClick={() => act.mutate({ user: u, path: "unlock" })}>Unlock</Button>}
                    {may(dev, "support") && <Button size="sm" onClick={() => act.mutate({ user: u, path: "sign-out" })}>Sign out</Button>}
                    {may(dev, "admin") && <Button size="sm" onClick={() => { setRoleIds(u.roles.map((r) => r.id)); setEditing({ user: u, what: "roles" }); }}>Roles</Button>}
                    {may(dev, "admin") && <Button size="sm" tone={u.status === "active" ? "danger" : "secondary"} onClick={() => act.mutate({ user: u, path: "status", body: { status: u.status === "active" ? "disabled" : "active" } })}>{u.status === "active" ? "Switch off" : "Switch on"}</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
        </PlatformTable>
      )}
      <h3>Sign-ins</h3>
      <p className="muted">The last seven days: who signed in, from where, and whether the session is still open.</p>
      {!sessions.data?.length ? <Empty title="No sign-ins in the last seven days" /> : (
        <PlatformTable>
            <thead><tr><th>Person</th><th>Signed in</th><th>Last used</th><th>From</th><th>Device</th><th>Open</th></tr></thead>
            <tbody>{sessions.data.map((s) => (
              <tr key={s.id}><td>{s.user ? s.user.email : "—"}</td><td>{when(s.createdAt)}</td><td>{when(s.lastUsedAt)}</td><td className="mono">{s.ip ?? "—"}</td><td className="platform-cut">{s.userAgent ?? "—"}</td><td>{s.open ? "Yes" : `No${s.revokedReason ? `: ${s.revokedReason}` : ""}`}</td></tr>
            ))}</tbody>
        </PlatformTable>
      )}
      <Modal open={editing?.what === "password"} title={`New password for ${editing?.user.email ?? ""}`} onClose={() => setEditing(null)}
        footer={<><Button onClick={() => setEditing(null)}>Cancel</Button><Button tone="primary" busy={act.isPending} disabled={password.length < 8} onClick={() => editing && act.mutate({ user: editing.user, path: "password", body: { password } })}>Set password</Button></>}>
        <Field label="Password" hint="At least 8 characters, with a letter and a digit. They are signed out everywhere and choose their own at the next sign-in."><input value={password} onChange={(e) => setPassword(e.target.value)} className="mono" /></Field>
        <Problem error={act.error} />
      </Modal>
      <Modal open={editing?.what === "roles"} title={`Roles of ${editing?.user.email ?? ""}`} onClose={() => setEditing(null)}
        footer={<><Button onClick={() => setEditing(null)}>Cancel</Button><Button tone="primary" busy={act.isPending} disabled={!roleIds.length} onClick={() => editing && act.mutate({ user: editing.user, path: "roles", body: { roleIds } })}>Save roles</Button></>}>
        {activeRoles.map((r) => <SettingRow key={r.id} title={r.name} description={r.description ?? undefined}><Switch label={r.name} checked={roleIds.includes(r.id)} onChange={(on) => setRoleIds(on ? [...roleIds, r.id] : roleIds.filter((x) => x !== r.id))} /></SettingRow>)}
        <Problem error={act.error} />
      </Modal>
      <Modal open={adding} title={`Add a person to ${c.name}`} onClose={() => setAdding(false)}
        footer={<><Button onClick={() => setAdding(false)}>Cancel</Button><Button tone="primary" busy={add.isPending} disabled={!n.name.trim() || !n.email.trim() || !n.roleIds.length} onClick={() => add.mutate()}>Add</Button></>}>
        <Field label="Name"><input value={n.name} onChange={(e) => setN({ ...n, name: e.target.value })} /></Field>
        <Field label="E-mail"><input type="email" value={n.email} onChange={(e) => setN({ ...n, email: e.target.value })} /></Field>
        <Field label="First password" hint="Leave it empty to send an invitation by e-mail instead."><input value={n.password} onChange={(e) => setN({ ...n, password: e.target.value })} className="mono" /></Field>
        {activeRoles.map((r) => <SettingRow key={r.id} title={r.name}><Switch label={r.name} checked={n.roleIds.includes(r.id)} onChange={(on) => setN({ ...n, roleIds: on ? [...n.roleIds, r.id] : n.roleIds.filter((x) => x !== r.id) })} /></SettingRow>)}
        <Problem error={add.error} />
      </Modal>
    </div>
  );
}

/* Roles */

const ACTIONS = ["read", "create", "update", "archive", "delete", "sensitive"] as const;

function Roles({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ["tenant-roles", c.id], queryFn: () => call<{ roles: Role[]; resources: string[] }>(`/tenants/${c.id}/roles`) });
  const [chosen, setChosen] = useState<string | null>(null);
  const role = data.data?.roles.find((r) => r.id === chosen) ?? data.data?.roles[0];
  const [grid, setGrid] = useState<Record<string, string[]>>({});
  useEffect(() => { if (role) setGrid(Object.fromEntries(role.permissions.map((p) => [p.resource, p.actions]))); }, [role?.id, role?.version]);
  const readOnly = !may(dev, "admin") || !role || role.isSystem;
  const initial = role ? JSON.stringify(Object.fromEntries(role.permissions.map((p) => [p.resource, p.actions]))) : "{}";
  const permissions = () => Object.entries(grid).filter(([, a]) => a.length).map(([resource, actions]) => ({ resource, actions }));
  const save = useMutation({ mutationFn: () => call(`/tenants/${c.id}/roles/${role!.id}`, { method: "PUT", body: { version: role!.version, permissions: permissions() } }), onSuccess: () => qc.invalidateQueries({ queryKey: ["tenant-roles", c.id] }) });
  const [adding, setAdding] = useState(false);
  const [nr, setNr] = useState({ key: "", name: "", description: "" });
  const add = useMutation({ mutationFn: () => call<{ id: string }>(`/tenants/${c.id}/roles`, { method: "POST", body: { key: nr.key, name: nr.name, ...(nr.description ? { description: nr.description } : {}), permissions: [] } }), onSuccess: (r) => { setAdding(false); setChosen(r.id); void qc.invalidateQueries({ queryKey: ["tenant-roles", c.id] }); } });
  const has = (res: string, a: string) => (grid[res] ?? []).includes(a) || (grid[res] ?? []).includes("*");
  const toggle = (res: string, a: string, on: boolean) => setGrid((g) => {
    const cur = (g[res] ?? []).includes("*") ? [...ACTIONS] : g[res] ?? [];
    return { ...g, [res]: on ? [...new Set([...cur, a])] : cur.filter((x) => x !== a) };
  });
  if (data.isLoading) return <p className="muted">Loading…</p>;
  return (
    <div className="platform-page">
      <div className="platform-actions">{may(dev, "admin") && <Button tone="primary" onClick={() => setAdding(true)}>New role</Button>}</div>
      <div className="platform-sections">
        <nav aria-label="Roles">
          {(data.data?.roles ?? []).map((r) => <button key={r.id} type="button" className={role?.id === r.id ? "is-on" : ""} onClick={() => setChosen(r.id)}>{r.name}{r.isSystem ? " (built in)" : ""}</button>)}
        </nav>
        {role && (
          <div>
            <h3>{role.name}</h3>
            <p className="muted">{role.isSystem ? "A built-in role: it is the same in every company and can't be changed. Make a new role to give other permissions." : role.description ?? "What people with this role may do, for each kind of record."}</p>
            <div className="card platform-table">
              <table className="table">
                <thead><tr><th>Records</th>{ACTIONS.map((a) => <th key={a}>{a[0]!.toUpperCase() + a.slice(1)}</th>)}</tr></thead>
                <tbody>
                  {(data.data?.resources ?? []).filter((r) => r !== "*").map((res) => (
                    <tr key={res}>
                      <td className="mono">{res}</td>
                      {ACTIONS.map((a) => <td key={a}><input type="checkbox" aria-label={`${res}: ${a}`} checked={has(res, a) || has("*", a)} disabled={readOnly || has("*", a)} onChange={(e) => toggle(res, a, e.target.checked)} /></td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Problem error={save.error} />
            <SaveBar dirty={!readOnly && JSON.stringify(Object.fromEntries(Object.entries(grid).filter(([, a]) => a.length))) !== initial} busy={save.isPending} onSave={() => save.mutate()} onDiscard={() => setGrid(JSON.parse(initial))} />
          </div>
        )}
      </div>
      <Modal open={adding} title="New role" onClose={() => setAdding(false)}
        footer={<><Button onClick={() => setAdding(false)}>Cancel</Button><Button tone="primary" busy={add.isPending} disabled={!nr.key || !nr.name.trim()} onClick={() => add.mutate()}>Make the role</Button></>}>
        <Field label="Name"><input value={nr.name} onChange={(e) => setNr({ ...nr, name: e.target.value, key: nr.key || "" })} /></Field>
        <Field label="Key" hint="Lowercase letters, digits and dashes; it can't change later."><input className="mono" value={nr.key} onChange={(e) => setNr({ ...nr, key: e.target.value.toLowerCase() })} /></Field>
        <Field label="Description"><input value={nr.description} onChange={(e) => setNr({ ...nr, description: e.target.value })} /></Field>
        <Problem error={add.error} />
      </Modal>
    </div>
  );
}

/* Connections */

interface ConnectionRow extends SecretConnection { code: string; kind: string; provider: string; enabled: boolean; status: string; lastTest: { ok?: boolean; at?: string; message?: string } | null; lastError: string | null; lastUsedAt: string | null }
interface KindStatus { kind: string; label?: string; name?: string; active?: { provider: string } | null; [k: string]: unknown }

function Connections({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const key = ["tenant-connections", c.id];
  const data = useQuery({ queryKey: key, queryFn: () => call<{ connections: ConnectionRow[]; kinds: KindStatus[]; rules: Record<string, { providers?: string[]; locked?: boolean }>; saved: SavedSecret[]; vault: Vault }>(`/tenants/${c.id}/connections`) });
  const [message, setMessage] = useState("");
  const test = useMutation({ mutationFn: (row: ConnectionRow) => call<{ ok: boolean; message?: string }>(`/tenants/${c.id}/connections/${row.id}/test`, { method: "POST", body: {} }), onSuccess: (r, row) => { setMessage(`${row.name}: ${r.ok ? "works" : "failed"}${r.message ? `, ${r.message}` : ""}`); void qc.invalidateQueries({ queryKey: key }); } });
  const switching = useMutation({ mutationFn: (row: ConnectionRow) => call(`/tenants/${c.id}/connections/${row.id}/enabled`, { method: "POST", body: { enabled: !row.enabled } }), onSuccess: () => qc.invalidateQueries({ queryKey: key }) });
  const kinds = [...new Set([...(data.data?.kinds ?? []).map((k) => k.kind), ...Object.keys(data.data?.rules ?? {})])];
  const initialRules = JSON.stringify(data.data?.rules ?? {});
  const [rules, setRules] = useState<Record<string, { providers?: string[]; locked?: boolean }>>({});
  useEffect(() => setRules(JSON.parse(initialRules)), [initialRules]);
  const saveRules = useMutation({ mutationFn: () => call(`/tenants/${c.id}/connection-rules`, { method: "PUT", body: rules }), onSuccess: () => qc.invalidateQueries({ queryKey: key }) });
  const readOnly = !may(dev, "admin");
  if (data.isLoading) return <p className="muted">Loading…</p>;
  return (
    <div className="platform-page">
      {message && <Note>{message}</Note>}
      <Problem error={data.error ?? test.error ?? switching.error} />
      {!data.data?.connections.length ? <Empty title="No connections yet: it sends e-mail and messages the simulated way" /> : (
        <PlatformTable>
            <thead><tr><th>Connection</th><th>Kind</th><th>Provider</th><th>On</th><th>Secrets</th><th>Last test</th><th>Last used</th><th /></tr></thead>
            <tbody>{data.data.connections.map((row) => (
              <tr key={row.id}>
                <td><strong>{row.name}</strong> <span className="mono muted">{row.code}</span></td>
                <td>{row.kind}</td><td>{row.provider}</td>
                <td><Switch label={`${row.name} on`} checked={row.enabled} disabled={readOnly || switching.isPending} onChange={() => switching.mutate(row)} /></td>
                <td>{row.secrets.length ? row.secrets.map((s) => <span key={s} className="platform-secret">{row.secretLabels?.[s] ?? s}: {row.secretsSet[s] ? (data.data?.saved.some((v) => v.connectionId === row.id && v.key === s && v.usable) ? "saved here" : "server setting") : <strong>missing</strong>}</span>) : "None needed"}</td>
                <td>{row.lastTest ? `${row.lastTest.ok ? "Worked" : "Failed"} ${when(row.lastTest.at ?? null)}` : "Never"}{row.lastError ? <div className="signin-error">{row.lastError}</div> : null}</td>
                <td>{when(row.lastUsedAt)}</td>
                <td className="right">{may(dev, "support") && <Button size="sm" busy={test.isPending && test.variables?.id === row.id} onClick={() => test.mutate(row)}>Test</Button>}</td>
              </tr>
            ))}</tbody>
        </PlatformTable>
      )}
      {data.data && <ConnectionSecrets c={c} dev={dev} connections={data.data.connections} saved={data.data.saved ?? []} vault={data.data.vault ?? { ready: false, message: "" }} queryKey={key} />}
      <SettingsSection title="What the company may use" description="For each kind, the providers its Owner may choose (empty: any), and whether the kind is locked so only the platform changes it.">
        {kinds.map((k) => (
          <SettingRow key={k} title={k}>
            <div className="platform-stack">
              <input aria-label={`${k} providers`} placeholder="Any provider" value={(rules[k]?.providers ?? []).join(", ")} disabled={readOnly}
                onChange={(e) => setRules({ ...rules, [k]: { ...rules[k], providers: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) } })} />
              <label className="platform-check"><input type="checkbox" checked={!!rules[k]?.locked} disabled={readOnly} onChange={(e) => setRules({ ...rules, [k]: { ...rules[k], locked: e.target.checked } })} /> Locked</label>
            </div>
          </SettingRow>
        ))}
      </SettingsSection>
      <Problem error={saveRules.error} />
      <SaveBar dirty={!readOnly && JSON.stringify(rules) !== initialRules} busy={saveRules.isPending} onSave={() => saveRules.mutate()} onDiscard={() => setRules(JSON.parse(initialRules))} />
    </div>
  );
}

/* Records and activity */

interface AuditRow { id?: string; _id?: string; at: string; entity: string; action: string; summary?: string; actor?: { name?: string; email?: string } | null; actorName?: string }

function Records({ c }: { c: Company; dev: Developer }) {
  const counts = useQuery({ queryKey: ["tenant-records", c.id], queryFn: () => call<{ name: string; collection: string; count: number }[]>(`/tenants/${c.id}/records`) });
  const [page, setPage] = useState(1);
  const activity = useQuery({ queryKey: ["tenant-activity", c.id, page], queryFn: () => call<AuditRow[] | { items: AuditRow[] }>(`/tenants/${c.id}/activity?page=${page}&limit=50`) });
  const rows = Array.isArray(activity.data) ? activity.data : activity.data?.items ?? [];
  const total = (counts.data ?? []).reduce((n, r) => n + r.count, 0);
  return (
    <div className="platform-page">
      <h3>Activity</h3>
      <p className="muted">What people in the company did, newest first.</p>
      <Problem error={activity.error} />
      {!rows.length ? <Empty title="Nothing recorded yet" /> : (
        <PlatformTable>
            <thead><tr><th>When</th><th>Who</th><th>Record</th><th>What</th><th>Summary</th></tr></thead>
            <tbody>{rows.map((r, i) => <tr key={r.id ?? r._id ?? i}><td>{when(r.at)}</td><td>{r.actor?.email ?? r.actor?.name ?? r.actorName ?? "—"}</td><td>{r.entity}</td><td>{r.action}</td><td className="platform-cut">{r.summary ?? ""}</td></tr>)}</tbody>
        </PlatformTable>
      )}
      <div className="platform-actions">
        <Button size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Newer</Button>
        <Button size="sm" disabled={rows.length < 50} onClick={() => setPage(page + 1)}>Older</Button>
      </div>
      <h3>Records</h3>
      <p className="muted">{total.toLocaleString("en-GB")} records in all, by kind.</p>
      <PlatformTable>
          <thead><tr><th>Kind</th><th>Collection</th><th className="right">Records</th></tr></thead>
          <tbody>{(counts.data ?? []).map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{r.collection}</td><td className="right">{r.count.toLocaleString("en-GB")}</td></tr>)}</tbody>
      </PlatformTable>
    </div>
  );
}

/* Jobs */

function Jobs({ c, dev }: { c: Company; dev: Developer }) {
  const jobs = useQuery({ queryKey: ["platform-jobs"], queryFn: () => call<{ key: string; name: string }[]>("/jobs") });
  const [results, setResults] = useState<Record<string, string>>({});
  const run = useMutation({
    mutationFn: (key: string) => call<{ result: unknown; ms: number }>(`/tenants/${c.id}/jobs/${key}`, { method: "POST" }),
    onSuccess: (r, key) => setResults((x) => ({ ...x, [key]: `Done in ${r.ms} ms${typeof r.result === "number" ? `: ${r.result} handled` : ""}.` })),
    onError: (e, key) => setResults((x) => ({ ...x, [key]: errorText(e) })),
  });
  return (
    <div className="platform-page">
      <SettingsSection title="Jobs" description="What runs on a timer for every company, run now for this one. Useful after changing a setting, or to check a connection end to end.">
        {(jobs.data ?? []).map((j) => (
          <SettingRow key={j.key} title={j.name} description={results[j.key]}>
            <Button disabled={!may(dev, "support") || c.status !== "active"} busy={run.isPending && run.variables === j.key} onClick={() => run.mutate(j.key)}>Run now</Button>
          </SettingRow>
        ))}
      </SettingsSection>
      {c.status !== "active" && <p className="muted">Jobs run only while the company is active.</p>}
    </div>
  );
}

/* Database and deleting */

function Database({ c, dev, onGone }: { c: Company; dev: Developer; onGone: () => void }) {
  const refresh = useRefresh(c);
  const [target, setTarget] = useState(c.database ? "" : `company_${c.slug.replace(/-/g, "_")}`);
  const [asking, setAsking] = useState<"" | "move" | "delete">("");
  const [confirm, setConfirm] = useState("");
  const move = useMutation({ mutationFn: (to: string | null) => call<{ from: string; to: string; moved: { collection: string; count: number }[] }>(`/tenants/${c.id}/database`, { method: "POST", body: { database: to } }), onSuccess: () => { setAsking(""); refresh(); } });
  const remove = useMutation({ mutationFn: () => call(`/tenants/${c.id}/delete`, { method: "POST", body: { confirm } }), onSuccess: () => { refresh(); onGone(); } });
  const toShared = !!c.database;
  return (
    <div className="platform-page">
      <SettingsSection title="Where its records are" description="Every company shares one database unless you give it one of its own on the same cluster: for a customer who wants its data apart, or a big one. Moving closes the company for the minute it takes, copies and counts every record, and only then removes them from where they were.">
        <SettingRow title="Now">{c.database ? <>Its own database, <span className="mono">{c.database}</span></> : "The shared database"}</SettingRow>
        {!toShared && <SettingRow title="Its own database" description="Letters, digits, dashes or underscores." htmlFor="db-name"><input id="db-name" className="mono" value={target} onChange={(e) => setTarget(e.target.value)} disabled={!may(dev, "owner")} /></SettingRow>}
        <SettingRow title="">
          <Button tone="primary" disabled={!may(dev, "owner") || (!toShared && !target.trim())} onClick={() => setAsking("move")}>{toShared ? "Move back to the shared database" : "Move to its own database"}</Button>
        </SettingRow>
        {!may(dev, "owner") && <p className="muted">Only a platform owner can move a company's records.</p>}
        {move.data && <Note>Moved {move.data.moved.reduce((n, m) => n + m.count, 0)} records from {move.data.from} to {move.data.to}.</Note>}
        <Problem error={move.error} />
      </SettingsSection>
      {!c.isDefault && (
        <SettingsSection title="Delete the company" description="The company and every one of its records go for good. Suspend it first, so nobody is working in it.">
          <SettingRow title=""><Button tone="danger" disabled={!may(dev, "admin") || c.status !== "suspended"} onClick={() => setAsking("delete")}>Delete {c.name}</Button></SettingRow>
          {c.status !== "suspended" && <p className="muted">Suspend it in Plan and access first.</p>}
        </SettingsSection>
      )}
      <Modal open={asking === "move"} title={toShared ? "Move back to the shared database?" : `Move to ${target}?`} onClose={() => setAsking("")}
        footer={<><Button onClick={() => setAsking("")}>Cancel</Button><Button tone="primary" busy={move.isPending} onClick={() => move.mutate(toShared ? null : target.trim())}>Move the records</Button></>}>
        <p>{c.name} is closed while its records move, usually under a minute. People already signed in carry on afterwards.</p>
        <Problem error={move.error} />
      </Modal>
      <Modal open={asking === "delete"} title={`Delete ${c.name}?`} onClose={() => setAsking("")}
        footer={<><Button onClick={() => setAsking("")}>Cancel</Button><Button tone="danger" busy={remove.isPending} disabled={confirm.trim() !== c.slug} onClick={() => remove.mutate()}>Delete for good</Button></>}>
        <p>The company and every one of its records are deleted. This can't be undone.</p>
        <Field label={`Type ${c.slug} to confirm`}><input value={confirm} onChange={(e) => setConfirm(e.target.value)} className="mono" /></Field>
        <Problem error={remove.error} />
      </Modal>
    </div>
  );
}
