import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowRight, Check, ChevronLeft, ChevronRight, Download, ExternalLink, FileJson, FileSpreadsheet } from "lucide-react";
import { api, authorizedFetch } from "../api/client";
import type { Rec } from "../api/adapter";
import type { Me } from "../api/session";
import { CompanyData } from "../companyData/CompanyData";
import { ownCompany } from "../companyData/source";
import { DUE_SOON, NUMBERS } from "../masters/CompanyPanel";
import { Button, Empty, Field, SettingRow, SettingsSection, Status } from "../ui/kit";
import { CopyButton, SetUpProvider, saveBlob, toBase64, useCheck, useSetUp, withValue, type Attachment, type Finish, type KitInfo, type Problem, type SetUpContext } from "./context";
import { AreasStep, BrandStep, CompanyStep, RegionStep, StartStep, firstFile } from "./StepsCompany";
import { DeployGuide } from "./StepGuide";
import { MastersStep } from "./StepMasters";
import { PeopleStep, WorkStep } from "./StepsWork";
import { ConnectionsStep, DataStep, ResultList, WhereStep, useSummaries, type Result } from "./StepsLive";
import "./setup.css";

/**
 * "Set up a company" (#96): one full-page guided set-up. It writes one company file, the same one the server
 * applies on start, and ends by setting up this copy or, where the server makes packages, by downloading the one that
 * deploys it elsewhere. A company made from the platform opens here at its Owner's first sign-in; it runs here already,
 * so it is never asked about servers. The draft is kept on the server as it's written, so a reload or another computer
 * loses nothing.
 */

const STEPS = [
  { key: "start", title: "Start", heading: "What are you setting up?", text: "A demonstration and a real company go through the same steps. This choice sets sensible defaults for them." },
  { key: "company", title: "Company", heading: "The company", text: "How it appears on trip sheets, statements, invoices and messages." },
  { key: "region", title: "Region", heading: "Where it works", text: "Its currency, clock, and how it writes dates and numbers, on every screen, document and message." },
  { key: "brand", title: "Brand", heading: "How it looks", text: "The name, colour and logo people see, from the sign-in page to the driver's phone." },
  { key: "areas", title: "Areas", heading: "What it uses", text: "The parts of the app this company needs. Everything else stays out of the way." },
  { key: "masters", title: "Masters", heading: "Its masters", text: "The records this company keeps, and the fields on each. Shape them to fit, or leave them as they are." },
  { key: "work", title: "How it works", heading: "How it works", text: "The company's own words and rules. Every default is shown, and only what you change is kept." },
  { key: "people", title: "People", heading: "Who works here", text: "The owner, the staff at the desks, and what each may do." },
  { key: "connections", title: "Connections", heading: "Outside services", text: "E-mail, WhatsApp, SMS, file storage and the rest. Choose a method for each, or leave it simulated for now." },
  { key: "data", title: "Data", heading: "What it starts with", text: "The usual lists every transport company has, the company's own spreadsheets, or a made-up operation to look around in." },
  { key: "where", title: "Where it runs", heading: "Where it runs", text: "Right here, or a package to deploy somewhere else." },
  { key: "guide", title: "Deploy guide", heading: "How to deploy it", text: "What you'll need, and every step, with this company's own values already in the commands.", packageOnly: true },
  { key: "review", title: "Review", heading: "Review", text: "Everything you've chosen. Go back to anything that isn't right." },
] as const satisfies readonly { key: string; title: string; heading: string; text: string; packageOnly?: boolean }[];
type StepKey = (typeof STEPS)[number]["key"];
/** The steps for how it will finish: where it runs is asked only where packages are made, and the deploy guide is only for a package. */
const stepsFor = (finish: Finish, info: KitInfo) => STEPS.filter((s) => (s.key !== "where" || info.packages) && (finish === "package" || !("packageOnly" in s)));
/** A copy that can't be a demonstration has no choice to make on the first step, so it opens on the two answers it needs. */
const headOf = (s: (typeof STEPS)[number], info: KitInfo) => {
  if (s.key !== "start" || info.purpose === "demo") return s;
  const name = String(info.file.company?.tradingName || info.file.company?.legalName || "your company");
  return { ...s, heading: `Set up ${name}`, text: "Only what's on this page is needed. Every other step already holds what most transport companies choose, and all of it can be changed later." };
};

