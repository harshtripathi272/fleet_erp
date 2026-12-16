import type { ReactNode } from "react";
import { CARGO_KINDS, CARRIERS, DATE_FORMATS, DUE_SOON, NUMBERS, OUTCOMES, PERIODS } from "../masters/CompanyPanel";
import { EVERYDAY, FREIGHT_SECTIONS, type Control } from "../masters/FreightSettings";

/**
 * Every setting a company has, as the platform's settings forms show it (multi-tenant): where it is kept, its name,
 * a line on what it changes, and its control. The words come from the company's own settings screens where they
 * exist (Company, Freight), so a setting reads the same in both places. Checked against the company's schema
 * (src/modules/company/company.schema.ts, finance billing.schema.ts, rate feed finance.schema.ts): `logoUrl` is the
 * only stored setting left out, since nothing reads it any more; it shows in the raw view.
 */

/** Where a setting is kept: the company record, its money settings, or its exchange-rate feed. */
export type Doc = "company" | "finance" | "feed";
export type ListKey = "currencies" | "countries" | "roles" | "consignmentTypes" | "timezones" | "months" | "providers";

export type SettingControl =
  | Control
  | { kind: "text"; max?: number; placeholder?: string; type?: "email" | "url" | "tel" | "time"; wide?: boolean }
  | { kind: "color" }
  | { kind: "list"; list: ListKey; empty?: string }
  | { kind: "list-chips"; list: ListKey }
  | { kind: "fraction"; unit: string; step: number; min: number; max: number }
  | { kind: "days" }
  | { kind: "file" }
  | { kind: "number-format" }
  | { kind: "address" };

export interface CatalogSetting {
  doc: Doc;
  /** Its place in the stored record, e.g. "operations.averageSpeedKmh". */
  path: string;
  title: string;
  description: ReactNode;
  control: SettingControl;
  /** Can't be emptied (the legal name). */
  required?: boolean;
  /** Stored, but no part of the app acts on it yet: shown, marked, and not offered as if it worked. */
  notBuilt?: boolean;
  /** Only shown when this says so, e.g. the watermark's text only for a text watermark. */
  when?: (value: (doc: Doc, path: string) => unknown) => boolean;
  /** Its own words for "not set", where the default is a rule rather than a value ("the country's"). */
  unsetLabel?: string;
}

export interface CatalogSection { title: string; description?: string; settings: CatalogSetting[] }
export interface CatalogGroup { key: string; title: string; description: string; sections: CatalogSection[] }

const c = (path: string, title: string, description: ReactNode, control: SettingControl, extra: Partial<CatalogSetting> = {}): CatalogSetting => ({ doc: "company", path, title, description, control, ...extra });
const f = (path: string, title: string, description: ReactNode, control: SettingControl, extra: Partial<CatalogSetting> = {}): CatalogSetting => ({ doc: "finance", path, title, description, control, ...extra });

/** The ranges the server holds these numbers to (company.schema.ts), so the form can say so before saving. */
const BOUNDS: Record<string, [number, number]> = {
  roadDistanceFactor: [1, 3], averageSpeedKmh: [10, 120], deliveredOverLoadedPercent: [0, 20], defaultShortageAllowancePercent: [0, 10], defaultFuelReservePercent: [0, 50],
  dueSoonKm: [0, 100_000], dueSoonDays: [0, 365], dueSoonHours: [0, 10_000],
};
const sw: SettingControl = { kind: "switch" };
const choice = (options: { value: string; label: string }[]): SettingControl => ({ kind: "choice", options });

