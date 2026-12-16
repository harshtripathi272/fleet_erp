import { Fragment, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowLeft, ArrowUp, ChevronDown, ChevronUp, GripVertical, Plus, Search, Undo2 } from "lucide-react";
import { api } from "../api/client";
import type { Rec } from "../api/adapter";
import { FieldEditor, type FieldSpec } from "../masters/FieldEditor";
import { fieldType } from "../masters/fieldTypes";
import { label as wordsFor } from "../masters/history";
import { OPERATIONAL_RECORDS } from "../masters/MastersScreen";
import { Button, Drawer, Field, SettingRow, SettingsSection, Status, Switch } from "../ui/kit";
import { RemoveButton, useSetUp } from "./context";

/**
 * The heart of setting up a company: its masters. Each company keeps different records with different fields, so
 * every master can be renamed, hidden and reshaped here, fields added to it, and whole new masters made. All of it
 * goes in the company file, so the system built here is the system the package deploys. Leaving a master alone
 * keeps the usual one, and only what differs is stored.
 */

type Layout = { entity: string; master: Rec; sections: string[]; fields: Rec[]; choices: Rec[] };
const blank = (entity: string): Layout => ({ entity, master: {}, sections: [], fields: [], choices: [] });
const SKIP = new Set(["custom", "externalRefs", "attachments", "version"]);
const designable = (f: Rec) => f.entered && f.group === "master" && !f.hidden && !SKIP.has(String(f.path).split(".")[0]);
const depth = (path: string) => path.split(".").length - 1;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** Removing here changes the set-up's answers; what a company already has stays until it's removed on its own screen. */
const STAYS = "The company already has it, so it stays in the app until it's removed there.";
const changed = (l?: Layout) => Boolean(l && (Object.keys(l.master ?? {}).length || l.sections?.length || l.fields?.length || l.choices?.length));

