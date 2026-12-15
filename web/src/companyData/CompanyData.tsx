import { useRef, useState, type DragEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Download, FileUp, ListPlus } from "lucide-react";
import { Button, ChoiceChips, Empty, SettingsSection, Status } from "../ui/kit";
import { moment } from "../ui/format";
import { saveFile, working, type Info, type Source, type Upload, type UploadSummary } from "./source";
import { UploadView } from "./UploadView";

/**
 * A company's data in one Excel file: get the workbook, fill it in, send it back, see what it would do, load it.
 * Shown to the company's own people in Masters, and to the platform for any company.
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
export const message = (e: unknown) => (e as Error | null)?.message || "Something went wrong. Try again.";

/** A place to drop or choose a spreadsheet, with how much of it has gone. */
export function SendFile({ source, master, onSent, label = "Choose the filled-in file" }: { source: Source; master?: string; onSent: (u: Upload) => void; label?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [sending, setSending] = useState<{ name: string; share: number } | null>(null);
  const [problem, setProblem] = useState("");
  const send = async (file: File | undefined) => {
    if (!file || sending) return;
    setProblem("");
    if (file.size > 15 * 1048576) { setProblem(`${file.name} is larger than 15 MB. Remove pictures and sheets that aren't needed, or split it in two.`); return; }
    setSending({ name: file.name, share: 0 });
    try { onSent(await source.send(file, { name: file.name, master }, (share) => setSending({ name: file.name, share }))); }
    catch (e) { setProblem(message(e)); }
    finally { setSending(null); }
  };
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); void send(e.dataTransfer.files[0]); };
  return (
    <div className="cd-send">
      <input ref={input} type="file" hidden aria-label={label} accept=".xlsx,.xlsm,.csv,.tsv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => { void send(e.target.files?.[0]); e.target.value = ""; }} />
      <button type="button" className={over ? "file-drop over" : "file-drop"} disabled={Boolean(sending)} onClick={() => input.current?.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
        <FileUp size={18} aria-hidden />
        <b>{sending ? (sending.share < 1 ? `Sending ${sending.name}…` : `Reading ${sending.name}…`) : label}</b>
        <span className="small">{sending ? "Every row is checked. Nothing is saved yet." : "or drop it here. Excel (.xlsx) or CSV, up to 15 MB."}</span>
        {sending && <span className="file-progress cd-bar"><span style={{ width: `${Math.max(4, Math.round(sending.share * 100))}%` }} /></span>}
      </button>
      {problem && <p className="file-problem" role="alert">{problem}</p>}
    </div>
  );
}

/** A button that fetches a file, and says so when it can't. */
export function DownloadButton({ source, path, fallback, children, tone, size }: { source: Source; path: string; fallback: string; children: ReactNode; tone?: "primary" | "secondary" | "quiet"; size?: "sm" }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const get = async () => { setBusy(true); setProblem(""); try { await saveFile(source, path, fallback); } catch (e) { setProblem(message(e)); } finally { setBusy(false); } };
  return (
    <span className="cd-download">
      <Button tone={tone} size={size} busy={busy} onClick={() => void get()}><Download size={15} /> {children}</Button>
      {problem && <span className="file-problem" role="alert">{problem}</span>}
    </span>
  );
}

const standing = (u: UploadSummary): [("ok" | "wait" | "bad" | "mute"), string] => {
  if (u.undone) return ["mute", "Taken back"];
  switch (u.status) {
    case "checking": return ["wait", "Checking"];
    case "loading": return ["wait", "Loading"];
    case "undoing": return ["wait", "Taking back"];
    case "stopped": return ["bad", "Stopped"];
    case "failed": return ["bad", "Not checked"];
    case "checked": return ["wait", "Not loaded"];
    default: return ["ok", "Loaded"];
  }
};
const outcome = (u: UploadSummary) => {
  if (u.undone) return `${plural(u.undone.removed, "record")} removed${u.undone.keptCount ? `, ${u.undone.keptCount} kept` : ""}`;
  if (u.done) return [u.done.added && `${u.done.added.toLocaleString("en")} added`, u.done.changed && `${u.done.changed.toLocaleString("en")} changed`, u.counts.problem + u.done.failed && `${(u.counts.problem + u.done.failed).toLocaleString("en")} not loaded`].filter(Boolean).join(", ") || "Nothing to add";
  return [u.counts.new && `${u.counts.new.toLocaleString("en")} new`, u.counts.change && `${u.counts.change.toLocaleString("en")} with changes`, u.counts.problem && `${u.counts.problem.toLocaleString("en")} with problems`].filter(Boolean).join(", ") || "Nothing new";
};

