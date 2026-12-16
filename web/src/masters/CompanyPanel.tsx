import { phonePlaceholder } from "../ui/format";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { Rec } from "../api/adapter";
import { can } from "../api/session";
import { useApp } from "../store";
import { useAreaList } from "../api/areas";
import { ChoiceChips, Empty, Field, SaveBar, Segmented, SettingRow, SettingsSection, Switch, UnitInput } from "../ui/kit";
import { contrastWithWhite, useReloadBrand } from "../ui/brand";
import { BrandUpload } from "./BrandUpload";
import { ComingSoonRows, ComingSoonTag } from "../ui/comingSoon";

/**
 * The company's own settings (GET/PUT /company): details, base currency and time zone, which areas are
 * switched on, self sign-up, and the trip settings that replace values once fixed in code.
 */

const REGIONAL_KEYS = ["timeFormat", "decimalSeparator", "thousandsSeparator", "firstDayOfWeek", "phoneCountryCode", "unitSystem", "numberFormat"];
export const NUMBER_FORMATS = [
  { value: "dot-comma", label: "12,500.50", decimal: ".", thousands: "," },
  { value: "comma-dot", label: "12.500,50", decimal: ",", thousands: "." },
  { value: "comma-space", label: "12 500,50", decimal: ",", thousands: " " },
  { value: "dot-space", label: "12 500.50", decimal: ".", thousands: " " },
  { value: "dot-apostrophe", label: "12'500.50", decimal: ".", thousands: "'" },
];
/** The stored choices as the form shows them; the two separators are one choice of number format. */
const regionalForm = (stored: Rec): Record<string, string> => ({
  ...Object.fromEntries(REGIONAL_KEYS.map((k) => [k, String(stored[k] ?? "")])),
  numberFormat: NUMBER_FORMATS.find((n) => n.decimal === stored.decimalSeparator && n.thousands === stored.thousandsSeparator)?.value ?? "",
});
export const CARGO_KINDS = [{ value: "volume", label: "Liquids corrected to 20 °C" }, { value: "weighed", label: "Weighed goods" }, { value: "counted", label: "Counted goods" }];
export const OUTCOMES = [{ value: "return", label: "Return it to the consignor" }, { value: "transfer", label: "Move it to another truck" }, { value: "write_off", label: "Write it off" }];
export const CARRIERS = [{ value: "driver", label: "The driver" }, { value: "company", label: "The company" }, { value: "insurance", label: "An insurance claim" }];
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const DATE_FORMATS = ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"];
export const PERIODS: { value: string; label: string }[] = [{ value: "any", label: "Any time" }, { value: "weekly", label: "Weekly" }, { value: "fortnightly", label: "Fortnightly" }, { value: "monthly", label: "Monthly" }];
const TIME_ZONES: string[] = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? ["UTC"];

