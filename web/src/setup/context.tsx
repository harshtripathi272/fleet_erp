import { createContext, useCallback, useContext, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Check, Copy, FileUp } from "lucide-react";
import { api } from "../api/client";
import type { Rec } from "../api/adapter";
import type { Me } from "../api/session";
import { Button } from "../ui/kit";

/** What every step of "Set up a company" shares: the company file being written, its files, and what is wrong so far. */

export interface Attachment { path: string; data: string }
export interface Problem { path: string; message: string }
export interface TargetField { advanced?: boolean; key: string; label: string; hint?: string; type: "text" | "number" | "choice"; required?: boolean; placeholder?: string; choices?: { value: string; label: string }[]; default?: string | number; min?: number; max?: number }
export interface Target { key: string; label: string; tested: boolean; state?: "tested" | "dry-run" | "script"; needs?: string[]; steps?: string[]; fields?: TargetField[] }
export interface MasterOption { key: string; label: string; group?: string; needs?: string[] }
export interface KitInfo {
  file: Rec;
  attachments: Attachment[];
  targets: Target[];
  masters: MasterOption[];
  lastApplied: { at: string; company: string; purpose?: string; results: { step: string; outcome: string; detail?: string }[] } | null;
  /** Whether this server makes packages to deploy a company elsewhere. Off for a company that runs here already. */
  packages: boolean;
  canClear: boolean;
  /** What kind of copy this is. Only a demonstration can be set up as one. */
  purpose: "demo" | "trial" | "production";
  /** Whether people can be e-mailed, as things are now. */
  emails: boolean;
  /** Parts whoever runs the app keeps for itself: areas, brand, roles, connections, regional, workspace. */
  locked: string[];
  allowedAreas: string[] | null;
  /** What this company's own key names start with, after CONNECTION_. */
  secretPrefix: string;
}
export type Finish = "here" | "package";

export interface SetUpContext {
  file: Rec;
  /** Changes one value by its path; empty values are removed, so the company follows the default. */
  set: (path: string, value: unknown) => void;
  replace: (next: Rec) => void;
  /** Starts over from another file, with the files it comes with; those of the one before are dropped. */
  startFrom: (next: Rec, files?: Attachment[]) => void;
  info: KitInfo;
  me: Me;
  attachments: Attachment[];
  /** Keeps a file with the draft. False when it couldn't be sent: `fileErrors` says so, and the file isn't attached. */
  putFile: (path: string, file: Blob) => Promise<boolean>;
  fileErrors: Record<string, string>;
  removeFile: (path: string) => void;
  /** The problem at a path, once its step has been left, or when Review asks for all of them. */
  err: (path: string, exact?: boolean) => string | undefined;
  check: CheckState;
  problems: Problem[];
  finish: Finish;
  setFinish: (f: Finish) => void;
  go: (step: string) => void;
}

const Ctx = createContext<SetUpContext | null>(null);
export const SetUpProvider = Ctx.Provider;
export const useSetUp = () => {
  const value = useContext(Ctx);
  if (!value) throw new Error("A set-up step is outside the set-up");
  return value;
};

/** The same change as ctx.set, for building the next file. */
export function withValue(file: Rec, path: string, value: unknown): Rec {
  const next = structuredClone(file) as Rec;
  const keys = path.split(".");
  let at = next;
  for (const k of keys.slice(0, -1)) at = (at[k] ??= {});
  if (value === "" || value === undefined || value === null) delete at[keys.at(-1)!];
  else at[keys.at(-1)!] = value;
  return next;
}

/* ---------- Checking the answers ---------- */

/** `ok` only while the problems are those of the file as it stands now. */
export interface CheckState { state: "checking" | "ok" | "failed"; retry: () => void }

/** The problems the server finds in the file, checked shortly after each change. A check that didn't run says so: the last answer is never passed off as this one's (#332). */
export function useCheck(file: Rec | null, finish: Finish, extra: unknown, body?: Rec): { problems: Problem[]; check: CheckState } {
  const [problems, setProblems] = useState<Problem[]>([]);
  const [state, setState] = useState<CheckState["state"]>("checking");
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!file) return;
    let stale = false;
    setState("checking");
    const t = setTimeout(() => {
      api<{ problems: Problem[] }>("/setup-kit/check", { method: "POST", body: { file, finish, ...body } })
        .then((r) => { if (!stale) { setProblems(r.problems); setState("ok"); } })
        .catch(() => { if (!stale) setState("failed"); });
    }, 400);
    return () => { stale = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `body` goes with `extra`
  }, [file, finish, extra, again]);
  const retry = useCallback(() => setAgain((n) => n + 1), []);
  return { problems, check: { state, retry } };
}

