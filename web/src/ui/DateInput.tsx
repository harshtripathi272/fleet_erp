import { useEffect, useRef, useState } from "react";
import { CalendarDays } from "lucide-react";
import { regionalSettings } from "./format";

/**
 * A calendar date typed and shown in the company's own format (#253): the browser's date box follows the computer's
 * language, so a screen could show 02/12 in one place and mean another day in the next. `value` is YYYY-MM-DD or "".
 */
const ORDER = { "DD/MM/YYYY": ["d", "m", "y"], "MM/DD/YYYY": ["m", "d", "y"], "YYYY-MM-DD": ["y", "m", "d"] } as const;

const shown = (iso: string) => {
  const [y, m, d] = iso.split("-");
  if (!y || !m || !d) return "";
  const { dateFormat } = regionalSettings();
  return ORDER[dateFormat].map((p) => ({ y, m, d })[p]).join(dateFormat === "YYYY-MM-DD" ? "-" : "/");
};

/** What was typed as YYYY-MM-DD; "" for nothing; undefined while it isn't a date. */
export function readDate(text: string): string | undefined {
  if (!text.trim()) return "";
  const parts = text.trim().split(/\D+/).filter(Boolean);
  if (parts.length !== 3) return undefined;
  const by = Object.fromEntries(ORDER[regionalSettings().dateFormat].map((p, i) => [p, Number(parts[i])])) as Record<"d" | "m" | "y", number>;
  const year = by.y < 100 ? 2000 + by.y : by.y;
  const date = new Date(Date.UTC(year, by.m - 1, by.d));
  if (year < 1900 || year > 2200 || date.getUTCMonth() !== by.m - 1 || date.getUTCDate() !== by.d) return undefined;
  return date.toISOString().slice(0, 10);
}

export function DateInput({ label, value, onChange }: { label: string; value: string; onChange: (iso: string) => void }) {
  const [text, setText] = useState(() => shown(value));
  const [wrong, setWrong] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { setText(shown(value)); setWrong(false); }, [value]);
  const type = (next: string) => {
    setText(next);
    setWrong(false);
    const iso = readDate(next);
    // Taken once it is a whole date; a half-typed year waits until the person leaves the box.
    if (iso !== undefined && iso !== value && (iso === "" || /\d{4}/.test(next))) onChange(iso);
  };
  const leave = () => {
    const iso = readDate(text);
    if (iso === undefined) setWrong(true);
    else if (iso !== value) onChange(iso);
    else setText(shown(value));
  };
  const format = regionalSettings().dateFormat.toLowerCase();
  return (
    <label className={`date-field ${wrong ? "is-wrong" : ""}`}>
      <span>{label}</span>
      <span className="date-box">
        <input className="input" inputMode="numeric" value={text} placeholder={format} aria-invalid={wrong} onChange={(e) => type(e.target.value)} onBlur={leave} />
        <CalendarDays size={15} aria-hidden />
        {/* The browser's own calendar, opened from the icon. */}
        <input ref={picker} className="date-pick" type="date" tabIndex={-1} aria-label={`${label}: pick from a calendar`} value={value}
          onClick={() => { try { picker.current?.showPicker(); } catch { /* the browser opens it itself */ } }} onChange={(e) => onChange(e.target.value)} />
      </span>
      {wrong && <span className="bad" role="alert">Write it as {format}.</span>}
    </label>
  );
}