export const CATALOG: CatalogGroup[] = [
  {
    key: "details", title: "Details", description: "How the company appears on trip sheets, statements and messages.",
    sections: [{
      title: "Details", settings: [
        c("legalName", "Legal name", "On every printed document and statement.", { kind: "text", max: 200 }, { required: true }),
        c("tradingName", "Trading name", "The name people know it by. Empty: the legal name.", { kind: "text", max: 200 }),
        c("registrationNumber", "Registration number", "Printed on invoices and statements.", { kind: "text", max: 60 }),
        c("taxId", "Tax ID", "Printed on invoices.", { kind: "text", max: 60 }),
        c("phone", "Phone", "On documents and in messages, for people to call.", { kind: "text", max: 40, type: "tel", placeholder: "+260 97 1234567" }),
        c("email", "E-mail", "On documents, for people to write to.", { kind: "text", max: 200, type: "email" }),
        c("website", "Website", "On documents.", { kind: "text", max: 300, type: "url", placeholder: "https://" }),
        c("address", "Address", "At the top of trip sheets, statements and invoices.", { kind: "address" }),
        c("countryId", "Country", "Where the company is. Regional settings left on the country's choice follow it.", { kind: "list", list: "countries", empty: "None chosen" }),
      ],
    }],
  },
  {
    key: "regional", title: "Money and regional", description: "The base currency, and how dates, times, numbers and phone numbers are written.",
    sections: [
      {
        title: "Money and time", settings: [
          c("baseCurrencyId", "Base currency", "Budgets, balances and settlements are kept in it. It can't change once money has been recorded.", { kind: "list", list: "currencies", empty: "None chosen" }),
        ],
      },
      {
        title: "Regional settings", description: "Left on the country's choice, they follow the company's country.", settings: [
          c("timezone", "Time zone", "The company's clock: the day a trip, a rate or a report belongs to, and the times on messages and documents.", { kind: "list", list: "timezones", empty: "The country's" }, { unsetLabel: "The country's" }),
          c("dateFormat", "Date format", "How dates are written on screens, documents and messages.", choice(DATE_FORMATS.map((d) => ({ value: d, label: d })))),
          c("regional.timeFormat", "Time format", "A 24-hour clock (15:30) or a 12-hour one (3:30 pm).", choice([{ value: "24h", label: "15:30" }, { value: "12h", label: "3:30 pm" }]), { unsetLabel: "The country's" }),
          c("regional.decimalSeparator", "Numbers", "The decimal and thousands separators in every figure and amount.", { kind: "number-format" }, { unsetLabel: "The country's" }),
          c("regional.firstDayOfWeek", "First day of the week", "Where weeks start in calendars and weekly figures.", choice([{ value: "monday", label: "Monday" }, { value: "sunday", label: "Sunday" }, { value: "saturday", label: "Saturday" }]), { unsetLabel: "The country's" }),
          c("fiscalYearStartMonth", "Financial year starts in", "Yearly figures run from the first of this month.", { kind: "list", list: "months" }),
          c("regional.phoneCountryCode", "Phone country code", "Shown in phone inputs and assumed for numbers typed without one.", { kind: "text", max: 5, placeholder: "+260" }, { unsetLabel: "The country's" }),
          c("regional.unitSystem", "Units", "Metric: litres, kilograms and kilometres. Imperial units are not built yet.", choice([{ value: "metric", label: "Metric" }]), { unsetLabel: "The country's" }),
        ],
      },
    ],
  },
  {
    key: "brand", title: "Brand", description: "How the product looks to everyone who uses it: staff, drivers and customers.",
    sections: [
      {
        title: "Brand", settings: [
          c("brand.productName", "Product name", "What people call the app: the browser tab, the sign-in page and e-mail subjects. Empty: the trading name.", { kind: "text", max: 60 }),
          c("brand.shortName", "Short name", "Where space is tight: the driver app on a phone's home screen, and text messages.", { kind: "text", max: 24 }),
          c("brand.accent", "Accent colour", "Buttons, links and the sidebar take this colour. It must be dark enough for white text on it to read easily.", { kind: "color" }),
          c("brand.emailSenderName", "E-mails come from", "The sender name people see. Empty: the product name.", { kind: "text", max: 80 }),
          c("brand.signature", "Message signature", "Available to every message template as {{company.signature}}, e.g. a phone number to call.", { kind: "text", max: 160 }),
          c("brand.logoFileId", "Logo", "On the sign-in page and every printed document. Uploaded from inside the company (Company → Brand).", { kind: "file" }),
          c("brand.logoDarkFileId", "Logo on dark backgrounds", "For the dark sidebar. Empty: the logo above.", { kind: "file" }),
          c("brand.iconFileId", "Icon", "The browser tab and the phone's home screen.", { kind: "file" }),
          c("brand.logoPdfFileId", "Logo for documents", "A copy of the logo made for printed documents when the logo is uploaded.", { kind: "file" }),
        ],
      },
      {
        title: "Watermark", description: "A faint mark under the content of printed documents. A copy used for testing always shows TEST COPY as well.", settings: [
          c("watermark.mode", "Watermark", "The company's text, its logo, or none.", choice([{ value: "off", label: "None" }, { value: "text", label: "Text" }, { value: "logo", label: "Logo" }])),
          c("watermark.text", "Text", "Short and in capitals reads best, e.g. CONFIDENTIAL.", { kind: "text", max: 40 }, { when: (v) => v("company", "watermark.mode") === "text" }),
          c("watermark.opacity", "Strength", "How visible it is: 3% is barely there, 15% is clearly seen behind the text.", { kind: "fraction", unit: "%", step: 1, min: 3, max: 50 }, { when: (v) => v("company", "watermark.mode") !== "off" }),
          c("watermark.angle", "Angle", "Degrees from level. 35 runs corner to corner on a page.", { kind: "number", unit: "°", step: 5, min: -90, max: 90 }, { when: (v) => v("company", "watermark.mode") !== "off" }),
          ...([["tripSheet", "On trip sheets"], ["statement", "On driver statements"], ["invoice", "On invoices"], ["screens", "On previews on screen"]] as const).map(([k, t]) =>
            c(`watermark.${k}`, t, "Whether this document carries the watermark.", sw, { when: (v) => v("company", "watermark.mode") !== "off" })),
        ],
      },
    ],
  },
  {
    key: "access", title: "Signing up", description: "Who can make their own account.",
    sections: [{
      title: "Signing up", settings: [
        c("allowSelfRegistration", "Let people create their own account", "Anyone with the app's address can sign up. They start as Viewer, able to see but not change anything, until someone gives them a role.", sw),
      ],
    }],
  },
  {
    key: "trips", title: "Trips", description: "Rules the trip desks follow. Masters such as fuel norms, routes and shortage policies take precedence where they set a value.",
    sections: [{
      title: "Trips", settings: [
        c("operations.tripStartsFromTruck", "Start a trip from the truck", "Picking a truck fills in its paired trailer and its usual driver. Off: each is chosen on its own.", sw),
        c("operations.stopBeforeLoading", "Allow stopping a trip before loading", "Operations can stop a trip that left but never loaded, and free the truck for other work.", sw),
        c("operations.cargoKinds", "Kinds of cargo the company carries", "Loading offers only products of these kinds. Liquids are corrected to 20 °C, weighed goods take a weighbridge ticket, and counted goods take a count.", { kind: "chips", options: CARGO_KINDS, atLeastOne: true }),
        c("operations.loadedTripOutcomes", "A loaded trip that can't deliver may", "What the office can do with the load after an accident or a refusal.", { kind: "chips", options: OUTCOMES }),
        c("operations.writeOffCarriers", "Who may carry a write-off", "A driver's share goes on their account and comes off at settlement. An insurance claim names the insurer.", { kind: "chips", options: CARRIERS }),
        c("operations.writeOffDefaultCarrier", "Who carries it unless someone says otherwise", "Chosen first when someone writes off a load. It must be one of those allowed above.", { kind: "select", options: CARRIERS }),
        c("operations.loadedTripRoles", "Who decides what happens to the load", "The owner and administrators always may. Everyone else needs one of these roles.", { kind: "list-chips", list: "roles" }),
        c("operations.writeOffNeedsOwner", "A write-off needs the owner's approval", "The trip stays open until the owner decides. Off: it takes effect when the person deciding confirms it.", sw),
        ...NUMBERS.map((n) => c(`operations.${n.key}`, n.title, n.description, { kind: "number", unit: n.unit, step: n.step, min: BOUNDS[n.key]?.[0], max: BOUNDS[n.key]?.[1] })),
        c("operations.densityMinKgM3", "Lowest believable density", "A loading or delivery reading below this is questioned as a likely typing mistake.", { kind: "number", unit: "kg/m³", step: 1, min: 0, max: 2000 }),
        c("operations.densityMaxKgM3", "Highest believable density", "A reading above this is questioned the same way. It must be above the lowest.", { kind: "number", unit: "kg/m³", step: 1, min: 0, max: 2000 }),
        c("operations.settlementPeriod", "How often drivers are settled", "Any time: Finance settles a driver whenever it chooses. Otherwise settlements follow the period.", choice(PERIODS)),
      ],
    }],
  },
  {
    key: "maintenance", title: "Maintenance", description: "How services and work orders behave on the Maintenance desk. Used only while Maintenance is switched on.",
    sections: [{
      title: "Maintenance", settings: [
        c("maintenance.workOrderStopsTruck", "A new work order stops the truck", "While the order is not done, the truck can't be given a trip or leave on one. Each order can say otherwise.", sw),
        c("maintenance.defectStopsTruck", "A defect the driver reports stops the truck", "Off: the order is opened and the office decides, since the driver is usually on the road.", sw),
        ...DUE_SOON.map((n) => c(`maintenance.${n.key}`, n.title, n.description, { kind: "number", unit: n.unit, step: n.step, min: BOUNDS[n.key]?.[0], max: BOUNDS[n.key]?.[1] })),
      ],
    }],
  },
  {
    key: "freight", title: "Freight", description: "How the company carries consignments, holds a truck at a stop, prices freight and counts a trip's profit.",
    sections: [
      { title: "Everyday", description: "The settings most transporters change.", settings: FREIGHT_SECTIONS.flatMap((s) => s.settings).filter((s) => EVERYDAY.includes(s.key)).map((s) => c(`freight.${s.key}`, s.title, s.description, s.control)) },
      ...FREIGHT_SECTIONS.map((s) => ({ title: s.title, description: s.description, settings: s.settings.filter((x) => !EVERYDAY.includes(x.key)).map((x) => c(`freight.${x.key}`, x.title, x.description, x.control)) })),
    ],
  },
  {
    key: "workspace", title: "Words and stages", description: "What the app calls things, and the stages a trip goes through.",
    sections: [],
  },
  {
    key: "desks", title: "Desks", description: "The desks people choose from after signing in, and the screens each lists.",
    sections: [],
  },
  {
    key: "money", title: "Money and billing", description: "How money is converted, and how customers are invoiced.",
    sections: [
      {
        title: "Converting money", description: "Every conversion follows these: invoices and payments, driver advances, expenses and budgets in other currencies.", settings: [
          f("money.rateBasis", "Which rate to convert at", "A day's rate can carry the bank's buying and selling rates as well as the mid rate. A day without the one chosen uses its mid rate.", choice([{ value: "mid", label: "Mid" }, { value: "buying", label: "Buying" }, { value: "selling", label: "Selling" }])),
          f("money.viaPivot", "Convert through another currency", "With no rate between two currencies, go through the one below: TZS to KES as TZS to USD to KES. Off: such a conversion is refused until the rate is added.", sw),
          f("money.pivotCurrencyId", "Through", "The currency conversions go through.", { kind: "list", list: "currencies", empty: "US dollar, when there is one" }, { when: (v) => v("finance", "money.viaPivot") === true }),
        ],
      },
      {
        title: "Invoicing customers", description: "Used only while Billing is switched on. Rate contracts and the rates typed on consignments set the prices.", settings: [
          f("billing.invoiceFrom", "Invoice from", "Each closed trip: closing a trip drafts its invoice. A nomination: one invoice once all its trips are closed. On demand: Finance picks the trips.", choice([{ value: "trip", label: "Each closed trip" }, { value: "nomination", label: "A nomination" }, { value: "on_demand", label: "On demand" }])),
          f("billing.billOn", "Charge on", "The quantity a per-tonne or per-litre rate is charged on.", choice([{ value: "delivered", label: "Delivered" }, { value: "loaded", label: "Loaded" }])),
          f("billing.shortageOnInvoice", "Take shortages off the invoice", "A shortage beyond the allowance is deducted from the customer's invoice at the shortage policy's price.", choice([{ value: "deduct", label: "Deduct" }, { value: "none", label: "Don't deduct" }])),
          f("billing.paymentTermsDays", "Payment terms", "Days from the invoice date to its due date, for a customer whose record doesn't set its own.", { kind: "number", unit: "days", step: 1, min: 0, max: 365 }),
          f("billing.taxMode", "Tax", "Per customer and product: each customer rate carries its own VAT rate, and a rate without one uses the rate below.", choice([{ value: "none", label: "None" }, { value: "single", label: "One VAT rate" }, { value: "per_customer_product", label: "Per customer and product" }])),
          f("billing.taxRatePercent", "VAT rate", "Charged on every line of an invoice.", { kind: "number", unit: "%", step: 0.5, min: 0, max: 100 }, { when: (v) => v("finance", "billing.taxMode") !== "none" }),
          f("billing.taxLabel", "Name of the tax", "What invoices call it: VAT, GST, TVA.", { kind: "text", max: 20 }, { when: (v) => v("finance", "billing.taxMode") !== "none" }),
          f("billing.pricesIncludeTax", "Prices include tax", "On: a customer rate is the price with tax, and the invoice shows the tax inside it. Off: tax is added on top.", sw, { when: (v) => v("finance", "billing.taxMode") !== "none" }),
          f("billing.revaluation", "Revalue open invoices", "At each month's or quarter's end, invoices still owed in another currency are valued at that day's rate.", choice([{ value: "off", label: "Off" }, { value: "monthly", label: "Monthly" }, { value: "quarterly", label: "Quarterly" }])),
          f("billing.ageingBucketsDays", "Ageing columns", "Where each column ends, in days past the due date. 30, 60, 90 gives current, 1–30, 31–60, 61–90 and over 90.", { kind: "days" }),
        ],
      },
    ],
  },
  {
    key: "feed", title: "Exchange-rate feed", description: "Where the day's exchange rates come from, which currencies, and when.",
    sections: [{
      title: "Exchange-rate feed", settings: [
        { doc: "feed", path: "provider", title: "Where rates come from", description: "Manual: Finance types each day's rates. A provider needs its key, set on the company's rates connection.", control: { kind: "list", list: "providers" } },
        { doc: "feed", path: "currencyIds", title: "Currencies fetched", description: "Rates against the base currency for each of these.", control: { kind: "list-chips", list: "currencies" }, when: (v) => v("feed", "provider") !== "manual" },
        { doc: "feed", path: "fetchAt", title: "Fetched at", description: "The time each day, in the company's time zone.", control: { kind: "text", type: "time", max: 5 }, when: (v) => v("feed", "provider") !== "manual" },
      ],
    }],
  },
];

export const ALL_SETTINGS = CATALOG.flatMap((g) => g.sections.flatMap((s) => s.settings));
export const settingKey = (s: Pick<CatalogSetting, "doc" | "path">) => `${s.doc}:${s.path}`;
