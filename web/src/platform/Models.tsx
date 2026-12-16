import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Field, Modal, SettingRow, SettingsSection, Switch } from "../ui/kit";
import { call, may, when, type Company, type CopyStep, type Developer } from "./api";

/**
 * Model companies (multi-tenant): one kept per kind of transporter (a fuel tanker company, a flatbed one) to start
 * new companies from. Starting from it copies its set-up, part by part, never its records or people; this shows
 * what each part holds before anything is made.
 */

export interface PreviewPart { key: string; title: string; items: string[]; empty: string; onByDefault: boolean }
export interface ModelPreview { parts: PreviewPart[]; never: string[] }

/** What starting from a company would copy, with a switch for each part; what never travels is listed under it. */
export function CopyChoice({ from, parts, onParts }: { from: string; parts: string[] | null; onParts: (next: string[]) => void }) {
  const preview = useQuery({ queryKey: ["tenant-model", from], queryFn: () => call<ModelPreview>(`/tenants/${from}/model`) });
  const data = preview.data;
  useEffect(() => { if (data && parts === null) onParts(data.parts.filter((p) => p.onByDefault).map((p) => p.key)); }, [data, parts, onParts]);
  if (preview.isLoading) return <p className="muted">Reading what it has…</p>;
  if (!data) return <p className="signin-error" role="alert">{(preview.error as Error)?.message ?? "Could not read it."}</p>;
  const chosen = parts ?? [];
  return (
    <div className="platform-copy">
      {data.parts.map((p) => (
        <div key={p.key} className="platform-copy-row">
          <div><strong>{p.title}</strong><span className="platform-copy-items">{p.items.length ? p.items.join(" · ") : p.empty}</span></div>
          <Switch label={p.title} checked={chosen.includes(p.key)} onChange={(on) => onParts(on ? [...chosen, p.key] : chosen.filter((k) => k !== p.key))} />
        </div>
      ))}
      <p className="muted">Never copied: {data.never.join("; ")}.</p>
    </div>
  );
}

/** The steps of a copy, as the server reported them: what was added or brought in line, and what was left out and why. */
export function CopyResult({ steps }: { steps: CopyStep[] }) {
  const shown = steps.filter((s) => s.outcome !== "unchanged" || s.detail);
  if (!shown.length) return <p className="muted">Nothing was different.</p>;
  return (
    <ul className="platform-steps">
      {shown.map((s, i) => (
        <li key={i} className={s.outcome === "failed" || (s.outcome === "skipped" && s.detail) ? "is-bad" : undefined}>
          <strong>{s.step}</strong>: {{ created: "added", updated: "brought in line", unchanged: "already the same", skipped: "left out", failed: "failed" }[s.outcome]}{s.detail ? `. ${s.detail}` : ""}
        </li>
      ))}
    </ul>
  );
}

/** On a company's overview: whether it is a model, the line that says what it suits, and what it would copy. */
export function ModelSection({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [description, setDescription] = useState(c.model?.description ?? "");
  const [showing, setShowing] = useState(false);
  const save = useMutation({
    mutationFn: (next: string | null) => call<Company>(`/tenants/${c.id}/model`, { method: "PUT", body: { description: next } }),
    onSuccess: () => { setEditing(false); void qc.invalidateQueries({ queryKey: ["tenant", c.id] }); void qc.invalidateQueries({ queryKey: ["tenants"] }); },
  });
  const admin = may(dev, "admin");
  return (
    <SettingsSection title="Model company" description="A company kept to start new ones of its kind from: its areas, stages, words, roles, approval policies, own fields and masters, document types and message templates. Never its records or people.">
      <SettingRow title={c.model ? "A model for" : "Not a model"} description={c.model ? `Marked ${when(c.model.markedAt)}${c.model.markedBy ? ` by ${c.model.markedBy}` : ""}.` : admin ? undefined : "Only a platform admin or owner can make it a model."}>
        {c.model ? <span className="platform-text">{c.model.description}</span> : null}
      </SettingRow>
      <SettingRow title="">
        <span className="platform-inline-control">
          <Button size="sm" onClick={() => setShowing(true)}>What it would copy</Button>
          {admin && <Button size="sm" onClick={() => { setDescription(c.model?.description ?? ""); setEditing(true); }}>{c.model ? "Change the line" : "Make it a model"}</Button>}
          {admin && c.model && <Button size="sm" tone="quiet" busy={save.isPending && save.variables === null} onClick={() => save.mutate(null)}>Stop being a model</Button>}
        </span>
      </SettingRow>
      {save.error && !editing && <p className="signin-error" role="alert">{(save.error as Error).message}</p>}
      <Modal open={editing} title={c.model ? "What it is a model for" : `Make ${c.name} a model`} onClose={() => setEditing(false)}
        footer={<><Button onClick={() => setEditing(false)}>Cancel</Button><Button tone="primary" busy={save.isPending} disabled={description.trim().length < 3} onClick={() => save.mutate(description.trim())}>Save</Button></>}>
        <Field label="What kind of company it suits" hint="Shown when someone makes a new company, e.g. &quot;Fuel tankers on long routes, no driver settlement&quot;.">
          <input value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} autoFocus />
        </Field>
        {save.error && <p className="signin-error" role="alert">{(save.error as Error).message}</p>}
      </Modal>
      <Modal open={showing} title={`What starting from ${c.name} copies`} onClose={() => setShowing(false)} footer={<Button onClick={() => setShowing(false)}>Close</Button>}>
        {showing && <PreviewOnly id={c.id} />}
      </Modal>
    </SettingsSection>
  );
}

function PreviewOnly({ id }: { id: string }) {
  const preview = useQuery({ queryKey: ["tenant-model", id], queryFn: () => call<ModelPreview>(`/tenants/${id}/model`) });
  if (!preview.data) return <p className="muted">{preview.error ? (preview.error as Error).message : "Reading what it has…"}</p>;
  return (
    <div className="platform-copy">
      {preview.data.parts.map((p) => (
        <div key={p.key} className="platform-copy-row">
          <div><strong>{p.title}</strong><span className="platform-copy-items">{p.items.length ? p.items.join(" · ") : p.empty}</span></div>
          <span className="muted">{p.onByDefault ? "Copied" : "Only if asked"}</span>
        </div>
      ))}
      <p className="muted">Never copied: {preview.data.never.join("; ")}.</p>
    </div>
  );
}
