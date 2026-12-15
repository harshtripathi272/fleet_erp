import { useEffect, useRef, useState } from "react";
import { Button, Field } from "../ui/kit";
import type { FieldInfo, Kind, SheetInput, SheetState } from "./source";

/**
 * Which column of somebody's sheet is which of ours. The app's guess is filled in; the person corrects it, and gives
 * one value for every row where the sheet has no column. Remembered once the file is loaded.
 */
const HOW: Record<string, string> = { guess: "Our guess, please check", remembered: "As last time" };

export function SheetMatching({ sheet, kinds, fields, busy, onSave, onClose }: { sheet: SheetState; kinds: Kind[]; fields: FieldInfo[]; busy: boolean; onSave: (input: SheetInput) => void; onClose: () => void }) {
  const [master, setMaster] = useState(sheet.master);
  const [headerRow, setHeaderRow] = useState(String(sheet.headerRow));
  const [paths, setPaths] = useState<Record<number, string>>(() => Object.fromEntries(sheet.headers.map((h) => [h.index, h.path])));
  const [fixed, setFixed] = useState<Record<string, string>>(sheet.fixed);
  // It opens below the list of sheets, which can be off the screen on a phone.
  const top = useRef<HTMLElement>(null);
  useEffect(() => { top.current?.scrollIntoView({ block: "nearest" }); }, []);
  // Another kind of record, or another heading row: the server reads the sheet again before its columns can be matched.
  const moved = master !== sheet.master || Number(headerRow) !== sheet.headerRow;
  const used = new Set(Object.values(paths).filter(Boolean));
  const name = used.has("$fullName");
  const missing = fields.filter((f) => f.required && !used.has(f.path) && !(name && /^(first|last)Name$/.test(f.path)));
  const others = Object.keys(fixed).filter((p) => !used.has(p) && !missing.some((f) => f.path === p)).map((p) => fields.find((f) => f.path === p)).filter((f): f is FieldInfo => Boolean(f));
  const save = () => onSave(moved
    ? { name: sheet.name, master, ...(master === sheet.master ? { headerRow: Number(headerRow) } : {}) }
    : { name: sheet.name, master, columns: sheet.headers.map((h) => ({ index: h.index, path: paths[h.index] ?? "" })), fixed: Object.fromEntries(Object.entries(fixed).filter(([p, v]) => v && !used.has(p))) });
  return (
    <section ref={top} className="cd-match" aria-label={`Columns of ${sheet.name}`}>
      <header>
        <h3>Columns of {sheet.name}</h3>
        <p className="muted">Say what each column is. Columns left out are not read. The app remembers this for your next file.</p>
      </header>
      <div className="grid-2">
        <Field label="This sheet holds">
          <select className="input" value={master} onChange={(e) => setMaster(e.target.value)}>
            {!master && <option value="">Choose…</option>}
            <optgroup label="The usual">{kinds.filter((k) => k.usual).map((k) => <option key={k.master} value={k.master}>{k.sheet}</option>)}</optgroup>
            <optgroup label="Other lists">{kinds.filter((k) => !k.usual).map((k) => <option key={k.master} value={k.master}>{k.sheet}</option>)}</optgroup>
          </select>
        </Field>
        <Field label="The column names are on row" hint="Count as Excel does, from the top of the sheet.">
          <input className="input" type="number" min={1} value={headerRow} onChange={(e) => setHeaderRow(e.target.value)} />
        </Field>
      </div>
      {!moved && sheet.master && <>
        {[...missing, ...others].length > 0 && (
          <div className="cd-fixed">
            <p><b>{missing.length ? "Still needed." : "The same for every row."}</b> {missing.length ? "Choose the column below, or write one value that holds for every row." : ""}</p>
            <div className="grid-2">
              {[...missing, ...others].map((f) => (
                <Field key={f.path} label={`${f.label}, the same for every row`}>
                  {f.options?.length ? (
                    <select className="input" value={fixed[f.path] ?? ""} onChange={(e) => setFixed({ ...fixed, [f.path]: e.target.value })}>
                      <option value="">Not set</option>
                      {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : <input className="input" value={fixed[f.path] ?? ""} onChange={(e) => setFixed({ ...fixed, [f.path]: e.target.value })} />}
                </Field>
              ))}
            </div>
          </div>
        )}
        <div className="table-frame">
          <table className="table cd-columns cd-stack">
            <thead><tr><th>Your column</th><th>In its cells</th><th>Is our</th><th /></tr></thead>
            <tbody>
              {sheet.headers.map((h) => (
                <tr key={h.index}>
                  <td>{h.text}</td>
                  <td className="muted" data-label="In its cells">{h.sample.join(", ") || "Empty"}</td>
                  <td>
                    <select className="input" aria-label={`What ${h.text} is`} value={paths[h.index] ?? ""} onChange={(e) => setPaths({ ...paths, [h.index]: e.target.value })}>
                      <option value="">Leave out</option>
                      {fields.map((f) => <option key={f.path} value={f.path} disabled={used.has(f.path) && paths[h.index] !== f.path}>{f.label}{f.required ? " (needed)" : ""}</option>)}
                    </select>
                  </td>
                  <td className="muted small">{paths[h.index] === h.path && h.path ? HOW[h.how] ?? "" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>}
      <footer className="cd-load-actions">
        {sheet.master && !sheet.skip && <Button tone="quiet" onClick={() => onSave({ name: sheet.name, skip: true })}>Leave this sheet out</Button>}
        <Button onClick={onClose}>Cancel</Button>
        <Button tone="primary" busy={busy} disabled={!master || !(Number(headerRow) >= 1)} onClick={save}>{moved ? "Read the sheet again" : "Check again"}</Button>
      </footer>
    </section>
  );
}