/* ---------- Small parts the steps share ---------- */

/** What's wrong with a field, in its hint's place: red, so it doesn't pass for the hint. */
export const bad = (problem: string | undefined) => (problem ? <span className="su-bad-text">{problem}</span> : undefined);

/** Copies text, also where the browser's clipboard is closed to the page, as on a plain http address. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* refused: the old way below may still work */ }
  const area = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
  area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  const was = document.activeElement as HTMLElement | null;
  document.body.append(area);
  area.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { /* says so below */ }
  area.remove();
  was?.focus?.();
  return copied;
}

export function CopyButton({ text, label = "Copy", className = "su-copy", size = 13 }: { text: string; label?: string; className?: string; size?: number }) {
  const [state, setState] = useState<"" | "done" | "failed">("");
  const copy = async () => {
    const done = await copyText(text);
    setState(done ? "done" : "failed");
    if (done) setTimeout(() => setState(""), 1500);
  };
  return (
    <span className="su-copy-wrap">
      <button type="button" className={className} onClick={() => void copy()}>
        {state === "done" ? <Check size={size} aria-hidden /> : <Copy size={size} aria-hidden />} {state === "done" ? "Copied" : label}
      </button>
      {state === "failed" && <span className="su-copy-failed" role="alert">Couldn't copy. Select the text and copy it.</span>}
    </span>
  );
}

/** Remove, asked twice, with what goes with it. `blocked` says why it can't be removed yet. */
export function RemoveButton({ label = "Remove", what, detail, blocked, onRemove, size = "sm" }: { label?: string; what: string; detail?: ReactNode; blocked?: ReactNode; onRemove: () => void; size?: "sm" | "md" }) {
  const [asking, setAsking] = useState(false);
  const sm = size === "sm" ? "sm" as const : undefined;
  if (!asking) return <Button size={sm} tone="quiet" aria-label={`${label} ${what}`} onClick={() => setAsking(true)}>{label}</Button>;
  return (
    <span className="su-confirm" role="alertdialog" aria-label={`${label} ${what}?`}>
      <span>{blocked ?? detail ?? `${label} ${what}?`}</span>
      <span className="su-actions">
        <Button size={sm} autoFocus onClick={() => setAsking(false)}>{blocked ? "OK" : "Keep it"}</Button>
        {!blocked && <Button size={sm} tone="danger" onClick={() => { setAsking(false); onRemove(); }}>{label}</Button>}
      </span>
    </span>
  );
}

/** A part whoever runs the app keeps for itself: shown as it is, and said so. */
export function LockedNote({ what }: { what: string }) {
  return <p className="su-note">{what} set by whoever runs the app for this company, so there's nothing to choose here. Ask them for a change.</p>;
}

export const toBase64 = async (file: Blob) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

export const saveBlob = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

/** A place to drop or choose a file. What was chosen, and how to change it, are passed in once there is one. */
export function FileDrop({ accept, label, hint, chosen, error, busy, onFile, onRemove }: { accept: string; label: string; hint?: ReactNode; chosen?: ReactNode; error?: string; busy?: boolean; onFile: (file: File) => void; onRemove?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const file = e.dataTransfer.files[0];
    if (file) onFile(file);
  };
  const box = (
    <div className={`su-drop ${over ? "over" : ""} ${chosen ? "has" : ""}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
      <input ref={input} type="file" accept={accept} hidden aria-label={label} onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ""; }} />
      {chosen ? (
        <>
          <div className="su-drop-chosen">{chosen}</div>
          <span className="su-drop-actions">
            <Button size="sm" onClick={() => input.current?.click()}>Replace</Button>
            {onRemove && <Button size="sm" tone="quiet" onClick={onRemove}>Remove</Button>}
          </span>
        </>
      ) : (
        <button type="button" className="su-drop-empty" onClick={() => input.current?.click()}>
          <FileUp size={18} aria-hidden />
          <span><strong>{busy ? "Sending…" : label}</strong>{hint && <small>{hint}</small>}</span>
        </button>
      )}
    </div>
  );
  return error ? <div className="su-drop-wrap">{box}<span className="su-bad-text" role="alert">{error}</span></div> : box;
}
