import { registerImportShape, type RowData, type ShapeTools } from '../../../core/masters/importShape.js';
import type { ImportColumn } from '../../../core/masters/importColumns.js';
import type { Plain } from '../../../core/masters/types.js';
import { CONTRACT_BASES, CONTRACT_CHARGE_ON } from '../../freight/models/freight.model.js';

/**
 * How the records a company starts with lie in a spreadsheet (issue #41): a customer with its contact person on one
 * row, a route as "loads at, offloads at, km", a contract with one row for each route and product.
 */

const column = (path: string, label: string, kind: ImportColumn['kind'], more: Partial<ImportColumn> = {}): ImportColumn => ({ path, label, kind, required: false, ...more });
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const without = (o: Plain) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
/** "ALC 4821", "alc-4821" and "ALC4821" are one plate. */
export const plateKey = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

/* ---------- Customers and partners: the main contact and the address on the same row ---------- */

const mainContact = (contacts: Plain[]) => { const at = contacts.findIndex((c) => c.isPrimary); return at < 0 ? 0 : at; };
const mainAddress = (addresses: Plain[]) => { const at = addresses.findIndex((a) => a.isDefault); return at < 0 ? 0 : at; };

registerImportShape('parties', {
  columns: [
    column('$contactName', 'Contact person', 'text'),
    column('$contactPhone', 'Contact phone', 'phone'),
    column('$contactEmail', 'Contact e-mail', 'text'),
    column('$street', 'Street address', 'text'),
    column('$town', 'Town', 'ref', { target: 'cities' }),
  ],
  makes: { $contactName: 'contacts', $contactPhone: 'contacts', $contactEmail: 'contacts', $street: 'addresses', $town: 'addresses' },
  blame: { contacts: '$contactPhone', addresses: '$street' },
  keys: [{ path: 'taxId', field: 'taxId', key: (t) => t.trim().toUpperCase() }],
  complete: (text, company) => ({ soft: { countryId: text('taxId') ? company.countryId : undefined } }),
  read: (record) => {
    const contacts = (record.contacts ?? []) as Plain[];
    const addresses = (record.addresses ?? []) as Plain[];
    const c = contacts[mainContact(contacts)];
    const a = addresses[mainAddress(addresses)];
    return { $contactName: str(c?.name), $contactPhone: str(c?.phone), $contactEmail: str(c?.email), $street: str(a?.line1), $town: a?.cityId ? String(a.cityId) : undefined };
  },
  build: async (row, existing, tools) => {
    const out: Plain = {};
    const contacts = ((existing?.contacts ?? []) as Plain[]).map((c) => ({ ...c }));
    if (row.$contactName || row.$contactPhone || row.$contactEmail) {
      if (!row.$contactPhone && !row.$contactEmail && !contacts[0]?.whatsapp) tools.problem('$contactPhone', 'Give a phone number or an e-mail for the contact person');
      const at = mainContact(contacts);
      contacts[at] = without({ ...contacts[at], name: row.$contactName ?? str(row.name) ?? str(existing?.name), phone: row.$contactPhone, email: row.$contactEmail, isPrimary: true });
      out.contacts = contacts;
    }
    const addresses = ((existing?.addresses ?? []) as Plain[]).map((a) => without({ ...a, cityId: a.cityId ? String(a.cityId) : undefined }));
    if (row.$street || row.$town) {
      const at = mainAddress(addresses);
      // Many lists give only the town: it is the address until somebody writes the street.
      const town = row.$town ? await tools.record('cities', String(row.$town)) : undefined;
      addresses[at] = without({ kind: 'billing', isDefault: true, ...addresses[at], line1: row.$street ?? str(town?.name), cityId: row.$town });
      out.addresses = addresses;
    }
    return out;
  },
});

/* ---------- Places, trucks, trailers, drivers ---------- */

registerImportShape('places', {
  names: { 'address.line1': 'Street address', 'address.line2': 'Address line 2', 'address.cityId': 'Address town', 'address.postalCode': 'Postal code', 'location.lat': 'Latitude', 'location.lng': 'Longitude', cityId: 'Town' },
});

// A town's country is its province's. Written, it tells which "Central" is meant, and where a new province goes.
registerImportShape('cities', {
  columns: [column('$country', 'Country', 'ref', { target: 'countries' })],
  names: { 'location.lat': 'Latitude', 'location.lng': 'Longitude' },
  makes: { $country: 'countryId' },
  read: (record) => ({ $country: record.countryId ? String(record.countryId) : undefined }),
  build: async () => ({}),
});

registerImportShape('vehicles', { keys: [{ path: 'registrationNumber', field: 'registrationKey', key: plateKey }] });