/** Which step a part of the company file belongs to. */
const STEP_OF: Record<string, StepKey> = {
  purpose: "start", company: "company", regional: "region", brand: "brand", watermark: "brand", areas: "areas",
  masters: "masters", operations: "work", maintenance: "work", workspace: "work", owner: "people", staff: "people", roles: "people", selfSignUp: "people",
  connections: "connections", data: "data", deploy: "where",
};
const stepOf = (path: string) => STEP_OF[path.split(".")[0]!] ?? "review";

/** Problems in words for the person, in place of the validator's. */
const PLAIN: Record<string, string> = {
  "company.legalName": "The company's legal name is needed.",
  "company.key": "A short name is needed: 3–30 lowercase letters, digits or hyphens, starting with a letter.",
  "owner.email": "The owner's e-mail is needed, like name@company.com.",
  "company.email": "That doesn't look like an e-mail address.",
  "company.phone": "Use the international format: + and the country code first.",
  "company.website": "A full address, starting with https://.",
  "brand.accent": "A colour like #1d4d3f.",
  "regional.style.phoneCountryCode": "A plus and the country's number, like +260.",
  "watermark.text": "Type the text, or choose None.",
};
const PLAIN_PERSON: Record<string, string> = { email: "An e-mail address is needed, like name@company.com.", phone: "Use the international format, like +260 97 123 4567." };
/** A number out of range, said with its name and what it may be. */
const numberWords = (path: string) => {
  const key = /^(?:operations|maintenance)\.(\w+)$/.exec(path)?.[1];
  const n = [...NUMBERS, ...DUE_SOON].find((x) => x.key === key);
  return n && `${n.title}: use a number from ${n.min.toLocaleString()} to ${n.max.toLocaleString()}, or leave it empty for the usual ${n.fallback.toLocaleString()}.`;
};
const plainProblem = (p: Problem): Problem => ({
  path: p.path,
  message: PLAIN[p.path] ?? numberWords(p.path) ?? PLAIN_PERSON[/^staff\.\d+\.(\w+)$/.exec(p.path)?.[1] ?? ""] ?? (/^(Invalid input|Too small|Invalid string|Required$)/.test(p.message) ? "This needs a value." : p.message),
});