export function CompanyData({ source, heading = true }: { source: Source; heading?: boolean }) {
  const client = useQueryClient();
  const key = ["company-data", source.key];
  const info = useQuery({ queryKey: key, queryFn: () => source.get<Info>(""), refetchInterval: (q) => (q.state.data?.uploads.some(working) ? 3000 : false) });
  const [open, setOpen] = useState<string | null>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [lists, setLists] = useState<{ busy: boolean; said: string }>({ busy: false, said: "" });
  const refresh = () => void client.invalidateQueries({ queryKey: key });

  if (open) return (
    <div className="desk cd">
      <div><button type="button" className="link-btn cd-back" onClick={() => { setOpen(null); refresh(); }}><ChevronLeft size={16} /> Company data</button></div>
      <UploadView source={source} id={open} kinds={info.data?.kinds ?? []} onSent={(u) => setOpen(u.id)} onGone={() => { setOpen(null); refresh(); }} />
    </div>
  );
  const head = heading && (
    <header className="masters-head">
      <div className="masters-title">
        <h2>Company data</h2>
        <p>Put your customers, places, goods, trucks, trailers, drivers, routes and contracts into the app with one Excel file. You see what every row would do before anything is saved.</p>
      </div>
    </header>
  );
  if (info.isLoading) return <div className="desk cd">{head}<p className="muted">Loading…</p></div>;
  if (!info.data) return <div className="desk cd">{head}<Empty title="Company data could not be shown"><span>{message(info.error)}</span><Button onClick={() => void info.refetch()}>Try again</Button></Empty></div>;
  const { kinds, missingLists, canAddLists, uploads } = info.data;
  const more = kinds.filter((k) => !k.usual);
  const masters = extra.length ? `&masters=${[...kinds.filter((k) => k.usual).map((k) => k.master), ...extra].join(",")}` : "";
  const addLists = async () => {
    setLists({ busy: true, said: "" });
    try {
      const r = await source.addLists!();
      setLists({ busy: false, said: r.failed.length ? `Added ${r.created}. Not added: ${r.failed.join(" ")}` : `Added ${r.created} records to the usual lists. Download the workbook now to choose from them.` });
      void client.invalidateQueries();
    } catch (e) { setLists({ busy: false, said: message(e) }); }
  };
  return (
    <div className="desk cd">
      {head}
      {missingLists.length > 0 && (
        <div className="setup-usual">
          <p><strong>First, the lists to choose from.</strong> {missingLists.join(", ")}: the workbook has you choose from these, and the company has none yet. Add the usual ones and change them as you like.{!(source.addLists && canAddLists) && " Someone who can change the company's settings can add them under Ready for a first trip."}</p>
          {source.addLists && canAddLists && <Button size="sm" tone="primary" busy={lists.busy} onClick={() => void addLists()}><ListPlus size={14} /> Add the usual lists</Button>}
        </div>
      )}
      {lists.said && <p className="muted small" role="status">{lists.said}</p>}

      <SettingsSection title="1. Get the workbook" description="It opens in Excel, Google Sheets or LibreOffice. The first sheet explains how to fill it in; then there is a sheet for each kind of record, with an example and lists to choose from.">
        <div className="cd-body">
          <div className="cd-actions">
            <DownloadButton source={source} path={`/workbook?filled=false${masters}`} fallback="Company-workbook.xlsx" tone="primary">Download the empty workbook</DownloadButton>
            {source.may.takeOut && <DownloadButton source={source} path={`/workbook?filled=true${masters}`} fallback="Company-data.xlsx">Download it with today's data</DownloadButton>}
          </div>
          <p className="muted small">With today's data, you can correct or complete what is already in the app and send it back.</p>
          {more.length > 0 && (choosing ? (
            <div className="cd-more">
              <span className="field-label">Also include these lists</span>
              <ChoiceChips label="Also include these lists" value={extra} onChange={setExtra} options={more.map((k) => ({ value: k.master, label: k.label }))} />
            </div>
          ) : <button type="button" className="link-btn" onClick={() => setChoosing(true)}>Include other lists, such as towns or vehicle types</button>)}
        </div>
      </SettingsSection>

      <SettingsSection title="2. Send it back" description="The filled-in workbook, or a list you already have in your own format: the app works out which column is which, and you can correct it.">
        <div className="cd-body">
          {source.may.send ? <SendFile source={source} onSent={(u) => { refresh(); setOpen(u.id); }} /> : <p className="muted">Your role can look at the uploads but not send one.</p>}
        </div>
      </SettingsSection>

      <section className="cd-history">
        <h3>Files sent</h3>
        {uploads.length ? (
          <div className="table-frame">
            <table className="table">
              <thead><tr><th>File</th><th>Sent</th><th>By</th><th>What it did</th><th>Status</th><th /></tr></thead>
              <tbody>
                {uploads.map((u) => { const [tone, word] = standing(u); return (
                  <tr key={u.id} className="clickable" onClick={() => setOpen(u.id)}>
                    <td>{u.name}</td><td>{moment(u.at)}</td><td>{u.byName}</td><td>{working(u) ? "…" : outcome(u)}</td><td><Status tone={tone}>{word}</Status></td>
                    <td><Button size="sm" onClick={(e) => { e.stopPropagation(); setOpen(u.id); }}>Open</Button></td>
                  </tr>
                ); })}
              </tbody>
            </table>
          </div>
        ) : <p className="muted">No file sent yet. Every file stays here with who sent it, what it changed, and a way to take it back.</p>}
      </section>
    </div>
  );
}