export function MastersStep() {
  const { file, set, err, info } = useSetUp();
  const defsQuery = useQuery({ queryKey: ["setup-masters"], queryFn: () => api<Rec[]>("/setup-kit/masters"), staleTime: 60_000 });
  const m = (file.masters ?? {}) as { layouts?: Layout[]; fields?: Rec[]; customMasters?: Rec[]; lists?: Rec[] };
  const layouts = m.layouts ?? [];
  const fields = m.fields ?? [];
  const customMasters = m.customMasters ?? [];
  const [selected, setSelectedKey] = useState("drivers");
  // On a phone the list and a master are each a page of their own.
  const [opened, setOpened] = useState(false);
  const setSelected = (key: string) => { setSelectedKey(key); setOpened(true); window.scrollTo({ top: 0 }); };
  const [search, setSearch] = useState("");
  const [makingMaster, setMakingMaster] = useState<number | "new" | null>(null);
  const areas = file.areas as string[] | undefined;

  const defs = useMemo(() => (defsQuery.data ?? []).filter((d) => d.key !== "custom-records" && d.key !== "custom-masters" && d.key !== "field-definitions" && (!d.module || !areas || areas.includes(String(d.module)))), [defsQuery.data, areas]);
  const groups = useMemo(() => {
    const out = new Map<string, Rec[]>();
    for (const d of defs) {
      const name = layouts.find((l) => l.entity === d.key)?.master?.label ?? d.label;
      if (search && !`${name} ${d.description}`.toLowerCase().includes(search.toLowerCase())) continue;
      out.set(String(d.group), [...(out.get(String(d.group)) ?? []), d]);
    }
    return [...out];
  }, [defs, layouts, search]);
  if (defsQuery.error) return <div className="su-note bad">Couldn't load the masters. {(defsQuery.error as Error).message} <button type="button" className="link-btn" onClick={() => void defsQuery.refetch()}>Try again</button></div>;
  if (defsQuery.isLoading) return <p className="muted">Loading the masters…</p>;

  const def = defs.find((d) => d.key === selected);
  const record = OPERATIONAL_RECORDS.find((r) => r.key === selected);
  // By its code, not its place in the list, so removing one never moves the selection to another.
  const customAt = selected.startsWith("own:") ? customMasters.findIndex((c) => c.code === selected.slice(4)) : -1;
  const had = (part: "customMasters" | "fields", same: (x: Rec) => boolean) => (((info.file.masters as Rec | undefined)?.[part] ?? []) as Rec[]).some(same);
  /** What would be left pointing at nothing if this master went. */
  const linksTo = (code: string) => [
    ...fields.filter((f) => f.referenceMaster === code).map((f) => `"${String(f.label)}"`),
    ...customMasters.filter((c) => c.code !== code).flatMap((c) => ((c.fields ?? []) as Rec[]).filter((f) => f.referenceMaster === code).map((f) => `"${String(f.label)}" on ${String(c.name)}`)),
  ];
  const layoutOf = (entity: string) => layouts.find((l) => l.entity === entity) ?? blank(entity);
  const setLayout = (next: Layout) => {
    const rest = layouts.filter((l) => l.entity !== next.entity);
    set("masters", { ...m, layouts: changed(next) ? [...rest, next] : rest });
  };
  const setFields = (next: Rec[]) => set("masters", { ...m, fields: next });
  const count = (entity: string) => fields.filter((f) => f.entity === entity).length;
  const changedCount = new Set([...layouts.filter(changed).map((l) => l.entity), ...fields.map((f) => String(f.entity))]).size + customMasters.length;

  return (
    <div className="su-stack">
      <p className={`su-lead ${opened ? "su-wide-only" : ""}`}>
        {changedCount ? `${changedCount} changed so far. ` : "Everything starts as the usual masters, ready to use. "}
        Choose a master to see its fields. Rename what this company calls differently, hide what it doesn't use, and add what's missing. Whatever you leave alone keeps working as it is.
      </p>
      {err("masters") && <p className="su-note bad">{err("masters")}</p>}
      <div className={`su-designer ${opened ? "opened" : ""}`}>
        <nav className="su-master-list" aria-label="Masters">
          <label className="search">
            <Search size={15} aria-hidden />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a master" aria-label="Find a master" />
          </label>
          <section>
            <h3>The company's own</h3>
            {customMasters.map((c) => (
              <button key={String(c.code)} className={selected === `own:${String(c.code)}` ? "on" : ""} onClick={() => setSelected(`own:${String(c.code)}`)}>
                <span>{String(c.name)}</span>{!had("customMasters", (x) => x.code === c.code) && <small>New</small>}
              </button>
            ))}
            <button className="su-add-master" onClick={() => setMakingMaster("new")}><Plus size={14} /> Add a master</button>
          </section>
          {groups.map(([group, list]) => (
            <section key={group}>
              <h3>{group}</h3>
              {list.map((d) => {
                const l = layoutOf(String(d.key));
                const own = count(String(d.key));
                return (
                  <button key={String(d.key)} className={selected === d.key ? "on" : ""} onClick={() => setSelected(String(d.key))}>
                    <span className={l.master?.hidden ? "off" : ""}>{String(l.master?.label ?? d.label)}</span>
                    {(changed(l) || own > 0) && <small>{l.master?.hidden ? "Hidden" : own ? `+${own}` : "Changed"}</small>}
                  </button>
                );
              })}
            </section>
          ))}
          {!search && (
            <section>
              <h3>Trips and money</h3>
              {OPERATIONAL_RECORDS.map((r) => (
                <button key={r.key} className={selected === r.key ? "on" : ""} onClick={() => setSelected(r.key)}>
                  <span>{r.label}</span>{count(r.key) > 0 && <small>+{count(r.key)}</small>}
                </button>
              ))}
            </section>
          )}
        </nav>
        <div className="su-master-main" key={selected}>
          <button type="button" className="link-btn su-back" onClick={() => setOpened(false)}><ArrowLeft size={14} aria-hidden /> All masters</button>
          {def && <MasterDesigner def={def} layout={layoutOf(String(def.key))} onLayout={setLayout} fields={fields} onFields={setFields} defs={defs} />}
          {record && <RecordFields record={record} fields={fields} onFields={setFields} defs={defs} />}
          {customAt >= 0 && customMasters[customAt] && (
            <OwnMaster master={customMasters[customAt]!} onEdit={() => setMakingMaster(customAt)} linked={linksTo(String(customMasters[customAt]!.code))} stays={had("customMasters", (x) => x.code === customMasters[customAt]!.code)}
              onRemove={() => { setSelectedKey("drivers"); setOpened(false); set("masters", { ...m, customMasters: customMasters.filter((_, i) => i !== customAt) }); }} />
          )}
        </div>
      </div>
      {makingMaster !== null && (
        <MasterDrawer master={makingMaster === "new" ? undefined : customMasters[makingMaster]} defs={defs} taken={customMasters.map((c) => String(c.code))} onClose={() => setMakingMaster(null)}
          onSave={(next) => {
            const list = makingMaster === "new" ? [...customMasters, next] : customMasters.map((c, i) => (i === makingMaster ? next : c));
            set("masters", { ...m, customMasters: list });
            setSelected(`own:${String(next.code)}`);
            setMakingMaster(null);
          }} />
      )}
    </div>
  );
}