/** Number settings under "operations", with their defaults (today's values for the first client) and when each is used. */
export interface NumberSetting { key: string; title: string; description: string; unit: string; step: number; fallback: number; min: number; max: number }
export const NUMBERS: NumberSetting[] = [
  { key: "roadDistanceFactor", title: "Road distance from a straight line", description: "When no route gives the distance, the straight-line distance is multiplied by this.", unit: "×", step: 0.01, fallback: 1.28, min: 1, max: 3 },
  { key: "averageSpeedKmh", title: "Average speed", description: "Used to estimate how long a leg takes and when a truck arrives.", unit: "km/h", step: 1, fallback: 62, min: 10, max: 120 },
  { key: "defaultFuelReservePercent", title: "Fuel reserve", description: "Extra fuel added to a trip's budget when no fuel norm sets a reserve.", unit: "%", step: 0.5, fallback: 6, min: 0, max: 50 },
  { key: "defaultShortageAllowancePercent", title: "Shortage allowance", description: "How much of a load may go missing before it counts as a shortage, when no shortage policy or product sets it.", unit: "%", step: 0.01, fallback: 0.3, min: 0, max: 10 },
  { key: "deliveredOverLoadedPercent", title: "Delivered above loaded", description: "A delivery may show up to this much more than was loaded (both at 20 °C) before it is questioned.", unit: "%", step: 0.1, fallback: 2, min: 0, max: 20 },
];
/** How close a service is before the Maintenance desk shows it as due. */
export const DUE_SOON: NumberSetting[] = [
  { key: "dueSoonKm", title: "Due soon, by distance", description: "A service shows as due when the truck is this close to its km, and a reminder goes out.", unit: "km", step: 100, fallback: 1000, min: 0, max: 100_000 },
  { key: "dueSoonDays", title: "Due soon, by date", description: "The same for a service counted in days.", unit: "days", step: 1, fallback: 14, min: 0, max: 365 },
  { key: "dueSoonHours", title: "Due soon, by engine hours", description: "The same for a service counted in engine hours.", unit: "hours", step: 5, fallback: 50, min: 0, max: 10_000 },
];
const DENSITY = {
  min: { key: "densityMinKgM3", title: "Lowest believable density", unit: "kg/m³", fallback: 600, min: 0, max: 2000 },
  max: { key: "densityMaxKgM3", title: "Highest believable density", unit: "kg/m³", fallback: 1000, min: 0, max: 2000 },
};
const MARK = { strength: { title: "Strength", unit: "%", fallback: 8, min: 3, max: 50 }, angle: { title: "Angle", unit: "°", fallback: 35, min: -90, max: 90 } };
type Range = Pick<NumberSetting, "title" | "unit" | "fallback" | "min" | "max">;
/** What's wrong with a number box, or undefined. An empty one is never wrong: it uses the usual value (#305). */
export const numberProblem = (n: Range, value: unknown) => {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  const typed = Number(text);
  return Number.isFinite(typed) && typed >= n.min && typed <= n.max ? undefined : `Use a number from ${n.min.toLocaleString()} to ${n.max.toLocaleString()}, or leave it empty for the usual ${n.fallback.toLocaleString()}.`;
};
const numberOr = (value: unknown, fallback: number) => (String(value ?? "").trim() ? Number(value) : fallback);

/** A number setting: empty shows and uses the usual value, and one out of range says so beside it. */
export function NumberRow({ setting: n, value, onChange }: { setting: NumberSetting; value: unknown; onChange: (v: string) => void }) {
  const problem = numberProblem(n, value);
  return (
    <SettingRow title={n.title} description={<>{n.description}{problem && <span className="setting-problem" role="alert">{problem}</span>}</>}>
      <UnitInput label={n.title} unit={n.unit} step={n.step} value={String(value ?? "")} placeholder={String(n.fallback)} invalid={Boolean(problem)} onChange={onChange} />
    </SettingRow>
  );
}
const ALL_NUMBERS = [...NUMBERS, DENSITY.min, DENSITY.max];

type Form = Record<string, unknown> & { operations: Record<string, unknown>; maintenance: Record<string, unknown>; modules: string[]; regional: Record<string, string>; brand: Record<string, string>; watermark: Record<string, unknown> };
const BRAND_KEYS = ["productName", "shortName", "accent", "emailSenderName", "signature", "logoFileId", "logoDarkFileId", "iconFileId", "logoPdfFileId"] as const;

function formFrom(company: Rec | null): Form {
  const ops = company?.operations ?? {};
  const upkeep = company?.maintenance ?? {};
  return {
    legalName: company?.legalName ?? "",
    tradingName: company?.tradingName ?? "",
    registrationNumber: company?.registrationNumber ?? "",
    taxId: company?.taxId ?? "",
    countryId: company?.countryId ?? "",
    baseCurrencyId: company?.baseCurrencyId ?? "",
    // Empty: the country's time zone (Regional settings).
    timezone: company?.timezone ?? "",
    fiscalYearStartMonth: company?.fiscalYearStartMonth ?? 1,
    dateFormat: company?.dateFormat ?? "DD/MM/YYYY",
    phone: company?.phone ?? "",
    email: company?.email ?? "",
    website: company?.website ?? "",
    allowSelfRegistration: Boolean(company?.allowSelfRegistration),
    modules: company?.modules ?? ["masters", "trips", "finance", "tracking", "driver-app"],
    regional: regionalForm((company?.regional ?? {}) as Rec),
    brand: Object.fromEntries(BRAND_KEYS.map((k) => [k, String(company?.brand?.[k] ?? "")])),
    // The strength is kept as a fraction and typed as a percentage, so it can be cleared and typed again.
    watermark: { mode: "off", text: "", angle: 35, tripSheet: true, statement: true, invoice: true, screens: false, ...(company?.watermark ?? {}), opacity: Math.round(Number(company?.watermark?.opacity ?? 0.08) * 100) },
    operations: {
      tripStartsFromTruck: ops.tripStartsFromTruck ?? true,
      stopBeforeLoading: ops.stopBeforeLoading ?? true,
      cargoKinds: ops.cargoKinds ?? ["volume", "weighed", "counted"],
      loadedTripOutcomes: ops.loadedTripOutcomes ?? ["return", "transfer", "write_off"],
      writeOffCarriers: ops.writeOffCarriers ?? ["driver", "company", "insurance"],
      writeOffDefaultCarrier: ops.writeOffDefaultCarrier ?? "company",
      loadedTripRoles: ops.loadedTripRoles ?? ["operations"],
      writeOffNeedsOwner: ops.writeOffNeedsOwner ?? true,
      settlementPeriod: ops.settlementPeriod ?? "any",
      ...Object.fromEntries(ALL_NUMBERS.map((n) => [n.key, ops[n.key] ?? n.fallback])),
    },
    maintenance: {
      workOrderStopsTruck: upkeep.workOrderStopsTruck ?? true,
      defectStopsTruck: upkeep.defectStopsTruck ?? false,
      ...Object.fromEntries(DUE_SOON.map((n) => [n.key, upkeep[n.key] ?? n.fallback])),
    },
  };
}