const hashStep = () => {
  const key = location.hash.replace(/^#set-up\/?/, "");
  return STEPS.some((s) => s.key === key) ? (key as StepKey) : undefined;
};

export function SetUp({ me, onLeave }: { me: Me; onLeave: () => void }) {
  const info = useQuery({ queryKey: ["setup-kit"], queryFn: () => api<KitInfo>("/setup-kit"), staleTime: Infinity });
  const draft = useQuery({ queryKey: ["setup-draft"], queryFn: () => api<{ draft: Rec | null; attachments: Attachment[] }>("/setup-kit/draft"), staleTime: Infinity });
  const status = useQuery({ queryKey: ["setup-status"], queryFn: () => api<{ hasCompany: boolean; applied: boolean; finished: boolean }>("/setup-kit/status"), staleTime: 0 });
  const failed = [info, draft, status].filter((q) => q.error && !q.data);
  if (failed.length) return (
    <div className="su-wait">
      <Empty title="Could not open the set-up">{(failed[0]!.error as Error).message}</Empty>
      <span className="su-actions"><Button onClick={onLeave}>Back to the app</Button><Button tone="primary" busy={failed.some((q) => q.isFetching)} onClick={() => failed.forEach((q) => void q.refetch())}>Try again</Button></span>
    </div>
  );
  if (!info.data || !draft.data || !status.data) return <div className="su-wait"><span className="spinner" aria-hidden /> Opening the set-up…</div>;
  return <Wizard me={me} info={info.data} saved={draft.data} hasCompany={status.data.hasCompany} onLeave={onLeave} />;
}

function Wizard({ me, info, saved, hasCompany, onLeave }: { me: Me; info: KitInfo; saved: { draft: Rec | null; attachments: Attachment[] }; hasCompany: boolean; onLeave: () => void }) {
  const client = useQueryClient();
  const [file, setFile] = useState<Rec>(() => saved.draft?.file as Rec ?? firstFile(info, me, hasCompany));
  const [attachments, setAttachments] = useState<Attachment[]>(saved.draft ? saved.attachments : info.attachments);
  const [step, setStep] = useState<StepKey>(() => hashStep() ?? (saved.draft?.step as StepKey | undefined) ?? "start");
  const [visited, setVisited] = useState<Set<string>>(() => new Set((saved.draft?.visited as string[] | undefined) ?? []));
  const [finish, setFinish] = useState<Finish>(info.packages ? (saved.draft?.finish as Finish | undefined) ?? "here" : "here");
  const checked = useCheck(file, finish, attachments);
  const problems = useMemo(() => checked.problems.map(plainProblem), [checked.problems]);
  const check = checked.check;
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [leaving, setLeaving] = useState<"" | "busy" | "failed">("");
  const [saveState, setSaveState] = useState<"new" | "saved" | "saving" | "failed">(saved.draft ? "saved" : "new");
  const heading = useRef<HTMLHeadingElement>(null);

  const latest = useRef({ file, step, visited, finish });
  latest.current = { file, step, visited, finish };
  /* The address follows the step, so back, forward and reload work. */
  useEffect(() => {
    // Back and forward leave a step as much as its buttons do, so what's wrong on it shows from then on.
    const onHash = () => { const s = hashStep(); if (!s || s === latest.current.step) return; setVisited((v) => new Set(v).add(latest.current.step)); setStep(s); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const go = useCallback((next: string) => {
    setVisited((v) => new Set(v).add(step));
    location.hash = `#set-up/${next}`;
    setStep(next as StepKey);
    window.scrollTo({ top: 0 });
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
  }, [step]);
  useEffect(() => { if (hashStep() !== step) history.replaceState(null, "", `#set-up/${step}`); }, [step]);

  /*
   * The draft saves itself shortly after each change: one save at a time and always the latest answers, so on a slow
   * network an older save can't land on top of a newer one. One that fails is tried again until it goes through.
   */
  const first = useRef(true);
  const unsaved = useRef(!saved.draft);
  const running = useRef<Promise<boolean> | null>(null);
  const saveNow = useCallback(async (): Promise<boolean> => {
    while (running.current) await running.current;
    if (!unsaved.current) return true;
    const cur = latest.current;
    unsaved.current = false;
    setSaveState("saving");
    running.current = api("/setup-kit/draft", { method: "PUT", body: { file: cur.file, step: cur.step, visited: [...cur.visited], finish: cur.finish } }).then(() => true, () => false);
    const ok = await running.current;
    running.current = null;
    if (!ok) unsaved.current = true;
    setSaveState(!ok ? "failed" : unsaved.current ? "saving" : "saved");
    return ok;
  }, []);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    unsaved.current = true;
    setSaveState((s) => (s === "failed" ? s : "saving"));
    const t = setTimeout(() => void saveNow(), 600);
    return () => clearTimeout(t);
  }, [file, step, visited, finish, saveNow]);
  useEffect(() => {
    if (saveState !== "failed") return;
    const again = () => void saveNow();
    const t = setInterval(again, 8_000);
    window.addEventListener("online", again);
    return () => { clearInterval(t); window.removeEventListener("online", again); };
  }, [saveState, saveNow]);
  // Closing the tab on answers that haven't reached the server asks first.
  useEffect(() => {
    if (saveState === "saved" || saveState === "new") return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [saveState]);

  const sendFile = useCallback(async (path: string, read: () => Promise<string>) => {
    setFileErrors(({ [path]: _was, ...rest }) => rest);
    try {
      const data = await read();
      await api("/setup-kit/draft/file", { method: "PUT", body: { path, data } });
      // Shown as attached only once the server has it (#310).
      setAttachments((list) => [...list.filter((a) => a.path !== path), { path, data }]);
      return true;
    } catch (e) {
      setFileErrors((was) => ({ ...was, [path]: `It couldn't be sent, so it isn't attached. ${(e as Error).message}` }));
      return false;
    }
  }, []);
  const putFile = useCallback((path: string, chosen: Blob) => sendFile(path, () => toBase64(chosen)), [sendFile]);
  const removeFile = useCallback((path: string) => {
    setAttachments((list) => list.filter((a) => a.path !== path));
    // A file nothing names is never used, so one left behind does no harm.
    void api("/setup-kit/draft/file/remove", { method: "POST", body: { path } }).catch(() => undefined);
  }, []);

  const startFrom = useCallback((next: Rec, files: Attachment[] = []) => {
    for (const a of attachments) if (!files.some((f) => f.path === a.path)) removeFile(a.path);
    setFile(next);
    for (const f of files) void sendFile(f.path, async () => f.data);
  }, [attachments, removeFile, sendFile]);
  // The logos the company already has go with a new draft too: setting up reads its files from there.
  const copied = useRef(false);
  useEffect(() => {
    if (saved.draft || copied.current) return;
    copied.current = true;
    for (const f of info.attachments) void sendFile(f.path, async () => f.data);
  }, [saved.draft, info.attachments, sendFile]);

  /** Shown only for a step already left, so a new page doesn't open full of complaints. */
  const err = useCallback((path: string, exact?: boolean) => {
    const owner = stepOf(path);
    if (!visited.has(owner) && step !== "review") return undefined;
    const mine = problems.filter((p) => p.path === path || (!exact && p.path.startsWith(`${path}.`))).map((p) => p.message);
    return [...new Set(mine)].join(" ") || undefined;
  }, [problems, visited, step]);

  const ctx: SetUpContext = useMemo(() => ({
    file, info, me, attachments, putFile, fileErrors, removeFile, err, check, problems, finish, setFinish, go,
    set: (path, value) => setFile((f) => withValue(f, path, value)),
    replace: setFile, startFrom,
  }), [file, info, me, attachments, startFrom, putFile, fileErrors, removeFile, err, check, problems, finish, go]);

  const steps = stepsFor(finish, info);
  const index = Math.max(0, steps.findIndex((s) => s.key === step));
  const meta = headOf(steps[index]!, info);
  const gone = () => {
    client.removeQueries({ queryKey: ["setup-draft"] });
    // The desks ask again what's left to do, rather than show what was true before.
    void client.invalidateQueries({ queryKey: ["setup-status"] });
    void client.invalidateQueries({ queryKey: ["readiness"] });
    onLeave();
  };
  /** Leaves only once the answers are kept (#310); if they can't be, the person decides. */
  const leave = async () => {
    setLeaving("busy");
    if (await saveNow()) return gone();
    setLeaving("failed");
    window.scrollTo({ top: 0 });
  };
  // A step this copy doesn't have, from an old link or draft.
  useEffect(() => { if (!steps.some((s) => s.key === step)) go("review"); }, [steps, step, go]);

  return (
    <SetUpProvider value={ctx}>
      <div className="su">
        <Rail steps={steps} step={step} visited={visited} problems={problems} onGo={go} title={info.packages || info.purpose === "demo" ? "Set up a company" : "Set up your company"} leaving={leaving === "busy"} onLeave={() => void leave()} />
        <main className="su-main">
          {leaving === "failed" && saveState !== "saved" && (
            <div className="su-alert" role="alert">
              <span>Your last answers couldn't be saved, so the set-up is still open. Check the connection, then try again.</span>
              <span className="su-actions">
                <Button size="sm" tone="primary" busy={saveState === "saving"} onClick={() => void leave()}>Save and leave</Button>
                <Button size="sm" tone="quiet" onClick={gone}>Leave without them</Button>
              </span>
            </div>
          )}
          <header className="su-head">
            <h1 ref={heading} tabIndex={-1}>{meta.heading}</h1>
            <p>{meta.text}</p>
          </header>
          <div className="su-body" key={meta.key}>
            {step === "start" && <StartStep hasCompany={hasCompany} />}
            {step === "company" && <CompanyStep />}
            {step === "region" && <RegionStep />}
            {step === "brand" && <BrandStep />}
            {step === "areas" && <AreasStep />}
            {step === "masters" && <MastersStep />}
            {step === "work" && <WorkStep />}
            {step === "people" && <PeopleStep />}
            {step === "connections" && <ConnectionsStep />}
            {step === "data" && <DataStep />}
            {step === "where" && <WhereStep />}
            {step === "guide" && <DeployGuide />}
            {step === "review" && <ReviewStep hasCompany={hasCompany} saveNow={saveNow} onLeave={onLeave} />}
          </div>
          <footer className="su-foot">
            <div className="su-foot-in">
              {index > 0 ? <Button onClick={() => go(steps[index - 1]!.key)}><ChevronLeft size={16} /> {steps[index - 1]!.title}</Button> : <span />}
              <span className={`su-saved ${saveState}`} aria-live="polite">{saveState === "saving" ? "Saving…" : saveState === "failed" ? "Not saved. Trying again…" : saveState === "saved" ? "Saved" : ""}</span>
              {index < steps.length - 1 && <Button tone="primary" onClick={() => go(steps[index + 1]!.key)}>{steps[index + 1]!.title} <ChevronRight size={16} /></Button>}
            </div>
          </footer>
        </main>
      </div>
    </SetUpProvider>
  );
}

function Rail({ steps, step, visited, problems, title, leaving, onGo, onLeave }: { steps: readonly (typeof STEPS)[number][]; step: StepKey; visited: Set<string>; problems: Problem[]; title: string; leaving: boolean; onGo: (s: string) => void; onLeave: () => void }) {
  const summaries = useSummaries();
  const count = (key: string) => problems.filter((p) => stepOf(p.path) === key).length;
  const index = steps.findIndex((s) => s.key === step);
  return (
    <aside className="su-rail">
      <div className="su-rail-head">
        <strong>{title}</strong>
        <button type="button" className="su-leave" disabled={leaving} onClick={onLeave}>{leaving ? "Saving…" : "Save and leave"}</button>
      </div>
      {/* On a phone the steps are a list to pick from, as the rest of the app does. */}
      <label className="su-rail-pick">
        <span>Step {index + 1} of {steps.length}</span>
        <select value={step} onChange={(e) => onGo(e.target.value)} aria-label="Step">
          {steps.map((s) => <option key={s.key} value={s.key}>{s.title}{visited.has(s.key) && count(s.key) ? `: ${count(s.key)} to fix` : ""}</option>)}
        </select>
      </label>
      <ol className="su-steps">
        {steps.map((s, i) => {
          const wrong = visited.has(s.key) && s.key !== "review" ? count(s.key) : 0;
          const done = visited.has(s.key) && !wrong;
          return (
            <li key={s.key}>
              <button type="button" className={step === s.key ? "on" : ""} aria-current={step === s.key ? "step" : undefined} onClick={() => onGo(s.key)}>
                <span className={`su-step-mark ${done ? "done" : ""} ${wrong ? "wrong" : ""}`} aria-hidden>
                  {wrong ? <AlertCircle size={16} /> : done ? <Check size={15} /> : i + 1}
                </span>
                <span className="su-step-text">
                  <span>{s.title}</span>
                  <small>{wrong ? `${wrong} to fix` : visited.has(s.key) || step === s.key ? summaries[s.key] : ""}</small>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}

/* ---------- Review and finishing ---------- */

function ReviewStep({ hasCompany, saveNow, onLeave }: { hasCompany: boolean; saveNow: () => Promise<boolean>; onLeave: () => void }) {
  const { file, problems, check, finish, go, info, me } = useSetUp();
  const summaries = useSummaries();
  const [results, setResults] = useState<Result[]>([]);
  const [phase, setPhase] = useState<"idle" | "running" | "done" | "failed" | "downloaded">("idle");
  const [error, setError] = useState("");
  const [logins, setLogins] = useState<DemoLogin[]>([]);
  const [clearing, setClearing] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirm, setConfirm] = useState("");
  const client = useQueryClient();
  const currentName = String(info.file.company?.tradingName || info.file.company?.legalName || "");
  const target = info.targets.find((t) => t.key === file.deploy?.target);
  const name = String(file.company?.tradingName || file.company?.legalName || "the company");
  /** Says whose or which it is, where the step has more than one: a person, a connection, a role. */
  const sentence = (p: Problem) => {
    const [part, at, field] = p.path.split(".");
    const item = ((file[part!] ?? []) as Rec[])[Number(at)];
    if (part === "staff" && item) return `${String(item.name || item.email || `Person ${Number(at) + 1}`)}: ${p.message}`;
    if (part === "roles" && item) return `${String(item.name)}: ${p.message}`;
    if (part === "connections" && item) return `${String(item.name)}: ${field === "settings" ? "some of its settings still need filling in." : p.message}`;
    return p.message;
  };
  // Nothing is set up on answers the server hasn't looked at: a check still running, or one that failed, waits.
  const notOwner = finish === "here" && !me.roles.includes("owner");
  const blocked = notOwner || check.state !== "ok" || problems.length > 0;
  const why = notOwner ? "Only an owner can finish the set-up. Your answers are saved for them." : check.state === "failed" ? <>Couldn't check your answers. <button type="button" className="link-btn" onClick={check.retry}>Try again</button></>
    : problems.length ? "Fix what's marked above first." : check.state === "checking" ? "Checking your answers…" : undefined;
  const [unchanged, setUnchanged] = useState(false);
  const outcome = useRef<HTMLDivElement>(null);
  // What happened is below the answers, so it's brought into view as it starts and when it ends.
  useEffect(() => { if (phase !== "idle") outcome.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }, [phase]);
  const failed = results.filter((r) => r.outcome === "failed").length;

  const applyHere = async () => {
    setPhase("running"); setResults([]); setError(""); setUnchanged(false);
    // What is set up is what is kept: without the draft, its files and a way back would be missing.
    if (!(await saveNow())) { setError("Your last answers couldn't be saved, so nothing was set up. Check the connection, then try again."); setPhase("failed"); return; }
    try {
      const res = await authorizedFetch("/setup-kit/apply", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file, ...(clearing ? { clear: { confirm } } : {}) }),
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let ended = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines.filter(Boolean)) {
          const msg = JSON.parse(line) as Result & { type: string; message?: string; applied?: boolean; logins?: DemoLogin[] };
          if (msg.type === "step") setResults((r) => [...r, msg]);
          if (msg.type === "done") {
            ended = true;
            setLogins((was) => (msg.logins?.length ? msg.logins : was));
            // Clearing is one decision for one run: applying again must never clear again.
            setClearing(false);
            setConfirm("");
            setUnchanged(msg.applied === false);
            setPhase("done");
          }
          if (msg.type === "error") { ended = true; setError(msg.message ?? "It stopped partway."); setPhase("failed"); }
        }
      }
      if (!ended) { setError("The connection ended before it finished. Check what was done, then try again."); setPhase("failed"); }
      void client.invalidateQueries();
    } catch (e) {
      setError((e as Error).message);
      setPhase("failed");
    }
  };
  const download = async () => {
    setError("");
    try {
      if (!(await saveNow())) throw new Error("Your last answers couldn't be saved. Check the connection, then try again.");
      const res = await authorizedFetch("/setup-kit/package", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file }) });
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "company-kit.zip";
      saveBlob(await res.blob(), name);
      setPhase("downloaded");
    } catch (e) { setError((e as Error).message); }
  };
  const saveCompanyFile = () => saveBlob(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: "application/json" }), `${String(file.company?.key || "company")}.json`);

  return (
    <div className="su-stack">
      <div className="su-answers"><SettingsSection title="Your answers">
        {stepsFor(finish, info).filter((s) => s.key !== "review" && s.key !== "guide" && (s.key !== "start" || info.purpose === "demo")).map((s) => {
          const mine = problems.filter((p) => stepOf(p.path) === s.key);
          return (
            <SettingRow key={s.key} title={s.title} description={mine.length ? <span className="su-review-problems">{[...new Set(mine.map(sentence))].map((m) => <span key={m}>{m}</span>)}</span> : summaries[s.key] || "Nothing entered"}>
              {/* Nothing to change on a step the platform keeps whole; the region's currencies are still the company's. */}
              {(mine.length > 0 || !["brand", "areas", "connections"].some((k) => k === s.key && info.locked.includes(k))) && <Button size="sm" tone={mine.length ? "secondary" : "quiet"} aria-label={`${mine.length ? "Fix" : "Change"} ${s.title}`} onClick={() => go(s.key)}>{mine.length ? "Fix" : "Change"}</Button>}
            </SettingRow>
          );
        })}
      </SettingsSection></div>

      {finish === "here" ? (
        <SettingsSection title={info.packages ? "Set up this copy" : "Finish"} description={!info.packages ? "What's above goes in now. Records already in the app stay, and every answer can be changed later under Masters." : hasCompany ? `This copy is ${currentName || "already in use"}. Its settings change to what's above; its records stay.` : "This copy becomes this company."}>
          {hasCompany && info.canClear && (
            <SettingRow title="Clear what's here first" description="Removes every record on this copy, including trips and money, and everyone except you. It can't be undone.">
              <Button tone={clearing ? "danger" : "secondary"} onClick={() => { setClearing(!clearing); setConfirm(""); }}>{clearing ? "Keep what's here" : "Clear it first"}</Button>
            </SettingRow>
          )}
          {clearing && currentName && (
            <div className="su-pad">
              <Field label={`Type ${currentName} to confirm`}><input className="input" value={confirm} autoComplete="off" onChange={(e) => setConfirm(e.target.value)} /></Field>
            </div>
          )}
          <div className="su-pad su-finish">
            <Button tone={phase === "done" && !failed ? "secondary" : "primary"} size="lg" busy={phase === "running"} disabled={blocked || phase === "running" || (clearing && Boolean(currentName) && confirm.trim().toLowerCase() !== currentName.toLowerCase())} onClick={() => void applyHere()}>
              {phase === "running" ? "Setting up…" : phase === "done" ? "Set up again" : info.packages ? "Set up this copy" : `Set up ${name}`}
            </Button>
            {blocked && phase !== "running" && <span className="su-finish-note" role="status">{why}</span>}
          </div>
        </SettingsSection>
      ) : (
        <SettingsSection title={`A package for ${target?.label ?? "its platform"}`} description="One zip with everything needed to deploy this company. It holds no passwords or keys: you add those when you deploy.">
          <div className="su-pad su-finish">
            <Button tone="primary" size="lg" disabled={blocked} onClick={() => void download()}><Download size={16} /> Download the package</Button>
            <Button onClick={saveCompanyFile}><FileJson size={15} /> Save the company file</Button>
            {blocked && <span className="su-finish-note" role="status">{why}</span>}
          </div>
          {phase === "downloaded" && (
            <div className="su-pad su-next">
              <Status tone="ok">Downloaded</Status>
              <p>Next: the deploy guide has every secret and every step.</p>
              <Button onClick={() => go("guide")}>Open the deploy guide</Button>
            </div>
          )}
        </SettingsSection>
      )}

      <div ref={outcome} className="su-outcome" />
      {error && <p className="su-note bad" role="alert">{error}</p>}
      {phase === "done" && (
        <section className="su-done">
          <h2>{failed ? `Set up, with ${failed} ${failed === 1 ? "step" : "steps"} to look at` : `${String(file.company?.tradingName || file.company?.legalName)} is set up`}</h2>
          <p>{failed ? "Everything else worked. Fix what failed, listed below, then set up again: what already worked is left alone." : unchanged ? "Nothing had changed since it was last set up." : file.purpose === "demo" ? "It's ready to show." : "The app is ready to use."}</p>
          {file.purpose !== "demo" && <StillNeeded leave={() => { history.replaceState(null, "", location.pathname); onLeave(); }} />}
          {logins.length > 0 && <DemoLogins logins={logins} owner={me.email} demo={file.purpose === "demo"} />}
          <span className="su-actions">
            <Button tone="primary" size="lg" onClick={() => { history.replaceState(null, "", location.pathname); onLeave(); location.reload(); }}><ExternalLink size={16} /> Open the app</Button>
            {!failed && file.purpose !== "demo" && !sending && <Button size="lg" onClick={() => setSending(true)}><FileSpreadsheet size={16} /> Bring in lists from Excel</Button>}
          </span>
          {sending && <div className="su-data"><CompanyData source={ownCompany} /></div>}
        </section>
      )}
      {results.length > 0 && <SettingsSection title={phase === "running" ? "Setting up…" : "What happened"}><ResultList results={results} /></SettingsSection>}
    </div>
  );
}

