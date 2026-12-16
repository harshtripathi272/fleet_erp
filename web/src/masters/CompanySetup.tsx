import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Circle, FileSpreadsheet, ListPlus, Upload } from "lucide-react";
import { api } from "../api/client";
import type { Rec } from "../api/adapter";
import { useApp } from "../store";
import { Button, Empty, Status } from "../ui/kit";
import { ImportDialog } from "./ImportDialog";

/**
 * "Set up the company" (issue #45): what a new company still needs before its first trip, in the order to do
 * it, with each step's records counted and a way to add them, by hand or from a spreadsheet (#41).
 */

interface Check { key: string; label: string; why: string; master?: string; required: boolean; count: number; min: number; done: boolean; usual?: boolean; setUp?: boolean }
interface Readiness { ready: boolean; missing: string[]; checks: Check[]; usualListsMissing?: boolean; needsSetUp?: boolean }

// Fresh on every visit: records are added on other pages (masters, import), and the steps should show it.
export const useReadiness = () => useQuery({ queryKey: ["readiness"], queryFn: () => api<Readiness>("/meta/readiness"), staleTime: 0, refetchOnMount: "always" });

export function CompanySetup({ defs, onOpen }: { defs: Rec[]; onOpen: (key: string) => void }) {
  const readiness = useReadiness();
  const owner = useApp().me.roles.includes("owner");
  const [importing, setImporting] = useState<Rec | null>(null);
  const [adding, setAdding] = useState<string>("");
  const queries = useQueryClient();
  if (readiness.error && !readiness.data) return (
    <Empty title="Couldn't check what's set up"><p>{(readiness.error as Error).message}</p><Button busy={readiness.isFetching} onClick={() => void readiness.refetch()}>Try again</Button></Empty>
  );
  if (!readiness.data) return <p className="muted">Checking what's set up…</p>;
  const { ready, missing, checks, needsSetUp } = readiness.data;
  const byKey = new Map(defs.map((d) => [String(d.key), d]));
  /** The usual lists (#116): payment methods, vehicle types and the rest every transport company has. */
  const addUsual = async () => {
    setAdding("Adding…");
    try {
      const r = await api<{ created: number; failed: string[] }>("/meta/starter-lists", { method: "POST", body: {} });
      setAdding(r.failed.length ? `Added ${r.created}. Not added: ${r.failed.join(" ")}` : `Added ${r.created} records. Change any of them from its screen.`);
      void queries.invalidateQueries();
    } catch (e) { setAdding((e as Error).message); }
  };
  const step = (c: Check, i: number) => {
    const def = c.master ? byKey.get(c.master) : undefined;
    const importable = Boolean(def?.permissions?.create && !def?.managed?.create);
    return (
      <li key={c.key} className={c.done ? "setup-step done" : "setup-step"}>
        {c.done ? <CheckCircle2 className="setup-icon ok" size={20} aria-label="Done" /> : <Circle className="setup-icon" size={20} aria-label="To do" />}
        <div className="setup-text">
          <strong>{i + 1}. {c.label}{!c.required && <span className="muted"> · optional</span>}</strong>
          <span className="setup-why">{c.why}</span>
          {c.master && <span className="setup-count">{c.count === 0 ? "None yet" : `${c.count} ${c.count === 1 ? "record" : "records"}`}{c.min > 1 && !c.done ? ` (at least ${c.min})` : ""}</span>}
        </div>
        {c.setUp && !c.done ? <span className="muted small">Comes with the set-up</span> : <div className="row-actions">
          <Button size="sm" onClick={() => onOpen(c.master ?? "company")}>Open</Button>
          {importable && <Button size="sm" onClick={() => setImporting(def!)}><Upload size={14} /> Import</Button>}
        </div>}
      </li>
    );
  };
  return (
    <div className="desk">
      <header className="masters-head">
        <div className="masters-title">
          <h2>Ready for a first trip</h2>
          <p>Everything a first trip needs, in the order to add it. Any step can be done later.</p>
        </div>
      </header>
      <p className={ready ? "setup-banner ok" : "setup-banner"}>
        {ready
          ? <><Status tone="ok">Ready</Status> Everything a first trip needs is in place.</>
          : <><Status tone="wait">Not ready</Status> Still needed for a first trip: {missing.join(", ")}.</>}
      </p>
      {needsSetUp && (
        <div className="setup-usual">
          <p><strong>Start with the company's set-up.</strong> {owner ? "Choose the country and currency, and it adds them with the usual lists: payment methods, vehicle types, products and the rest. Only that first page is needed." : "The owner chooses its country and currency there, and the usual lists come with them. You can add places, customers, trucks and drivers meanwhile."}</p>
          {owner && <Button size="sm" tone="primary" onClick={() => { location.hash = "#set-up"; }}>Set up the company</Button>}
        </div>
      )}
      {!needsSetUp && readiness.data.usualListsMissing && (
        <div className="setup-usual">
          <p><strong>Start with the usual lists?</strong> Payment methods, vehicle types and makes, units, expense types, document types, numbering and approvals: what nearly every transport company uses. Nothing made up, and every one can be changed. Then add only your own places, customers, trucks and drivers.</p>
          <Button size="sm" tone="primary" busy={adding === "Adding…"} onClick={() => void addUsual()}><ListPlus size={14} /> Add the usual lists</Button>
        </div>
      )}
      {defs.some((d) => d.permissions?.create && !d.managed?.create) && (
        <div className="setup-usual">
          <p><strong>Have your lists in Excel?</strong> Send your places, customers, trucks, drivers, routes and contracts all at once, with one workbook to fill in or the lists you already keep.</p>
          <Button size="sm" onClick={() => onOpen("company-data")}><FileSpreadsheet size={14} /> Company data</Button>
        </div>
      )}
      {adding && adding !== "Adding…" && <p className="muted small" role="status">{adding}</p>}
      <ol className="setup-steps">{checks.map(step)}</ol>
      {importing && <ImportDialog master={String(importing.key)} label={String(importing.label)} onClose={() => { setImporting(null); void readiness.refetch(); }} />}
    </div>
  );
}
