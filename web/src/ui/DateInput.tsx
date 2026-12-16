import { useEffect, useRef, useState } from "react";
import { CalendarDays } from "lucide-react";
import { readDate, regionalSettings, typedDate } from "./format";

/**
 * A calendar date typed and shown in the company's own format (#253): the browser's date box follows the computer's
 * language, so a screen could show 02/12 in one place and mean another day in the next. `value` is YYYY-MM-DD or "".
 */
export function DateInput({ label, value, onChange }: { label: string; value: string; onChange: (iso: string) => void }) {
  const [text, setText] = useState(() => typedDate(value));
  const [wrong, setWrong] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { setText(typedDate(value)); setWrong(false); }, [value]);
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
    else setText(typedDate(value));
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