registerImportShape('trailers', {
  columns: [column('$compartments', 'Compartments (L)', 'text')],
  makes: { $compartments: 'compartments' },
  blame: { compartments: '$compartments' },
  keys: [{ path: 'registrationNumber', field: 'registrationKey', key: plateKey }],
  read: (record) => ({ $compartments: ((record.compartments ?? []) as Plain[]).map((c) => String(c.capacityL)).join('; ') || undefined }),
  build: async (row, existing, tools) => {
    if (!row.$compartments) return existing?.compartments ? { compartments: [] } : {};
    const parts = String(row.$compartments).split(/[;/|+\n]|,\s+/).map((p) => p.trim()).filter(Boolean);
    const sizes = parts.map((p) => Number(p.replace(/\s*(l|litres|liters)$/i, '').replace(/[\s,]/g, '')));
    if (sizes.some((n) => !Number.isFinite(n) || n <= 0)) { tools.problem('$compartments', 'Write the litres of each compartment, like 9000; 9000; 8000'); return {}; }
    const before = (existing?.compartments ?? []) as Plain[];
    return { compartments: sizes.map((capacityL, i) => ({ number: Number(before[i]?.number ?? i + 1), capacityL })) };
  },
});

registerImportShape('drivers', {
  names: {
    'address.line1': 'Street address', 'address.line2': 'Address line 2', 'address.cityId': 'Town', 'address.postalCode': 'Postal code',
    'licence.issuedByCountryId': 'Licence country', 'licence.expiryDate': 'Licence expires on', 'licence.issueDate': 'Licence issued on', 'passport.expiryDate': 'Passport expires on', 'passport.issueDate': 'Passport issued on',
    'professionalPermit.expiryDate': 'Professional permit expires on', medicalExpiryDate: 'Medical expires on', 'nationalId.typeKey': 'National ID type',
    'taxIds.tpin': 'TPIN', 'taxIds.napsa': 'NAPSA number', 'taxIds.nhima': 'NHIMA number', whatsapp: 'WhatsApp',
    'emergencyContact.name': 'Emergency contact', 'emergencyContact.relation': 'Emergency contact is their', 'emergencyContact.phone': 'Emergency phone',
  },
  // A list with the whole name in one column; the last word is the last name.
  columns: [column('$fullName', 'Full name', 'text')],
  keys: [{ path: 'phone', field: 'phone' }, { path: 'licence.number', field: 'licence.number', key: (t) => t.trim().toUpperCase() }],
  complete: (text, company) => {
    const full = text('$fullName')?.trim().replace(/\s+/g, ' ');
    const turned = full?.includes(',') ? full.split(',').map((p) => p.trim()).reverse().join(' ') : full;
    const words = turned?.split(' ') ?? [];
    return {
      hard: words.length > 1 ? { firstName: words.slice(0, -1).join(' '), lastName: words.at(-1) } : { firstName: words[0] },
      soft: { 'nationalId.countryId': text('nationalId.number') ? company.countryId : undefined },
    };
  },
});

/* ---------- Routes: where it loads, where it offloads, how far ---------- */

interface Stop { placeId: string; kind: string; legKm: number; borderPostId?: string }
const stopsOf = (record?: Plain) => ((record?.stops ?? []) as Plain[]).map((s) => ({ placeId: String(s.placeId), kind: String(s.kind), legKm: Number(s.legKm), ...(s.borderPostId ? { borderPostId: String(s.borderPostId) } : {}) })) as Stop[];
/** A sheet's row holds one start, a loading place, stops between, an offloading place and an end. */
const fits = (stops: Stop[]) => stops.length >= 4 && stops[0]!.kind === 'start' && stops[1]!.kind === 'load' && stops.at(-2)!.kind === 'offload' && stops.at(-1)!.kind === 'end';
const round = (n: number) => Math.round(n * 10) / 10;

async function readRoute(record: Plain, tools: ShapeTools): Promise<RowData> {
  const stops = stopsOf(record);
  if (!fits(stops)) return {};
  const [start, load] = [stops[0]!, stops[1]!];
  const [offload, end] = [stops.at(-2)!, stops.at(-1)!];
  const between = stops.slice(2, -2);
  const names = await Promise.all(between.map(async (s) => {
    const name = (s.borderPostId ? await tools.record('border-posts', s.borderPostId) : await tools.record('places', s.placeId))?.name;
    return `${s.kind === 'load' ? 'Load at ' : s.kind === 'offload' ? 'Offload at ' : ''}${String(name ?? '')} ${s.legKm}`;
  }));
  return {
    $from: load.placeId, $to: offload.placeId,
    $km: round([...between, offload].reduce((sum, s) => sum + s.legKm, 0)),
    $via: names.join('; ') || undefined,
    ...(start.placeId !== load.placeId || load.legKm ? { $start: start.placeId, $startKm: load.legKm } : {}),
    ...(end.placeId !== offload.placeId || end.legKm ? { $end: end.placeId, $endKm: end.legKm } : {}),
  };
}