/** Empty optional text clears the value; required text is left out when empty. */
const textOrNull = (v: unknown) => (String(v ?? "").trim() ? String(v).trim() : null);

export function CompanyPanel() {
  const { me, toast, refreshReference } = useApp();
  const client = useQueryClient();
  // The areas come from the server's list, so a new area appears here without a change to this screen (#56).
  const areas = useAreaList();
  const roles = useQuery({ queryKey: ["company-roles"], queryFn: () => api<Rec[]>("/roles", { query: { limit: 100 } }).catch(() => []) });
  const company = useQuery({ queryKey: ["company"], queryFn: () => api<Rec>("/company").catch(() => null) });
  const currencies = useQuery({ queryKey: ["company-currencies"], queryFn: () => api<Rec[]>("/currencies", { query: { limit: 100, status: "active" } }) });
  const countries = useQuery({ queryKey: ["company-countries"], queryFn: () => api<Rec[]>("/countries", { query: { limit: 100, status: "active" } }) });
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const saved = formFrom(company.data ?? null);
  const dirty = company.data !== undefined && JSON.stringify(form) !== JSON.stringify(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (company.data !== undefined) setForm(formFrom(company.data)); }, [company.data]);
  const writable = can(me, "company", "update");
  const set = (key: string, value: unknown) => setForm((f) => ({ ...f, [key]: value }));
  const setUpkeep = (key: string, value: unknown) => setForm((f) => ({ ...f, maintenance: { ...f.maintenance, [key]: value } }));
  const setOp = (key: string, value: unknown) => setForm((f) => ({ ...f, operations: { ...f.operations, [key]: value } }));
  const setReg = (key: string, value: string) => setForm((f) => ({ ...f, regional: { ...f.regional, [key]: value } }));
  // What applies now: the company's choice, else its country's, else the defaults (from the server).
  const effective = (company.data?.effectiveRegional ?? {}) as Rec;
  const setBrand = (change: Record<string, string>) => setForm((f) => ({ ...f, brand: { ...f.brand, ...change } }));
  const setMark = (key: string, value: unknown) => setForm((f) => ({ ...f, watermark: { ...f.watermark, [key]: value } }));
  const reloadBrand = useReloadBrand();

  if (company.isLoading) return <p className="muted">Loading the company…</p>;

  const has = (key: string) => form.modules.includes(key);
  const densityProblem = numberProblem(DENSITY.min, form.operations[DENSITY.min.key]) ?? numberProblem(DENSITY.max, form.operations[DENSITY.max.key])
    ?? (numberOr(form.operations[DENSITY.min.key], DENSITY.min.fallback) >= numberOr(form.operations[DENSITY.max.key], DENSITY.max.fallback) ? "The lowest must be below the highest." : undefined);

  const save = async () => {
    const accent = form.brand.accent;
    if (accent && contrastWithWhite(accent) < 4.5) {
      toast(`White text on ${accent} is hard to read (${contrastWithWhite(accent).toFixed(1)}:1). Pick a darker accent colour.`, "error");
      return;
    }
    const density = [DENSITY.min, DENSITY.max].map((n) => numberOr(form.operations[n.key], n.fallback)) as [number, number];
    const wrong = [
      ...ALL_NUMBERS.filter((n) => numberProblem(n, form.operations[n.key])).map((n) => n.title),
      ...(has("maintenance") ? DUE_SOON.filter((n) => numberProblem(n, form.maintenance[n.key])).map((n) => n.title) : []),
      ...(form.watermark.mode === "off" ? [] : [numberProblem(MARK.strength, form.watermark.opacity) && MARK.strength.title, numberProblem(MARK.angle, form.watermark.angle) && MARK.angle.title].filter(Boolean)),
      ...(density[0] >= density[1] ? ["Believable density"] : []),
    ];
    if (wrong.length) {
      toast(`Not saved yet. Check ${wrong.join(", ")}: what's wrong is said beside it.`, "error");
      requestAnimationFrame(() => document.querySelector(".company-form .setting-problem")?.scrollIntoView({ block: "center", behavior: "smooth" }));
      return;
    }
    setBusy(true);
    try {
      const body: Rec = {
        ...(company.data ? { version: company.data.version } : {}),
        legalName: String(form.legalName).trim() || undefined,
        tradingName: textOrNull(form.tradingName), registrationNumber: textOrNull(form.registrationNumber), taxId: textOrNull(form.taxId),
        countryId: textOrNull(form.countryId), baseCurrencyId: textOrNull(form.baseCurrencyId),
        timezone: textOrNull(form.timezone), fiscalYearStartMonth: Number(form.fiscalYearStartMonth), dateFormat: form.dateFormat,
        // An empty choice goes back to the country's or the default.
        regional: Object.fromEntries(REGIONAL_KEYS.map((k) => [k, k === "thousandsSeparator" ? (form.regional.numberFormat ? NUMBER_FORMATS.find((n) => n.value === form.regional.numberFormat)?.thousands ?? null : null) : k === "decimalSeparator" ? (form.regional.numberFormat ? NUMBER_FORMATS.find((n) => n.value === form.regional.numberFormat)?.decimal ?? null : null) : form.regional[k] || null]).filter(([k]) => k !== "numberFormat")),
        phone: textOrNull(form.phone), email: textOrNull(form.email), website: textOrNull(form.website),
        allowSelfRegistration: form.allowSelfRegistration, modules: form.modules,
        operations: { ...form.operations, ...Object.fromEntries(ALL_NUMBERS.map((n) => [n.key, numberOr(form.operations[n.key], n.fallback)])) },
        maintenance: { ...form.maintenance, ...Object.fromEntries(DUE_SOON.map((n) => [n.key, numberProblem(n, form.maintenance[n.key]) ? n.fallback : numberOr(form.maintenance[n.key], n.fallback)])) },
        brand: Object.fromEntries(BRAND_KEYS.map((k) => [k, textOrNull(form.brand[k])])),
        watermark: { ...form.watermark, text: textOrNull(form.watermark.text), opacity: (numberProblem(MARK.strength, form.watermark.opacity) ? MARK.strength.fallback : numberOr(form.watermark.opacity, MARK.strength.fallback)) / 100, angle: numberProblem(MARK.angle, form.watermark.angle) ? MARK.angle.fallback : numberOr(form.watermark.angle, MARK.angle.fallback) },
      };
      await api("/company", { method: "PUT", body });
      toast("Company saved.");
      await client.invalidateQueries({ queryKey: ["company"] });
      await client.invalidateQueries({ queryKey: ["areas"] });
      await client.invalidateQueries({ queryKey: ["meta-masters"] });
      reloadBrand();
      refreshReference();
    } catch (error) {
      toast((error as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const toggleModule = (key: string, on: boolean) => set("modules", on ? [...new Set([...form.modules, key])] : form.modules.filter((m) => m !== key));
  return (
    <div className="desk">
      <header className="masters-head">
        <div className="masters-title">
          <h2>Company</h2>
          <p>Details, currency, the areas switched on, and the trip settings this company works with.</p>
        </div>
      </header>
      {company.error && <Empty title="Could not load the company">{(company.error as Error).message}</Empty>}
      <fieldset className="company-form settings-page" disabled={!writable}>
        <SettingsSection title="Details" description="How the company appears on trip sheets, statements and messages.">
          <div className="grid-2">
            <Field label="Legal name"><input className="input" value={String(form.legalName)} onChange={(e) => set("legalName", e.target.value)} /></Field>
            <Field label="Trading name"><input className="input" value={String(form.tradingName)} onChange={(e) => set("tradingName", e.target.value)} /></Field>
            <Field label="Registration number"><input className="input" value={String(form.registrationNumber)} onChange={(e) => set("registrationNumber", e.target.value)} /></Field>
            <Field label="Tax ID"><input className="input" value={String(form.taxId)} onChange={(e) => set("taxId", e.target.value)} /></Field>
            <Field label="Phone"><input className="input" value={String(form.phone)} onChange={(e) => set("phone", e.target.value)} placeholder={phonePlaceholder()} /></Field>
            <Field label="E-mail"><input className="input" type="email" value={String(form.email)} onChange={(e) => set("email", e.target.value)} /></Field>
            <Field label="Website"><input className="input" value={String(form.website)} onChange={(e) => set("website", e.target.value)} placeholder="https://" /></Field>
            <Field label="Country">
              <select className="input" value={String(form.countryId)} onChange={(e) => set("countryId", e.target.value)}>
                <option value="">—</option>
                {(countries.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
          </div>
        </SettingsSection>

        <SettingsSection title="Brand" description="How the product looks to everyone who uses it: staff, drivers and customers. It appears on the sign-in page, every screen, the driver app, documents, e-mails and messages.">
          <SettingRow title="Product name" description="What people call the app: the browser tab, the sign-in page and e-mail subjects. Empty: the trading name." htmlFor="br-name">
            <input id="br-name" className="input" placeholder={String(form.tradingName || form.legalName || "")} value={form.brand.productName} onChange={(e) => setBrand({ productName: e.target.value })} />
          </SettingRow>
          <SettingRow title="Short name" description="Where space is tight: the driver app on a phone's home screen, and text messages." htmlFor="br-short">
            <input id="br-short" className="input" maxLength={24} placeholder={form.brand.productName || "Short name"} value={form.brand.shortName} onChange={(e) => setBrand({ shortName: e.target.value })} />
          </SettingRow>
          <SettingRow title="Logo" description="On the sign-in page, the top of every printed document, and in place of the name where there is room. PNG with a transparent background works best.">
            <BrandUpload label="Logo" fileId={form.brand.logoFileId} onChange={(id) => setBrand({ logoFileId: id })} onPdfCopy={(id) => setBrand({ logoPdfFileId: id })} disabled={!writable} />
          </SettingRow>
          <SettingRow title="Logo on dark backgrounds" description="For the dark sidebar. Empty: the logo above.">
            <BrandUpload label="Logo on dark backgrounds" dark fileId={form.brand.logoDarkFileId} onChange={(id) => setBrand({ logoDarkFileId: id })} disabled={!writable} />
          </SettingRow>
          <SettingRow title="Icon" description="A square image for the browser tab and the phone's home screen.">
            <BrandUpload label="Icon" square fileId={form.brand.iconFileId} onChange={(id) => setBrand({ iconFileId: id })} disabled={!writable} />
          </SettingRow>
          <SettingRow title="Accent colour" description="Buttons, links and the sidebar take this colour. It must be dark enough for white text on it to read easily." htmlFor="br-accent">
            <span className="accent-input">
              <input type="color" aria-label="Pick the accent colour" value={form.brand.accent || "#1d4d3f"} onChange={(e) => setBrand({ accent: e.target.value })} />
              <input id="br-accent" className="input" placeholder="#1d4d3f (the default)" value={form.brand.accent} onChange={(e) => setBrand({ accent: e.target.value.trim() })} />
              {form.brand.accent && <button type="button" className="link-btn" onClick={() => setBrand({ accent: "" })}>Default</button>}
            </span>
          </SettingRow>
          <SettingRow title="E-mails come from" description="The sender name people see. The address stays the one set in Sending messages. Empty: the product name." htmlFor="br-sender">
            <input id="br-sender" className="input" placeholder={form.brand.productName || String(form.tradingName || "")} value={form.brand.emailSenderName} onChange={(e) => setBrand({ emailSenderName: e.target.value })} />
          </SettingRow>
          <SettingRow title="Message signature" description="Available to every message template as {{company.signature}}, e.g. a phone number to call." htmlFor="br-sign">
            <input id="br-sign" className="input" maxLength={160} value={form.brand.signature} onChange={(e) => setBrand({ signature: e.target.value })} />
          </SettingRow>
        </SettingsSection>

        <SettingsSection title="Watermark" description="A faint mark under the content of printed documents, and on their previews. An installation used for testing always shows TEST COPY as well.">
          <SettingRow title="Watermark" description="The company's text, its logo, or none.">
            <Segmented choice label="Watermark" value={String(form.watermark.mode)} disabled={!writable}
              options={[{ value: "off", label: "None" }, { value: "text", label: "Text" }, { value: "logo", label: "Logo" }]} onChange={(v) => setMark("mode", v)} />
          </SettingRow>
          {form.watermark.mode === "text" && (
            <SettingRow title="Text" description="Short and in capitals reads best, e.g. CONFIDENTIAL or the company's name." htmlFor="wm-text">
              <input id="wm-text" className="input" maxLength={40} value={String(form.watermark.text ?? "")} onChange={(e) => setMark("text", e.target.value)} />
            </SettingRow>
          )}
          {form.watermark.mode !== "off" && (
            <>
              <NumberRow setting={{ ...MARK.strength, key: "opacity", step: 1, description: "How visible it is: 3% is barely there, 15% is clearly seen behind the text." }} value={form.watermark.opacity} onChange={(v) => setMark("opacity", v)} />
              <NumberRow setting={{ ...MARK.angle, key: "angle", step: 5, description: "Degrees from level. 35 runs corner to corner on a page." }} value={form.watermark.angle} onChange={(v) => setMark("angle", v)} />
              {([["tripSheet", "Trip sheets"], ["statement", "Driver statements"], ["invoice", "Invoices"], ["screens", "Previews on screen"]] as const).map(([key, title]) => (
                <SettingRow key={key} title={title}>
                  <Switch label={`Watermark on ${title.toLowerCase()}`} checked={Boolean(form.watermark[key])} onChange={(on) => setMark(key, on)} />
                </SettingRow>
              ))}
            </>
          )}
        </SettingsSection>

        <SettingsSection title="Money and time">
          <SettingRow title="Base currency" description={<>Budgets, balances and settlements are kept in it. Amounts in other currencies are converted to it.{currencies.data?.length === 0 && <> No currencies have been added yet. <button type="button" className="link-btn" onClick={() => { location.hash = "#set-up/region"; }}>Choose the country and currency in the set-up</button>, which adds them.</>}</>} htmlFor="co-currency">
            <select id="co-currency" className="input" value={String(form.baseCurrencyId)} onChange={(e) => set("baseCurrencyId", e.target.value)}>
              <option value="">—</option>
              {(currencies.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
            </select>
          </SettingRow>
        </SettingsSection>

        <SettingsSection title="Regional settings" description="How dates, times, numbers and phone numbers are written on every screen, document and message. Left on the country's choice, they follow the company's country.">
          <SettingRow title="Time zone" description="The company's clock: the day a trip, a rate or a report belongs to, and the times on messages and documents." htmlFor="co-tz">
            <select id="co-tz" className="input" value={String(form.timezone)} onChange={(e) => set("timezone", e.target.value)}>
              <option value="">The country's{form.timezone ? "" : ` (${String(effective.timeZone ?? "UTC").replace(/_/g, " ")})`}</option>
              {TIME_ZONES.map((tz) => <option key={tz} value={tz}>{tz.replace(/_/g, " ")}</option>)}
            </select>
          </SettingRow>
          <SettingRow title="Date format" description="How dates are written: on screens, documents and messages." htmlFor="co-date">
            <select id="co-date" className="input" value={String(form.dateFormat)} onChange={(e) => set("dateFormat", e.target.value)}>
              {DATE_FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </SettingRow>
          <SettingRow title="Time format" description="A 24-hour clock (15:30) or a 12-hour one (3:30 pm).">
            <Segmented choice label="Time format" value={form.regional.timeFormat || String(effective.timeFormat ?? "24h")} options={[{ value: "24h", label: "15:30" }, { value: "12h", label: "3:30 pm" }]} onChange={(v) => setReg("timeFormat", v)} disabled={!writable} />
          </SettingRow>
          <SettingRow title="Numbers" description="The decimal and thousands separators in every figure and amount." htmlFor="co-numbers">
            <select id="co-numbers" className="input" value={form.regional.numberFormat ?? ""} onChange={(e) => setReg("numberFormat", e.target.value)}>
              <option value="">{`As now (${NUMBER_FORMATS.find((n) => n.decimal === effective.decimalSeparator && n.thousands === effective.thousandsSeparator)?.label ?? "12,500.50"})`}</option>
              {NUMBER_FORMATS.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
            </select>
          </SettingRow>
          <SettingRow title="First day of the week" description="Where weeks start in calendars and weekly figures.">
            <Segmented choice label="First day of the week" value={form.regional.firstDayOfWeek || String(effective.firstDayOfWeek ?? "monday")} options={[{ value: "monday", label: "Monday" }, { value: "sunday", label: "Sunday" }, { value: "saturday", label: "Saturday" }]} onChange={(v) => setReg("firstDayOfWeek", v)} disabled={!writable} />
          </SettingRow>
          <SettingRow title="Financial year starts in" description="Yearly figures run from the first of this month." htmlFor="co-fy">
            <select id="co-fy" className="input" value={String(form.fiscalYearStartMonth)} onChange={(e) => set("fiscalYearStartMonth", Number(e.target.value))}>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
            </select>
          </SettingRow>
          <SettingRow title="Phone country code" description="Shown in phone inputs and assumed for numbers typed without one. Empty: the country's dialling code." htmlFor="co-dial">
            <input id="co-dial" className="input" value={form.regional.phoneCountryCode ?? ""} placeholder={String(effective.phoneCountryCode || "+…")} onChange={(e) => setReg("phoneCountryCode", e.target.value.trim())} />
          </SettingRow>
          <SettingRow title="Units" description="Metric: litres, kilograms and kilometres.">
            <Segmented choice label="Units" value={form.regional.unitSystem || String(effective.unitSystem ?? "metric")} options={[{ value: "metric", label: "Metric" }, { value: "imperial", label: "Imperial", disabled: true }]} onChange={(v) => setReg("unitSystem", v)} disabled={!writable} />
          </SettingRow>
        </SettingsSection>

        <SettingsSection title="Areas switched on" description="Switch off what the company doesn't use. An area that is off accepts no new work; what was recorded in it is kept.">
          {(areas.data ?? []).map((a) => (
            <SettingRow key={a.key} title={<>{a.name}{a.state === "early" && <span className="status status-info area-early">Early</span>}</>} description={a.description}>
              {a.always ? <span className="setting-fixed">Always on</span>
                : a.state === "not-built" ? <ComingSoonTag />
                : <Switch label={a.name} checked={has(a.key)} onChange={(on) => toggleModule(a.key, on)} />}
            </SettingRow>
          ))}
        </SettingsSection>

        <SettingsSection title="Signing up">
          <SettingRow title="Let people create their own account" description="Anyone with the app's address can sign up. They start as Viewer, able to see but not change anything, until someone gives them a role.">
            <Switch label="Let people create their own account" checked={Boolean(form.allowSelfRegistration)} onChange={(on) => set("allowSelfRegistration", on)} />
          </SettingRow>
          <ComingSoonRows place="accounts" />
        </SettingsSection>

        <SettingsSection title="Trips" description="Rules the trip desks follow. Masters such as fuel norms, routes and shortage policies take precedence where they set a value.">
          <SettingRow title="Start a trip from the truck" description="Picking a truck fills in its paired trailer and its usual driver. Off: each is chosen on its own.">
            <Switch label="Start a trip from the truck" checked={Boolean(form.operations.tripStartsFromTruck)} onChange={(on) => setOp("tripStartsFromTruck", on)} />
          </SettingRow>
          <SettingRow title="Allow stopping a trip before loading" description="Operations can stop a trip that left but never loaded, and free the truck for other work.">
            <Switch label="Allow stopping a trip before loading" checked={Boolean(form.operations.stopBeforeLoading)} onChange={(on) => setOp("stopBeforeLoading", on)} />
          </SettingRow>
          <SettingRow title="Kinds of cargo the company carries" description="Loading offers only products of these kinds. Liquids are corrected to 20 °C, weighed goods take a weighbridge ticket, and counted goods take a count in the product's unit.">
            <ChoiceChips label="Kinds of cargo the company carries" options={CARGO_KINDS} value={form.operations.cargoKinds as string[]} onChange={(v) => v.length && setOp("cargoKinds", v)} />
          </SettingRow>
          <SettingRow title="A loaded trip that can't deliver may" description="What the office can do with the load after an accident or a refusal. Switch off what the company never does.">
            <ChoiceChips label="A loaded trip that can't deliver may" options={OUTCOMES} value={form.operations.loadedTripOutcomes as string[]} onChange={(v) => setOp("loadedTripOutcomes", v)} />
          </SettingRow>
          <SettingRow title="Who may carry a write-off" description="A driver's share goes on their account and comes off at settlement. An insurance claim names the insurer.">
            {/* Someone always carries it, and the one chosen first is always one of them (#304). */}
            <ChoiceChips label="Who may carry a write-off" options={CARRIERS} value={form.operations.writeOffCarriers as string[]}
              onChange={(v) => { if (!v.length) return; setOp("writeOffCarriers", v); if (!v.includes(String(form.operations.writeOffDefaultCarrier))) setOp("writeOffDefaultCarrier", CARRIERS.find((c) => v.includes(c.value))!.value); }} />
          </SettingRow>
          <SettingRow title="Who carries it unless someone says otherwise" description="Chosen first when someone writes off a load." htmlFor="co-carrier">
            <select id="co-carrier" className="input" value={String(form.operations.writeOffDefaultCarrier)} onChange={(e) => setOp("writeOffDefaultCarrier", e.target.value)}>
              {CARRIERS.filter((c) => (form.operations.writeOffCarriers as string[]).includes(c.value)).map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </SettingRow>
          <SettingRow title="Who decides what happens to the load" description="The owner and administrators always may. Everyone else needs one of these roles.">
            <ChoiceChips label="Who decides what happens to the load" options={(roles.data ?? []).filter((r) => !["owner", "admin"].includes(String(r.key))).map((r) => ({ value: String(r.key), label: String(r.name) }))} value={form.operations.loadedTripRoles as string[]} onChange={(v) => setOp("loadedTripRoles", v)} />
          </SettingRow>
          <SettingRow title="A write-off needs the owner's approval" description="The trip stays open until the owner decides. Off: it takes effect when the person deciding confirms it.">
            <Switch label="A write-off needs the owner's approval" checked={Boolean(form.operations.writeOffNeedsOwner)} onChange={(on) => setOp("writeOffNeedsOwner", on)} />
          </SettingRow>
          {NUMBERS.map((n) => (
            <NumberRow key={n.key} setting={n} value={form.operations[n.key]} onChange={(v) => setOp(n.key, v)} />
          ))}
          <SettingRow title="Believable density" description={<>A loading or delivery reading outside this range is questioned as a likely typing mistake.{densityProblem && <span className="setting-problem" role="alert">{densityProblem}</span>}</>}>
            <span className="range-inputs">
              <UnitInput label="Lowest believable density" unit="kg/m³" step={1} placeholder={String(DENSITY.min.fallback)} invalid={Boolean(densityProblem)} value={String(form.operations[DENSITY.min.key] ?? "")} onChange={(v) => setOp(DENSITY.min.key, v)} />
              <span aria-hidden>to</span>
              <UnitInput label="Highest believable density" unit="kg/m³" step={1} placeholder={String(DENSITY.max.fallback)} invalid={Boolean(densityProblem)} value={String(form.operations[DENSITY.max.key] ?? "")} onChange={(v) => setOp(DENSITY.max.key, v)} />
            </span>
          </SettingRow>
          <SettingRow title="How often drivers are settled" description="Any time: Finance settles a driver whenever it chooses. Otherwise settlements follow the period.">
            <Segmented choice label="How often drivers are settled" value={String(form.operations.settlementPeriod)} options={PERIODS} onChange={(v) => setOp("settlementPeriod", v)} disabled={!writable} />
          </SettingRow>
        </SettingsSection>
        {has("maintenance") && (
          <SettingsSection title="Maintenance" description="How services and work orders behave on the Maintenance desk.">
            <SettingRow title="A new work order stops the truck" description="While the order is not done, the truck can't be given a trip or leave on one. Each order can say otherwise.">
              <Switch label="A new work order stops the truck" checked={Boolean(form.maintenance.workOrderStopsTruck)} onChange={(on) => setUpkeep("workOrderStopsTruck", on)} />
            </SettingRow>
            <SettingRow title="A defect the driver reports stops the truck" description="Off: the order is opened and the office decides, since the driver is usually on the road.">
              <Switch label="A defect the driver reports stops the truck" checked={Boolean(form.maintenance.defectStopsTruck)} onChange={(on) => setUpkeep("defectStopsTruck", on)} />
            </SettingRow>
            {DUE_SOON.map((n) => (
              <NumberRow key={n.key} setting={n} value={form.maintenance[n.key]} onChange={(v) => setUpkeep(n.key, v)} />
            ))}
          </SettingsSection>
        )}
        <SettingsSection title="Coming soon" description="Planned for after the first release. Each will appear here as a setting when it is built.">
          <ComingSoonRows place="company" />
        </SettingsSection>
      </fieldset>
      {writable && <SaveBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={() => setForm(saved)} />}
    </div>
  );
}