/* ---------- One built-in master ---------- */

function MasterDesigner({ def, layout, onLayout, fields, onFields, defs }: { def: Rec; layout: Layout; onLayout: (l: Layout) => void; fields: Rec[]; onFields: (f: Rec[]) => void; defs: Rec[] }) {
  const [newSection, setNewSection] = useState("");
  const dragged = useRef<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (path: string) => setOpen((was) => { const next = new Set(was); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const list = useMemo(() => ((def.fields as Rec[]) ?? []).filter(designable), [def.fields]);
  const entry = (path: string): Rec => layout.fields.find((f) => f.path === path) ?? { path };
  const setField = (path: string, change: Rec) => {
    const next = { ...entry(path), ...change };
    const empty = Object.entries(next).every(([k, v]) => k === "path" || v === undefined || v === "" || v === false);
    onLayout({ ...layout, fields: [...layout.fields.filter((f) => f.path !== path), ...(empty ? [] : [next])] });
  };
  const ordered = [...list].sort((a, b) => Number(entry(a.path).order ?? a.order ?? 0) - Number(entry(b.path).order ?? b.order ?? 0));
  const siblings = (path: string) => ordered.filter((f) => depth(f.path) === depth(path) && String(f.path).split(".").slice(0, -1).join(".") === path.split(".").slice(0, -1).join("."));
  /** Writes the new order for a group of neighbours; each keeps its other settings. */
  const reorder = (rows: Rec[]) => {
    const out = [...layout.fields];
    rows.forEach((f, k) => {
      const at = out.findIndex((x) => x.path === f.path);
      const value = { ...(at >= 0 ? out[at]! : { path: String(f.path) }), order: k * 10 };
      if (at >= 0) out[at] = value; else out.push(value);
    });
    onLayout({ ...layout, fields: out });
  };
  const move = (path: string, by: number) => {
    const rows = siblings(path);
    const i = rows.findIndex((f) => f.path === path);
    const j = i + by;
    if (j < 0 || j >= rows.length) return;
    [rows[i], rows[j]] = [rows[j]!, rows[i]!];
    reorder(rows);
  };
  const dropOn = (path: string) => {
    const from = dragged.current;
    dragged.current = null;
    if (!from || from === path) return;
    const rows = siblings(path);
    const i = rows.findIndex((f) => f.path === from);
    const j = rows.findIndex((f) => f.path === path);
    if (i < 0 || j < 0) return;
    const [row] = rows.splice(i, 1);
    rows.splice(j, 0, row!);
    reorder(rows);
  };
  const own = fields.filter((f) => f.entity === def.key);
  const hidden = Boolean(layout.master?.hidden);
  const enums = ordered.filter((f) => Array.isArray(f.enum) && f.enum.length > 0);
  const locked = new Set((def.lockedChoices as string[] | undefined) ?? []);
  const setMaster = (change: Rec) => {
    const master = { ...layout.master, ...change };
    for (const k of Object.keys(master)) if (master[k] === undefined || master[k] === "") delete master[k];
    onLayout({ ...layout, master });
  };
  const singular = String(layout.master?.singular ?? def.singular ?? "record");

  return (
    <div className="su-stack">
      <header className="su-master-head">
        <div>
          <h2>{String(layout.master?.label ?? def.label)}</h2>
          <p>{String(layout.master?.description ?? def.description ?? "")}</p>
        </div>
        <span className="su-master-use"><span>Use it</span><Switch label={`Use ${String(def.label)}`} checked={!hidden} onChange={(on) => setMaster({ hidden: on ? undefined : true })} /></span>
      </header>
      {hidden && <p className="su-note">Hidden from the masters list. Anything that depends on it keeps working.</p>}

      <SettingsSection title="What it's called">
        <div className="su-pad grid-2">
          <Field label="Name" hint={`Usually "${String(def.codeLabel ?? def.label)}".`}><input className="input" placeholder={String(def.codeLabel ?? def.label)} value={String(layout.master?.label ?? "")} onChange={(e) => setMaster({ label: e.target.value })} /></Field>
          <Field label="One record is called" hint={`Used in "New ${singular.toLowerCase()}".`}><input className="input" placeholder={String(def.codeSingular ?? def.singular)} value={String(layout.master?.singular ?? "")} onChange={(e) => setMaster({ singular: e.target.value })} /></Field>
        </div>
      </SettingsSection>

      {def.customFieldsAllowed !== false && (
        <OwnFields entity={String(def.key)} title="The company's own fields" text={`Whatever else this company keeps on ${String(def.label).toLowerCase()}. They work like built-in ones: in the form, lists, search and the import template.`} fields={own} all={fields} onFields={onFields} defs={defs} />
      )}

      <SettingsSection title="Built-in fields" description="Drag to reorder. Fields the app itself needs can be renamed and moved, but not hidden or made optional.">
        <div className="cust-table-wrap su-table">
          <table className="cust-table su-field-table">
            <thead><tr><th aria-label="Move" /><th>Field</th><th>Shown</th><th>Required</th><th>In list</th><th aria-label="More" /></tr></thead>
            <tbody>
              {ordered.filter((f) => depth(f.path) === 0 || open.has(String(f.path).split(".").slice(0, -1).join("."))).map((f) => {
                const l = entry(f.path);
                const fixed = Boolean(f.systemRequired);
                const insideList = String(f.path).split(".").length > 1 && ordered.some((p) => p.array && String(f.path).startsWith(`${p.path}.`));
                const name = String(f.codeLabel ?? f.label);
                const inner = ordered.filter((c) => String(c.path).startsWith(`${f.path}.`) && depth(c.path) === depth(f.path) + 1).length;
                const expanded = open.has(f.path);
                return (
                  <Fragment key={f.path}>
                    <tr className={`${depth(f.path) ? "cust-child" : ""} ${l.hidden ? "su-row-off" : ""}`} draggable onDragStart={() => { dragged.current = f.path; }} onDragOver={(e) => e.preventDefault()} onDrop={() => dropOn(f.path)}>
                      <td className="su-grip">
                        <GripVertical size={15} aria-hidden />
                        <span className="su-grip-buttons">
                          <button type="button" className="icon-btn" aria-label={`Move ${name} up`} onClick={() => move(f.path, -1)}><ArrowUp size={13} /></button>
                          <button type="button" className="icon-btn" aria-label={`Move ${name} down`} onClick={() => move(f.path, 1)}><ArrowDown size={13} /></button>
                        </span>
                      </td>
                      <td className="su-field-name"><input className="input" aria-label={`Name of ${name}`} placeholder={name} value={String(l.label ?? "")} onChange={(e) => setField(f.path, { label: e.target.value || undefined })} /></td>
                      <td><Switch label={`Show ${name}`} checked={!l.hidden} disabled={fixed} onChange={(on) => setField(f.path, { hidden: on ? undefined : true })} /></td>
                      <td><Switch label={`Require ${name}`} checked={fixed || Boolean(l.required)} disabled={fixed || insideList} onChange={(on) => setField(f.path, { required: on || undefined })} /></td>
                      <td>{depth(f.path) === 0 && <Switch label={`Show ${name} as a list column`} checked={Boolean(l.column)} onChange={(on) => setField(f.path, { column: on || undefined })} />}</td>
                      <td><button type="button" className="su-more" aria-expanded={expanded} onClick={() => toggle(f.path)}>{inner ? `${inner} inside` : "More"} {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}</button></td>
                    </tr>
                    {expanded && (
                      <tr className="su-field-more">
                        <td />
                        <td colSpan={5}>
                          <div className="grid-2">
                            <Field label="Hint" hint="Shown under the field."><input className="input" placeholder={String(f.hint ?? "")} value={String(l.hint ?? "")} onChange={(e) => setField(f.path, { hint: e.target.value || undefined })} /></Field>
                            {depth(f.path) === 0 && layout.sections.length > 0 && (
                              <Field label="Section">
                                <select className="input" value={String(l.section ?? "")} onChange={(e) => setField(f.path, { section: e.target.value || undefined })}>
                                  <option value="">Main</option>
                                  {layout.sections.map((x) => <option key={x} value={x}>{x}</option>)}
                                </select>
                              </Field>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <SettingRow title="Sections" description="Groups of fields in the form, in this order. Add one, then choose it under More on a field.">
          <div className="cust-sections">
            {layout.sections.map((s) => (
              <SectionChip key={s} name={s} fields={layout.fields.filter((f) => f.section === s).length} onRemove={() => onLayout({ ...layout, sections: layout.sections.filter((x) => x !== s), fields: layout.fields.map((f) => (f.section === s ? { ...f, section: undefined } : f)) })} />
            ))}
            <span className="cust-add">
              <input className="input" placeholder="e.g. Next of kin" value={newSection} onChange={(e) => setNewSection(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && newSection.trim() && !layout.sections.includes(newSection.trim())) { onLayout({ ...layout, sections: [...layout.sections, newSection.trim()] }); setNewSection(""); } }} />
              <Button size="sm" disabled={!newSection.trim() || layout.sections.includes(newSection.trim())} onClick={() => { onLayout({ ...layout, sections: [...layout.sections, newSection.trim()] }); setNewSection(""); }}>Add</Button>
            </span>
          </div>
        </SettingRow>
      </SettingsSection>

      {enums.length > 0 && (
        <SettingsSection title="Lists of choices" description="Rename choices, and stop offering ones this company doesn't use. Records that already hold one keep it.">
          {enums.map((f) => {
            const values = (layout.choices.find((c) => c.path === f.path)?.values ?? []) as Rec[];
            const isLocked = locked.has(f.path);
            const setChoice = (value: string, change: Rec) => {
              const was = values.find((v) => v.value === value) ?? { value };
              const next = [...values.filter((v) => v.value !== value), { ...was, ...change }].filter((v) => v.label || v.retired);
              const choices = layout.choices.filter((c) => c.path !== f.path);
              onLayout({ ...layout, choices: next.length ? [...choices, { path: f.path, values: next }] : choices });
            };
            return (
              <div key={f.path} className="cust-choices su-choices">
                <h4>{String(f.label)}{isLocked && <span className="muted"> · the app acts on these, so they can be renamed but not removed</span>}</h4>
                {(f.enum as string[]).map((v) => {
                  const c = values.find((x) => x.value === v);
                  const name = String((f.codeChoiceLabels as Rec | undefined)?.[v] ?? wordsFor(v));
                  return (
                    <div key={v} className="cust-choice">
                      <input className="input" aria-label={`Name of ${name}`} placeholder={name} value={String(c?.label ?? "")} onChange={(e) => setChoice(v, { label: e.target.value || undefined })} />
                      <Switch label={`Offer ${name}`} checked={!c?.retired} disabled={isLocked} onChange={(on) => setChoice(v, { retired: on ? undefined : true })} />
                    </div>
                  );
                })}
              </div>
            );
          })}
        </SettingsSection>
      )}
      {(changedLayout(layout) || own.length > 0) && (
        <UndoAll name={String(def.codeLabel ?? def.label).toLowerCase()} own={own.length} onUndo={() => { onLayout(blank(layout.entity)); onFields(fields.filter((f) => f.entity !== def.key)); }} />
      )}
    </div>
  );
}
const changedLayout = changed;

/** Asked twice when fields sit in it (#325); they go back to the main part of the form. */
function SectionChip({ name, fields, onRemove }: { name: string; fields: number; onRemove: () => void }) {
  const [asking, setAsking] = useState(false);
  if (asking) return (
    <span className="su-confirm" role="alertdialog" aria-label={`Remove section ${name}?`}>
      <span>Remove {name}? {plural(fields, "field")} in it {fields === 1 ? "goes" : "go"} back to the main section.</span>
      <span className="su-actions"><Button size="sm" autoFocus onClick={() => setAsking(false)}>Keep it</Button><Button size="sm" tone="danger" onClick={onRemove}>Remove</Button></span>
    </span>
  );
  return <span className="chip">{name}<button type="button" aria-label={`Remove section ${name}`} onClick={() => (fields ? setAsking(true) : onRemove())}>×</button></span>;
}
function UndoAll({ name, own, onUndo }: { name: string; own: number; onUndo: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <div><Button tone="quiet" onClick={() => setAsking(true)}><Undo2 size={14} /> Back to the usual {name}</Button></div>;
  return (
    <div className="su-confirm" role="alertdialog" aria-label={`Back to the usual ${name}?`}>
      <span>Every change to {name} here is undone{own ? `, and ${plural(own, "field")} of the company's own ${own === 1 ? "is" : "are"} removed` : ""}.</span>
      <span className="su-actions"><Button size="sm" autoFocus onClick={() => setAsking(false)}>Keep the changes</Button><Button size="sm" tone="danger" onClick={() => { setAsking(false); onUndo(); }}>Undo them</Button></span>
    </div>
  );
}

/* ---------- A trip or money record: only the company's fields, each asked at a step ---------- */

function RecordFields({ record, fields, onFields, defs }: { record: (typeof OPERATIONAL_RECORDS)[number]; fields: Rec[]; onFields: (f: Rec[]) => void; defs: Rec[] }) {
  return (
    <div className="su-stack">
      <header className="su-master-head"><div><h2>{record.label}</h2><p>Add what this company records along the way. Each field is asked at the step you choose, by the office or the driver, and can print on the trip sheet or the driver's statement.</p></div></header>
      <OwnFields entity={record.key} title="The company's own fields" fields={fields.filter((f) => f.entity === record.key)} all={fields} onFields={onFields} defs={defs} steps={record.steps} />
    </div>
  );
}

/* ---------- The company's own fields on any record ---------- */

function OwnFields({ entity, title, text, fields, all, onFields, defs, steps }: { entity: string; title: string; text?: string; fields: Rec[]; all: Rec[]; onFields: (f: Rec[]) => void; defs: Rec[]; steps?: { value: string; label: string }[] }) {
  const [editing, setEditing] = useState<Rec | "new" | null>(null);
  const { info } = useSetUp();
  const there = (f: Rec) => (((info.file.masters as Rec | undefined)?.fields ?? []) as Rec[]).some((x) => x.entity === entity && x.key === f.key);
  return (
    <SettingsSection title={title} description={text}>
      {fields.map((f) => {
        return (
          <SettingRow key={String(f.key)} title={<>{String(f.label)}{f.required ? <span className="status status-info area-early">Required</span> : null}</>} description={[fieldType(f.type)?.label, f.helpText, steps?.find((s) => s.value === f.placement)?.label && `Asked when ${String(steps.find((s) => s.value === f.placement)!.label).toLowerCase()}`].filter(Boolean).join(" · ")}>
            <span className="su-actions">
              <Button size="sm" onClick={() => setEditing(f)}>Change</Button>
              <RemoveButton what={String(f.label)} detail={there(f) ? STAYS : `Remove ${String(f.label)} and how it was set up?`} onRemove={() => onFields(all.filter((x) => x !== f))} />
            </span>
          </SettingRow>
        );
      })}
      <div className="su-pad"><Button onClick={() => setEditing("new")}><Plus size={15} /> Add a field</Button></div>
      {editing !== null && (
        <FieldDrawer field={editing === "new" ? undefined : editing} defs={defs} steps={steps} taken={fields.filter((f) => f !== editing).map((f) => String(f.key))} onClose={() => setEditing(null)}
          onSave={(next) => {
            const saved = { ...next, entity };
            onFields(editing === "new" ? [...all, saved] : all.map((x) => (x === editing ? saved : x)));
            setEditing(null);
          }} />
      )}
    </SettingsSection>
  );
}

/* ---------- Making one field: the same editor as Customise and the record's own form ---------- */

function FieldDrawer({ field, defs, steps, taken, onClose, onSave }: { field?: Rec; defs: Rec[]; steps?: { value: string; label: string }[]; taken: string[]; onClose: () => void; onSave: (f: Rec) => void }) {
  const [placement, setPlacement] = useState(String(field?.placement ?? steps?.[0]?.value ?? ""));
  const [askedOf, setAskedOf] = useState(String(field?.askedOf ?? "office"));
  const lists = useQuery({ queryKey: ["lists-for-fields"], queryFn: () => api<Rec[]>("/lists", { query: { status: "active", limit: 100 } }) });
  const { file, set } = useSetUp();
  const save = (spec: FieldSpec) => {
    const { listId, ...rest } = spec as Rec;
    const out: Rec = { ...rest };
    // A list is named by its code in the company file: ids mean nothing on another copy, and it travels with the file.
    const list = listId ? lists.data?.find((l) => l.id === listId) : undefined;
    if (field?.listCode && !listId) out.listCode = field.listCode;
    if (list) {
      out.listCode = list.code;
      const known = ((file.masters?.lists ?? []) as Rec[]);
      if (!known.some((l) => l.code === list.code)) set("masters.lists", [...known, { code: list.code, name: list.name, ...(list.description ? { description: list.description } : {}), values: ((list.values ?? []) as Rec[]).map((v) => ({ value: v.value, label: v.label })) }]);
    }
    if (steps) { out.placement = placement; out.askedOf = askedOf; if (field?.printOn) out.printOn = field.printOn; }
    onSave(out);
  };
  return (
    <Drawer open title={field ? `Change ${String(field.label)}` : "Add a field"} onClose={onClose} width={720}>
      <FieldEditor initial={(field ?? {}) as FieldSpec} defs={defs} editing={Boolean(field)} takenKeys={taken} onSave={save} onCancel={onClose} saveLabel={field ? "Save field" : "Add field"}
        extra={steps && (
          <div className="grid-2">
            <Field label="Asked when">
              <select className="input" value={placement} onChange={(e) => setPlacement(e.target.value)}>{steps.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>
            </Field>
            <Field label="Answered by">
              <select className="input" value={askedOf} onChange={(e) => setAskedOf(e.target.value)}><option value="office">The office</option><option value="driver">The driver</option></select>
            </Field>
          </div>
        )} />
    </Drawer>
  );
}

/* ---------- A master of the company's own ---------- */

function OwnMaster({ master, linked, stays, onEdit, onRemove }: { master: Rec; linked: string[]; stays: boolean; onEdit: () => void; onRemove: () => void }) {
  const count = ((master.fields ?? []) as Rec[]).length;
  return (
    <div className="su-stack">
      <header className="su-master-head">
        <div><h2>{String(master.name)}</h2><p>{String(master.description ?? "A master made for this company. It gets its own list, form and import, like any other.")}</p></div>
        <span className="su-actions"><Button onClick={onEdit}>Change</Button><RemoveButton size="md" what={String(master.name)} onRemove={onRemove}
          blocked={linked.length ? `${linked.join(", ")} ${linked.length === 1 ? "links" : "link"} to it. Remove ${linked.length === 1 ? "that field" : "those fields"} first.` : undefined}
          detail={stays ? STAYS : `Its ${plural(count, "field")} ${count === 1 ? "goes" : "go"} with it.`} /></span>
      </header>
      <div className="cust-table-wrap">
        <table className="cust-table">
          <thead><tr><th>Field</th><th>Holds</th><th>Required</th></tr></thead>
          <tbody>{((master.fields ?? []) as Rec[]).map((f) => (
            <tr key={String(f.key)}><td>{String(f.label)}{f.key === master.titleField && <> <Status tone="mute">Names each record</Status></>}</td><td>{fieldType(f.type)?.label}</td><td>{f.required ? "Yes" : "No"}</td></tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

function MasterDrawer({ master, defs, taken, onClose, onSave }: { master?: Rec; defs: Rec[]; taken: string[]; onClose: () => void; onSave: (m: Rec) => void }) {
  const [name, setName] = useState(String(master?.name ?? ""));
  const [description, setDescription] = useState(String(master?.description ?? ""));
  const [fields, setFields] = useState<Rec[]>((master?.fields ?? [{ key: "name", label: "Name", type: "text", required: true }]) as Rec[]);
  const [titleField, setTitleField] = useState(String(master?.titleField ?? "name"));
  const [editing, setEditing] = useState<Rec | "new" | null>(null);
  const plain = name.trim().toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  // A name in another script still gets a code: the next free number.
  const code = master ? String(master.code) : /[a-z0-9]/.test(plain) || !name.trim() ? plain : `master-${[1, 2, 3, 4, 5, 6, 7, 8, 9].find((n) => !taken.includes(`master-${n}`)) ?? taken.length + 1}`;
  const clash = !master && taken.includes(code);
  const problem = !name.trim() ? "" : clash ? "A master with this name already exists." : !/^[a-z][a-z0-9-]{1,39}$/.test(code) ? "The name should start with a letter." : !fields.length ? "Add at least one field." : undefined;
  if (editing !== null) {
    return <FieldDrawer field={editing === "new" ? undefined : editing} defs={defs} taken={fields.filter((f) => f !== editing).map((f) => String(f.key))} onClose={() => setEditing(null)}
      onSave={(f) => { setFields(editing === "new" ? [...fields, f] : fields.map((x) => (x === editing ? f : x))); setEditing(null); }} />;
  }
  return (
    <Drawer open title={master ? `Change ${String(master.name)}` : "Add a master"} onClose={onClose} width={720}
      footer={<><span className="su-drawer-problem">{problem}</span><Button tone="quiet" onClick={onClose}>Cancel</Button><Button tone="primary" disabled={!name.trim() || Boolean(problem)} onClick={() => onSave({ code, name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), titleField: fields.some((f) => f.key === titleField) ? titleField : String(fields[0]!.key), fields })}>{master ? "Save master" : "Add master"}</Button></>}>
      <div className="su-stack">
        <p className="su-lead">A list of records this company keeps that the app doesn't already have: health cards, permits, weighbridges, anything. Its fields can link to the app's own masters, like trucks and drivers, but not yet to another master made here.</p>
        <Field label="Name *"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Health cards" /></Field>
        <Field label="What it's for"><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        <SettingsSection title="Its fields">
          {fields.map((f) => (
            <SettingRow key={String(f.key)} title={<>{String(f.label)}{f.required ? <span className="status status-info area-early">Required</span> : null}</>} description={fieldType(f.type)?.label}>
              <span className="su-actions">
                <Button size="sm" onClick={() => setEditing(f)}>Change</Button>
                <RemoveButton what={String(f.label)} blocked={fields.length === 1 ? "A master needs at least one field." : undefined} detail={`Remove ${String(f.label)} and how it was set up?`} onRemove={() => setFields(fields.filter((x) => x !== f))} />
              </span>
            </SettingRow>
          ))}
          <div className="su-pad"><Button onClick={() => setEditing("new")}><Plus size={15} /> Add a field</Button></div>
        </SettingsSection>
        <Field label="Each record is known by" hint="The field shown wherever a record is listed or linked to.">
          <select className="input" value={titleField} onChange={(e) => setTitleField(e.target.value)}>{fields.map((f) => <option key={String(f.key)} value={String(f.key)}>{String(f.label)}</option>)}</select>
        </Field>
      </div>
    </Drawer>
  );
}