async function buildRoute(row: RowData, existing: Plain | undefined, tools: ShapeTools): Promise<Plain> {
  if (existing && !fits(stopsOf(existing))) { tools.problem('$via', 'This route has stops a spreadsheet can\'t hold. Change them on the route itself, and leave these cells empty'); return {}; }
  const [from, to, km] = [str(row.$from), str(row.$to), row.$km];
  if (!from || !to || typeof km !== 'number') return {};
  const between: Stop[] = [];
  for (const part of String(row.$via ?? '').split(/[;\n|]/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^(load(?:s|ing)? at |offload(?:s|ing)? at )?(.+?)[\s,:(-]+([\d.,]+)\s*(?:km)?\)?$/i.exec(part);
    if (!m) { tools.problem('$via', `Write each stop with the km from the stop before it, like "Nakonde 934". "${part}" has no km`); return {}; }
    const legKm = Number(m[3]!.replace(/,(?=\d{3}\b)/g, '').replace(',', '.'));
    const kind = !m[1] ? 'via' : /^off/i.test(m[1]) ? 'offload' : 'load';
    const name = m[2]!.trim();
    const border = kind === 'via' ? await tools.peek('border-posts', name) : null;
    const placeId = border ? String((await tools.record('border-posts', border))?.placeId ?? '') || await tools.peek('places', name) : await tools.find('places', name, '$via');
    if (!placeId) { if (border) tools.problem('$via', `The border post ${name} has no place yet. Give it one under Border posts first`); return {}; }
    between.push({ placeId, kind: border ? 'border' : kind, legKm, ...(border ? { borderPostId: border } : {}) });
  }
  const last = round(km - between.reduce((sum, s) => sum + s.legKm, 0));
  if (last < 0) { tools.problem('$via', `The stops on the way add up to more than the ${km} km of the whole route. Write the km from the stop before, not from the start`); return {}; }
  const start = str(row.$start) ?? from;
  const end = str(row.$end) ?? to;
  if (start !== from && typeof row.$startKm !== 'number') { tools.problem('$startKm', 'Needed when the truck starts somewhere other than the loading place'); return {}; }
  if (end !== to && typeof row.$endKm !== 'number') { tools.problem('$endKm', 'Needed when the truck ends somewhere other than the offloading place'); return {}; }
  return {
    stops: [
      { placeId: start, kind: 'start', legKm: 0 },
      { placeId: from, kind: 'load', legKm: start === from ? 0 : Number(row.$startKm) },
      ...between,
      { placeId: to, kind: 'offload', legKm: last },
      { placeId: end, kind: 'end', legKm: end === to ? 0 : Number(row.$endKm) },
    ],
  };
}

const place = { target: 'places' };
registerImportShape('routes', {
  columns: [
    column('$from', 'Loads at', 'ref', { ...place, required: true }),
    column('$to', 'Offloads at', 'ref', { ...place, required: true }),
    column('$km', 'Distance (km)', 'number', { required: true }),
    column('$via', 'Stops on the way', 'text'),
    column('$start', 'Starts at', 'ref', place),
    column('$startKm', 'From start to loading (km)', 'number'),
    column('$end', 'Ends at', 'ref', place),
    column('$endKm', 'From offloading to end (km)', 'number'),
  ],
  made: ['name'],
  makes: Object.fromEntries(['$from', '$to', '$km', '$via', '$start', '$startKm', '$end', '$endKm'].map((c) => [c, 'stops'])),
  blame: { stops: '$via' },
  complete: (text) => ({ soft: { name: text('$from') && text('$to') ? `${text('$from')} to ${text('$to')}` : undefined } }),
  read: readRoute,
  build: buildRoute,
});

/* ---------- Rate contracts: one row for each route and product ---------- */

const line = (path: string, label: string, kind: ImportColumn['kind'], more: Partial<ImportColumn>) => column(`lines.${path}`, label, kind, { line: true, required: true, ...more });
registerImportShape('rate-contracts', {
  columns: [
    line('routeId', 'Route', 'ref', { target: 'routes' }),
    line('productId', 'Product', 'ref', { target: 'products' }),
    line('basis', 'Charged', 'choice', { choices: [...CONTRACT_BASES] }),
    line('price', 'Price', 'money', {}),
    line('chargeOn', 'On the quantity', 'choice', { choices: [...CONTRACT_CHARGE_ON] }),
  ],
  made: ['name', 'currencyId'],
  currencyFrom: 'currencyId',
  complete: (text, company) => ({ soft: { name: text('customerId') ? `${text('customerId')} rates` : undefined, currencyId: company.baseCurrencyId } }),
  lines: { field: 'lines', key: (l) => `${String(l.routeId)}:${String(l.productId)}` },
});
