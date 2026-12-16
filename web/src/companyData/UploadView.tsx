import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Empty, Segmented, Status, SwitchField } from "../ui/kit";
import { DownloadButton, message, SendFile } from "./CompanyData";
import { SheetMatching } from "./SheetMatching";
import { working, type Kind, type RowStatus, type SheetInput, type Source, type Upload, type UploadRow } from "./source";

/**
 * One file that was sent: what each sheet holds and how its columns were read, what every row would do, the load, and
 * afterwards what it did, with a way to take it back.
 */

const n = (x: number) => x.toLocaleString("en");
const rowsWord = (x: number) => `${n(x)} ${x === 1 ? "row" : "rows"}`;
type Show = RowStatus | "failed";

export function UploadView({ source, id, kinds, onSent, onGone, onLoaded, compact }: { source: Source; id: string; kinds: Kind[]; onSent: (u: Upload) => void; onGone?: () => void; onLoaded?: () => void; compact?: boolean }) {
  const client = useQueryClient();
  const key = ["company-data", source.key, "upload", id];
  const upload = useQuery({ queryKey: key, queryFn: () => source.get<Upload>(`/uploads/${id}`), refetchInterval: (q) => (working(q.state.data) ? 1200 : false) });
  const [matching, setMatching] = useState<string | null>(null);
  const [update, setUpdate] = useState(false);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const [sure, setSure] = useState(false);
  const u = upload.data;
  const status = u?.status;
  // Once something is loaded or taken back, every list on other screens may have changed.
  const [was, setWas] = useState(status);
  useEffect(() => {
    if (status === was) return;
    if ((was === "loading" || was === "undoing") && status === "loaded") { void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "company-data" }); onLoaded?.(); }
    if (status !== was) void client.invalidateQueries({ queryKey: ["company-data", source.key, "rows", id] });
    setWas(status);
  }, [status, was, client, source.key, id, onLoaded]);

  if (upload.isLoading) return <p className="muted">Opening the file…</p>;
  if (!u) return <Empty title="This file could not be shown"><span>{message(upload.error)}</span></Empty>;
  const act = async (name: string, run: () => Promise<Upload | void>) => {
    setBusy(name); setProblem("");
    try { const next = await run(); if (next) client.setQueryData(key, next); return true; } catch (e) { setProblem(message(e)); return false; } finally { setBusy(""); setSure(false); }
  };
  const match = async (input: SheetInput[]) => { if (await act("match", () => source.write<Upload>(`/uploads/${id}/matching`, "PUT", { sheets: input }))) setMatching(null); };
  const loaded = Boolean(u.loadedAt) || Boolean(u.done);
  const canMatch = source.may.send && !loaded && ["checked", "stopped", "failed"].includes(u.status);
  const toLoad = u.counts.new + (update ? u.counts.change : 0);
  const canLoad = u.status === "stopped" || (u.status === "checked" && u.counts.new + u.counts.change > 0) || (u.status === "loaded" && Boolean(u.done?.left));
  const canUndo = u.status === "loaded" && (u.done?.added ?? 0) > 0;
  const open = u.sheets.find((s) => s.name === matching);
  const asked = u.sheets.filter((s) => s.skip === "unknown");
  const unfinished = u.sheets.filter((s) => !s.skip && s.missing.length);
  const moving = working(u);
  return (
    <div className="cd-upload">
      <header className="cd-upload-head">
        {compact ? <p className="cd-file">{u.name}</p> : <h2 className="cd-file">{u.name}</h2>}
        {!compact && <div className="cd-actions">
          <DownloadButton source={source} path={`/uploads/${id}/file`} fallback={u.name} size="sm">The file as sent</DownloadButton>
          {onGone && !loaded && !moving && source.may.send && <Button size="sm" tone="quiet" busy={busy === "discard"} onClick={() => void act("discard", async () => { await source.write(`/uploads/${id}`, "DELETE"); onGone(); })}>Discard</Button>}
        </div>}
      </header>

      {moving ? <Progress upload={u} /> : <Outcome upload={u} />}
      {u.error && <p className="file-problem" role="alert">{u.error}</p>}
      {u.warnings.map((w) => <p key={w} className="drawer-note">{w}</p>)}
      {canMatch && asked.map((s) => <p key={s.name} className="drawer-note">We couldn't tell what the sheet <b>{s.name}</b> holds. <button type="button" className="link-btn" onClick={() => setMatching(s.name)}>Say what it is</button>, or leave it out.</p>)}
      {canMatch && unfinished.map((s) => {
        const names = s.missing.map((p) => u.fields[s.master]?.find((f) => f.path === p)?.label ?? p);
        return <p key={s.name} className="drawer-note"><b>{s.name}</b> has no column for {names.join(", ")}. <button type="button" className="link-btn" onClick={() => setMatching(s.name)}>Match the columns</button></p>;
      })}

      {u.sheets.some((s) => !(s.ours && s.skip === "empty")) && (
        <div className="table-frame">
          <table className="table cd-sheets">
            <thead><tr><th>Sheet</th><th aria-label="Match its columns" /><th>Holds</th><th className="num">New</th><th className="num">Changes</th><th className="num">Unchanged</th><th className="num">Problems</th></tr></thead>
            <tbody>
              {u.sheets.filter((s) => !(s.ours && s.skip === "empty")).map((s) => (
                <tr key={s.name}>
                  <td>{s.name}</td>
                  <td>{canMatch && (s.skip !== "empty" || s.headers.length > 0) && <Button size="sm" onClick={() => setMatching(matching === s.name ? null : s.name)}>{s.skip ? "Use this sheet" : "Columns"}</Button>}</td>
                  {s.skip ? <td colSpan={5} className="muted">{s.skip === "empty" ? "No rows to load" : s.skip === "person" ? "Left out" : s.skip === "unknown" ? "Not matched yet, so left out" : "Your role can't add these"}</td> : <>
                    <td>{s.kind}</td><td className="num">{n(s.counts.new)}</td><td className="num">{n(s.counts.change)}</td><td className="num">{n(s.counts.same)}</td>
                    <td className="num">{s.counts.problem ? <Status tone="bad">{n(s.counts.problem)}</Status> : 0}</td>
                  </>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && canMatch && <SheetMatching key={open.name + open.master + open.headerRow} sheet={open} kinds={kinds} fields={u.fields[open.master] ?? []} busy={busy === "match"} onSave={(x) => void match([x])} onClose={() => setMatching(null)} />}
      {u.sheets.flatMap((s) => (s.skip === "empty" ? [] : s.notes.map((t) => <p key={s.name + t} className="muted small">{s.name}: {t}</p>)))}
      {u.names.length > 0 && !u.undone && <p className="drawer-note">{loaded ? "Also added to your lists" : "These names are new and will be added to your lists"}: {u.names.map((x) => `${x.label}: ${x.names.slice(0, 12).join(", ")}${x.names.length > 12 ? ` and ${x.names.length - 12} more` : ""}`).join(". ")}. {!loaded && "If one is a misspelling, correct it in the file and send it again."}</p>}

      {!moving && <Rows source={source} upload={u} />}

      {u.counts.problem + u.failedRows > 0 && !moving && !u.undone && (
        <div className="cd-fix">
          <p><b>{rowsWord(u.counts.problem + u.failedRows)} to fix.</b> Download them with the reason beside each, correct them in Excel, and send that file. Rows that are already loaded are never added twice.</p>
          <DownloadButton source={source} path={`/uploads/${id}/problems`} fallback="Rows to fix.xlsx" size="sm">Rows to fix</DownloadButton>
        </div>
      )}
      {problem && <p className="file-problem" role="alert">{problem}</p>}

      {!u.undone && source.may.load && (canLoad || canUndo) && (
        <div className="cd-load">
          {u.counts.change > 0 && (!loaded || Boolean(u.done?.left)) && (
            <SwitchField label={`Also change the ${u.counts.change === 1 ? "record that is" : `${n(u.counts.change)} records that are`} already in the app`} hint="Off, they stay as they are and only new records are added. See Changes above for each one." checked={update} onChange={setUpdate} />
          )}
          {!loaded && !u.counts.change && toLoad > 0 && <p className="muted small">{u.counts.problem ? "Rows with a problem are left out. Fix them and send them later." : "Everything in the file is ready to load."}</p>}
          {canUndo && <p className="muted small">Taking it back removes what this file added, unless it is used or was changed since. Changes to older records stay.</p>}
          <div className="cd-load-actions">
            {canUndo && (sure ? <>
              <Button size="sm" tone="quiet" onClick={() => setSure(false)}>Keep it</Button>
              <Button size="sm" tone="danger" busy={busy === "undo"} onClick={() => void act("undo", () => source.write<Upload>(`/uploads/${id}/undo`, "POST"))}>Yes, take it back</Button>
            </> : <Button size="sm" onClick={() => setSure(true)}>Take this upload back</Button>)}
            {canLoad && (!loaded || update || u.status === "stopped") && (
              <Button tone="primary" busy={busy === "load"} disabled={!toLoad && u.status !== "stopped"} onClick={() => void act("load", () => source.write<Upload>(`/uploads/${id}/load`, "POST", { update }))}>
                {u.status === "stopped" && loaded ? "Load the rest" : loaded ? `Change ${n(u.counts.change)}` : toLoad ? `Load ${rowsWord(toLoad)}` : u.counts.change ? "Nothing new to load" : "Nothing to load"}
              </Button>
            )}
          </div>
        </div>
      )}
      {!moving && source.may.send && (u.counts.problem > 0 || loaded || u.status === "failed") && <SendFile source={source} master={compact ? u.sheets.find((s) => s.master)?.master : undefined} label="Send another file" onSent={onSent} />}
    </div>
  );
}

function Progress({ upload: u }: { upload: Upload }) {
  const p = u.progress;
  const share = p?.total ? Math.round((p.done / p.total) * 100) : 0;
  const word = u.status === "checking" ? "Checking every row. Nothing is saved yet." : u.status === "loading" ? (p?.total ? `Loading: ${n(p.done)} of ${n(p.total)} records` : "Getting ready to load") : "Taking it back";
  return (
    <div className="cd-progress" role="status">
      <p><b>{word}</b></p>
      {u.status !== "checking" && <span className="file-progress"><span style={{ width: `${Math.max(3, share)}%` }} /></span>}
      <p className="muted small">You can leave this page; it goes on by itself.</p>
    </div>
  );
}

function Outcome({ upload: u }: { upload: Upload }) {
  if (u.undone) return (
    <div className="cd-outcome">
      <p><Status tone="mute">Taken back</Status> {n(u.undone.removed)} {u.undone.removed === 1 ? "record" : "records"} removed by {u.undone.byName}.{u.undone.keptCount > 0 && ` ${n(u.undone.keptCount)} stayed:`}</p>
      {u.undone.keptCount > 0 && <ul className="cd-kept">{u.undone.kept.map((k) => <li key={k.title + k.reason}>{k.title}: {k.reason.charAt(0).toLowerCase() + k.reason.slice(1)}</li>)}</ul>}
    </div>
  );
  if (u.done) {
    const bad = u.counts.problem + u.done.failed;
    const names = u.names.reduce((sum, x) => sum + x.names.length, 0);
    return <p className="cd-outcome"><Status tone={bad ? "wait" : "ok"}>Loaded</Status> {n(u.done.added)} added{names ? ` (${n(names)} of them new names in your lists)` : ""}, {n(u.done.changed)} changed{u.done.left ? `, ${n(u.done.left)} left as they were` : ""}{bad ? `, ${rowsWord(bad)} not loaded` : ""}.</p>;
  }
  if (u.status === "failed") return null;
  const bad = u.counts.problem;
  const good = u.counts.new + u.counts.change;
  return <p className="cd-outcome"><Status tone={bad ? "wait" : "ok"}>{bad ? "Checked, some rows need fixing" : "Checked"}</Status> {good ? `${rowsWord(good)} can be loaded${bad ? ` now, and ${n(bad)} can't yet` : ""}.` : bad ? "No row can be loaded yet." : "Everything in this file is already in the app."} Nothing is saved until you load it.</p>;
}

/* ---------- Rows ---------- */

const OUTCOME: Record<string, [("ok" | "bad" | "mute" | "wait"), string]> = { added: ["ok", "Added"], changed: ["ok", "Changed"], left: ["mute", "Left as it was"], failed: ["bad", "Not loaded"], removed: ["mute", "Taken back"] };

function Rows({ source, upload: u }: { source: Source; upload: Upload }) {
  const { counts, failedRows } = u;
  const first: Show = failedRows ? "failed" : counts.problem ? "problem" : counts.change ? "change" : counts.new ? "new" : "same";
  const [chosen, setChosen] = useState<Show | null>(null);
  const [page, setPage] = useState(1);
  const show = chosen ?? first;
  const limit = 50;
  const rows = useQuery({
    queryKey: ["company-data", source.key, "rows", u.id, u.status, show, page, counts],
    queryFn: () => source.get<{ total: number; rows: UploadRow[] }>(`/uploads/${u.id}/rows`, { status: show, page, limit }),
    placeholderData: (before) => before,
  });
  if (!(counts.new + counts.change + counts.same + counts.problem)) return null;
  const options: { value: Show; label: string; count: number }[] = [
    ...(failedRows ? [{ value: "failed" as const, label: "Not loaded", count: failedRows }] : []),
    { value: "problem", label: "Problems", count: counts.problem }, { value: "new", label: "New", count: counts.new }, { value: "change", label: "Changes", count: counts.change }, { value: "same", label: "Unchanged", count: counts.same },
  ];
  const list = rows.data?.rows ?? [];
  const pages = Math.max(1, Math.ceil((rows.data?.total ?? 0) / limit));
  return (
    <section className="cd-rows">
      <Segmented label="Rows to show" value={show} onChange={(v) => { setChosen(v); setPage(1); }} options={options} />
      {rows.error ? <p className="file-problem">{message(rows.error)}</p> : (
        <div className="table-frame">
          <table className="table cd-table cd-stack">
            <thead><tr><th>Record</th>{show === "problem" || show === "failed" ? <><th>What to fix</th><th>Cell</th></> : show === "change" ? <><th>Column</th><th>Now</th><th>In the file</th></> : <th>What happens</th>}<th>Sheet</th><th className="num">Row</th></tr></thead>
            <tbody>
              {list.map((r) => {
                const what = <td>{r.title || "No name"}</td>;
                const blank = <td className="cd-same" />;
                const where = <><td data-label="Sheet">{r.sheet}</td><td className="num" data-label="Row">{r.row}</td></>;
                const at = `${r.sheet}-${r.row}`;
                if (show === "failed") return <tr key={at}>{what}<td className="cd-long">{r.message}</td><td />{where}</tr>;
                if (show === "problem") return r.problems.map((p, i) => <tr key={`${at}-${i}`}>{i ? blank : what}<td className="cd-long">{p.message}</td><td data-label="Cell">{[p.cell, p.column].filter(Boolean).join(" · ")}</td>{where}</tr>);
                if (show === "change") return r.changes.map((c, i) => <tr key={`${at}-${i}`}>{i ? blank : what}<td data-label="Column">{c.column}</td><td className="muted" data-label="Now">{c.from || "Empty"}</td><td data-label="In the file"><b>{c.to || "Empty"}</b></td>{where}</tr>);
                const [tone, word] = r.outcome ? OUTCOME[r.outcome]! : ["mute" as const, show === "new" ? (u.done ? "Not loaded" : "Will be added") : "Already the same"];
                return <tr key={at}>{what}<td>{r.outcome ? <Status tone={tone}>{word}</Status> : word}</td>{where}</tr>;
              })}
              {!list.length && <tr><td colSpan={6} className="muted">{rows.isLoading ? "Loading…" : show === "problem" ? "No row has a problem." : "No rows here."}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="pager">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span className="muted">Page {page} of {n(pages)}</span>
          <Button size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
    </section>
  );
}