/** What a first trip still needs, from the same check as "Ready for a first trip" and the desks. */
function StillNeeded({ leave }: { leave: () => void }) {
  const ready = useQuery({ queryKey: ["readiness"], queryFn: () => api<{ ready: boolean; checks: { key: string; label: string; why: string; required: boolean; done: boolean }[] }>("/meta/readiness"), staleTime: 0, refetchOnMount: "always" });
  const missing = ready.data?.checks.filter((c) => c.required && !c.done) ?? [];
  if (!ready.data) return null;
  if (!missing.length) return <p>Everything a first trip needs is in place. <button type="button" className="link-btn" onClick={leave}>Open the app <ArrowRight size={13} aria-hidden /></button></p>;
  return (
    <div className="su-still">
      <h3>For a first trip, add</h3>
      <ul>{missing.map((c) => <li key={c.key}><strong>{c.label}</strong> <span className="muted">{c.why}</span></li>)}</ul>
      <p className="muted">One of each is enough to start, with two places. Type them in from Overview, which lists what's left, or send them all in one Excel file, now or later under Masters, Company data.</p>
    </div>
  );
}

interface DemoLogin { role: string; login: string; password: string }

/** Shown once: the server keeps only their hashes. Each side of the demonstration needs its own browser window. */
function DemoLogins({ logins, owner, demo }: { logins: DemoLogin[]; owner: string; demo: boolean }) {
  const text = logins.map((l) => `${l.role}: ${l.login} / ${l.password}`).join("\n");
  return (
    <div className="su-logins">
      {demo ? (
        <>
          <h3>Sign-ins for showing it around</h3>
          <p>One for each side of the work. Save them now: they aren't shown again. You stay signed in as {owner}, the owner. Use a private window for each extra person, because a browser holds one sign-in at a time.</p>
        </>
      ) : (
        <>
          <h3>First passwords for your people</h3>
          <p>No e-mail service is connected, so nobody was e-mailed. Give each person their own password: they choose a new one when they first sign in. Save them now: they aren't shown again. A lost one is set again under Masters, Users.</p>
        </>
      )}
      <div className="cust-table-wrap">
        <table className="cust-table">
          <thead><tr><th>Who</th><th>Sign in with</th><th>Password</th></tr></thead>
          <tbody>{logins.map((l) => <tr key={l.login}><td>{l.role}</td><td className="su-mono">{l.login}</td><td className="su-mono">{l.password}</td></tr>)}</tbody>
        </table>
      </div>
      <CopyButton text={text} label="Copy them" className="btn btn-secondary" size={15} />
    </div>
  );
}

export default SetUp;
