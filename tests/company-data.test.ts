import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { readFile } from '../src/core/export/readWorkbook.js';
import { workbook, type SheetCell, type SheetSpec } from '../src/core/export/xlsx.js';
import { api, bearer, signUp, startDatabase, stopDatabase, userWithRole, type Session } from './helpers.js';

/**
 * A company sends all its data in one Excel file: our workbook filled in, or its own sheets. Every row is checked
 * first, good ones load parents first, and an upload can be taken back.
 */
const BASE = '/api/v1/meta/company-data';
let owner: Session;

const raw = (req: ReturnType<ReturnType<typeof api>['get']>) => req.buffer(true).parse((res, done) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => done(null, Buffer.concat(c))); });
const download = async (path: string, who = owner) => (await raw(api().get(`${BASE}${path}`).set(bearer(who))).expect(200)).body as Buffer;
const send = async (name: string, body: Buffer, who = owner, master?: string) => {
  const res = await api().post(`${BASE}/uploads`).query({ name, ...(master ? { master } : {}) }).set(bearer(who)).set('Content-Type', 'application/octet-stream').send(body);
  return res.status === 201 ? settled(res.body.data, who) : res;
};
const settled = async (upload: any, who = owner): Promise<any> => {
  let u = upload;
  for (let i = 0; i < 600 && ['checking', 'loading', 'undoing'].includes(u.status); i++) {
    await new Promise((r) => { setTimeout(r, 100); });
    u = (await api().get(`${BASE}/uploads/${u.id}`).set(bearer(who)).expect(200)).body.data;
  }
  return u;
};
const load = async (id: string, update = false, who = owner) => settled((await api().post(`${BASE}/uploads/${id}/load`).set(bearer(who)).send({ update }).expect(200)).body.data, who);
const rowsOf = async (id: string, query: object = {}) => (await api().get(`${BASE}/uploads/${id}/rows`).query({ limit: 200, ...query }).set(bearer(owner)).expect(200)).body.data.rows as any[];
const list = async (master: string, query: object = {}) => (await api().get(`/api/v1/${master}`).query({ limit: 100, ...query }).set(bearer(owner)).expect(200)).body.data as any[];
const match = async (id: string, sheets: object[]) => settled((await api().put(`${BASE}/uploads/${id}/matching`).set(bearer(owner)).send({ sheets }).expect(200)).body.data);

/** Our workbook with rows written under the example, by column name. */
async function filled(rows: Record<string, Record<string, SheetCell>[]>, from?: Buffer): Promise<Buffer> {
  const book = readFile(from ?? await download('/workbook'), 'workbook.xlsx');
  const sheets: SheetSpec[] = book.sheets.map((s) => {
    const head = s.rows[0]?.cells.map((c) => String(c?.v ?? '').replace(/ \*$/, '')) ?? [];
    const kept = s.rows.map((r) => r.cells.map((c): SheetCell => (c ? (c.t === 'd' ? { date: String(c.v) } : c.v as string | number) : null)));
    const more = (rows[s.name] ?? []).map((r) => { for (const k of Object.keys(r)) assert.ok(head.includes(k), `${s.name} has no column ${k}: ${head.join(' | ')}`); return head.map((h) => r[h] ?? null); });
    return { name: s.name, hidden: s.hidden, rows: [...kept, ...more] };
  });
  return workbook(sheets);
}
const sheet = (name: string, rows: SheetCell[][]): Buffer => workbook([{ name, rows }]);

const FLEET: Record<string, Record<string, SheetCell>[]> = {
  'Customers and partners': [
    { Name: 'Kitwe Smelting Ltd', Roles: 'Customer; Consignor', 'Contact person': 'Ruth Mwale', 'Contact phone': 260977111001, Town: 'Kitwe', 'Tax ID': '1002003001', 'Payment terms days': 30, 'Credit limit': 250000 },
    { Name: 'Dar Port Handling', Roles: 'consignee' },
  ],
  Places: [{ Name: 'Kitwe smelter', Type: 'Plant', Town: 'Kitwe', 'Owner party': 'Kitwe Smelting Ltd' }, { Name: 'Lusaka yard', Type: 'yard' }, { Name: 'Kapiri weighbridge', Type: 'Weighbridge' }],
  Goods: [{ Name: 'Copper cathode', Group: 'Copper', Unit: 'Tonne' }],
  Trucks: [
    { 'Registration number': 'BAA 1001', Make: 'Scania', Model: 'G460', 'Vehicle type': 'Prime mover (horse)', Year: 2019, 'Odometer (km)': 210500 },
    { 'Registration number': 'BAA 1002', Code: 'T02', Make: 'Foton', Model: 'Auman', 'Vehicle type': 'PRIME', 'Km per L loaded': '1,9' },
  ],
  Trailers: [{ 'Registration number': 'BAT 2001', 'Trailer type': 'Fuel tanker', 'Compartments (L)': '12000; 12000; 11000' }, { 'Registration number': 'BAT 2002', 'Trailer type': 'Flatbed', 'Capacity (kg)': 30000 }],
  Drivers: [{ 'First name': 'Joseph', 'Last name': 'Tembo', Phone: '0977 222 001', 'Licence number': 'ZDL-7781', 'Licence expires on': { date: '2029-05-31' }, 'National ID number': '223344/10/1', 'Assigned vehicle': 'BAA1001' }],
  Routes: [{ 'Loads at': 'Kitwe smelter', 'Offloads at': 'Lusaka yard', 'Distance (km)': 358, 'Stops on the way': 'Kapiri weighbridge 175', 'Standard days': 2 }],
  'Rate contracts': [{ 'Contract number': 'KS-01', Customer: 'Kitwe Smelting Ltd', Route: 'Kitwe smelter to Lusaka yard', Product: 'Copper cathode', Charged: 'Per tonne', Price: 1150.5, 'On the quantity': 'Loaded', From: { date: '2026-01-01' } }],
};

before(async () => {
  await startDatabase();
  owner = await signUp('Owner');
  const ref = async (key: string, code: string) => (await list(key, { search: code })).find((r) => r.code === code)?.id as string;
  let zmw = await ref('currencies', 'ZMW');
  zmw ??= (await api().post('/api/v1/currencies').set(bearer(owner)).send({ code: 'ZMW', name: 'Zambian kwacha', symbol: 'K', minorUnits: 2 }).expect(201)).body.data.id;
  if (!(await ref('currencies', 'USD'))) await api().post('/api/v1/currencies').set(bearer(owner)).send({ code: 'USD', name: 'US dollar', symbol: '$', minorUnits: 2 }).expect(201);
  let zm = await ref('countries', 'ZM');
  zm ??= (await api().post('/api/v1/countries').set(bearer(owner)).send({ code: 'ZM', name: 'Zambia', iso3: 'ZMB', dialCode: '+260', currencyId: zmw }).expect(201)).body.data.id;
  await api().put('/api/v1/company').set(bearer(owner)).send({ legalName: 'Mwale Haulage', countryId: zm, baseCurrencyId: zmw }).expect((r) => assert.ok(r.status < 300, JSON.stringify(r.body)));
  await api().post('/api/v1/meta/starter-lists').set(bearer(owner)).expect(201);
});
after(stopDatabase);

describe('the workbook', () => {
  test('says how to fill it in, then has a sheet for each kind of record in the order to fill them', async () => {
    const book = readFile(await download('/workbook'), 'w.xlsx');
    assert.deepEqual(book.sheets.filter((s) => !s.hidden).map((s) => s.name), ['Start here', 'Customers and partners', 'Towns', 'Places', 'Goods', 'Trucks', 'Trailers', 'Drivers', 'Routes', 'Rate contracts']);
    const trucks = book.sheets.find((s) => s.name === 'Trucks')!;
    const head = trucks.rows[0]!.cells.map((c) => String(c?.v ?? ''));
    assert.ok(head.includes('Registration number *') && head.includes('Make *') && head.includes('Year'), head.join(' | '));
    assert.match(String(trucks.rows[1]!.cells[0]!.v), /What to write/);
    assert.match(String(trucks.rows[2]!.cells[0]!.v), /Example, not loaded/);
  });

  test('sent back empty, it says where to write; the example is never loaded', async () => {
    const res = await send('workbook.xlsx', await download('/workbook'));
    assert.equal(res.status, 422);
    assert.match(res.body.error?.message ?? res.body.message, /no rows yet/);
  });

  test('filled in, every sheet loads in one go, each finding the records on the others', async () => {
    const checked = await send('company.xlsx', await filled(FLEET));
    const problems = checked.id ? await rowsOf(checked.id, { status: 'problem' }) : checked.body;
    assert.deepEqual([checked.status, checked.counts], ['checked', { new: 13, change: 0, same: 0, problem: 0 }], JSON.stringify(problems, null, 1));
    assert.equal((await list('vehicles')).length, 0, 'nothing is saved by the check');
    assert.deepEqual(checked.names.map((n: any) => [n.label, n.names.sort()]).sort(), [['Product groups', ['Copper']], ['Vehicle makes', ['Foton']], ['Vehicle models', ['Auman', 'G460']]]);
    const done = await load(checked.id);
    assert.deepEqual([done.status, done.done.failed, done.done.added], ['loaded', 0, 17], JSON.stringify(await rowsOf(checked.id, { status: 'failed' })));
    const party = (await list('parties', { search: 'Kitwe Smelting' }))[0];
    assert.deepEqual([party.contacts[0].name, party.contacts[0].phone, party.taxId, party.creditLimit.amountMinor], ['Ruth Mwale', '+260977111001', '1002003001', 25000000]);
    const trucks = await list('vehicles');
    assert.deepEqual(trucks.map((t) => [t.code, t.registrationNumber, t.kmPerLLoaded]).sort(), [['BAA-1001', 'BAA 1001', undefined], ['T02', 'BAA 1002', 1.9]]);
    const driver = (await list('drivers'))[0];
    assert.deepEqual([driver.phone, driver.licence.expiryDate.slice(0, 10), driver.assignedVehicleId], ['+260977222001', '2029-05-31', trucks.find((t) => t.code === 'BAA-1001').id]);
    const route = (await list('routes'))[0];
    assert.deepEqual([route.name, route.totalKm, route.stops.map((s: any) => [s.kind, s.legKm])], ['Kitwe smelter to Lusaka yard', 358, [['start', 0], ['load', 0], ['via', 175], ['offload', 183], ['end', 0]]]);
    const contract = (await list('rate-contracts'))[0];
    assert.deepEqual([contract.code, contract.lines.length, contract.lines[0].price.amountMinor, contract.lines[0].routeId], ['KS-01', 1, 115050, route.id]);
    const tanker = (await list('trailers', { search: '2001' }))[0];
    assert.deepEqual([tanker.capacityL, tanker.compartments.length], [35000, 3]);
    const log = (await api().get('/api/v1/audit-logs').query({ entity: 'company-data' }).set(bearer(owner)).expect(200)).body.data;
    assert.match(log[0].summary, /Loaded company\.xlsx: 17 added/);
  });

  test('sent again, everything is unchanged and nothing is added twice', async () => {
    const again = await send('company.xlsx', await filled(FLEET));
    assert.deepEqual(again.counts, { new: 0, change: 0, same: 13, problem: 0 }, JSON.stringify((await rowsOf(again.id)).filter((r) => r.status !== 'same')));
    const done = await load(again.id, true);
    assert.deepEqual(done.done, { added: 0, changed: 0, left: 0, failed: 0 });
  });

  test('downloaded with today\'s data and sent straight back, nothing changes; a correction shows what changes and waits for a yes', async () => {
    const data = await download('/workbook?filled=true');
    const same = await send('data.xlsx', data);
    assert.deepEqual([same.counts.same, same.counts.new, same.counts.change, same.counts.problem], [14 + (await api().get('/api/v1/cities').set(bearer(owner)).expect(200)).body.meta.total, 0, 0, 0], JSON.stringify((await rowsOf(same.id)).filter((r) => r.status !== 'same')));
    const changed = await send('more.xlsx', await filled({ Trucks: [{ 'Registration number': 'baa-1002', Colour: 'Red', Year: 2021 }], 'Rate contracts': [{ 'Contract number': 'KS-01', Route: 'Kitwe smelter to Lusaka yard', Product: 'Copper cathode', Price: 1200 }] }));
    assert.deepEqual(changed.counts, { new: 0, change: 2, same: 0, problem: 0 }, JSON.stringify(await rowsOf(changed.id)));
    const rows = await rowsOf(changed.id);
    assert.deepEqual(rows.find((r) => r.sheet === 'Trucks').changes, [{ column: 'Year', from: '', to: '2021' }, { column: 'Colour', from: '', to: 'Red' }]);
    assert.deepEqual(rows.find((r) => r.sheet === 'Rate contracts').changes, [{ column: 'Price', from: '1,150.5 ZMW', to: '1,200 ZMW' }]);
    const left = await load(changed.id, false);
    assert.deepEqual(left.done, { added: 0, changed: 0, left: 2, failed: 0 });
    assert.equal((await list('vehicles', { search: '1002' }))[0].colour, undefined);
    const yes = await load(changed.id, true);
    assert.deepEqual([yes.done.changed, yes.done.left], [2, 0]);
    const truck = (await list('vehicles', { search: '1002' }))[0];
    assert.deepEqual([truck.colour, truck.year, truck.code], ['Red', 2021, 'T02']);
    assert.equal((await list('rate-contracts'))[0].lines[0].price.amountMinor, 120000);
  });
});

describe('rows with problems', () => {
  test('each problem names its cell and says what to do; the good rows load and the rest come back as a file to fix', async () => {
    const file = await filled({
      Places: [{ Name: 'Mongu depot', Type: 'Depot' }, { Name: 'Choma site', Type: 'Spaceport' }, { Type: 'Depot' }],
      Trucks: [
        { 'Registration number': 'BAA 3001', Make: 'Scannia', 'Vehicle type': 'Rigid truck' },
        { 'Registration number': 'BAA 3002', Make: 'Scania', 'Vehicle type': 'Rigid truck', Year: 'about 2015', Ownership: 'Hired' },
        { 'Registration number': 'BAA 3003', Make: 'Scania', 'Vehicle type': 'Rigid truck', Year: 2015 },
        { 'Registration number': 'baa3003', Make: 'Scania', 'Vehicle type': 'Rigid truck', Year: 2016 },
      ],
      Drivers: [{ 'First name': 'Peter', 'Last name': 'Zulu', Phone: '+260 977 333 001' }, { 'First name': 'Paul', 'Last name': 'Phiri', Phone: '0977333001' }],
      Routes: [{ 'Loads at': 'Mongu depot', 'Offloads at': 'Choma site', 'Distance (km)': 600 }],
    });
    const u = await send('mixed.xlsx', file);
    const bad = await rowsOf(u.id, { status: 'problem' });
    const said = (sheetName: string, row: number) => bad.find((r) => r.sheet === sheetName && r.row === row)?.problems.map((p: any) => `${p.cell ?? ''} ${p.column}: ${p.message}`).join(' / ');
    assert.match(said('Places', 5)!, /^C5 Type: "Spaceport" isn't one of: Depot/);
    assert.match(said('Places', 6)!, /^B6 Name: Empty, but it is needed/);
    assert.match(said('Trucks', 4)!, /Make: No vehicle make called "Scannia"\. Did you mean Scania\?/);
    assert.match(said('Trucks', 5)!, /"about 2015" is not a number/);
    assert.match(said('Trucks', 7)!, /Registration number baa3003 appears twice in the file: row 6 has it too/);
    assert.match(said('Drivers', 5)!, /Phone 0977333001 appears twice/);
    assert.match(said('Routes', 4)!, /Choma site is on row 5 of Places, which has a problem/);
    assert.deepEqual(u.counts, { new: 3, change: 0, same: 0, problem: 7 });
    const done = await load(u.id);
    assert.deepEqual(done.done, { added: 3, changed: 0, left: 0, failed: 0 });

    const toFix = await download(`/uploads/${u.id}/problems`);
    const book = readFile(toFix, 'fix.xlsx');
    assert.deepEqual(book.sheets.map((s) => [s.name, s.rows.length - 1]), [['Places', 2], ['Trucks', 3], ['Drivers', 1], ['Routes', 1]]);
    assert.match(String(book.sheets[0]!.rows[1]!.cells[0]!.v), /Type: "Spaceport"/);
    // That file can be corrected and sent as it is.
    const again = await send('fixed.xlsx', toFix);
    assert.deepEqual([again.sheets.map((s: any) => s.kind), again.counts], [['Places', 'Trucks', 'Drivers', 'Routes'], { new: 0, change: 2, same: 0, problem: 5 }], 'the two that were doubled now find the ones that loaded');
  });

  test('a town the lists lack goes on the Towns sheet, with its province; a short name gets the full one suggested', async () => {
    const places = [{ Name: 'Mkushi farm block', Type: 'Plant', Town: 'Mkushi Boma' }, { Name: 'Tunduma yard', Type: 'Yard', Town: 'Tunduma Mjini' }];
    const without = await send('towns.xlsx', await filled({ Places: places, Trucks: [{ 'Registration number': 'BAF 9001', Make: 'Scania', 'Vehicle type': 'Prime mover' }] }));
    const said = (await rowsOf(without.id, { status: 'problem' })).flatMap((r) => r.problems.map((p: any) => p.message));
    assert.deepEqual(said, ['No city called "Mkushi Boma". Write its code or its exact name, or add it on the Towns sheet of the workbook', 'No city called "Tunduma Mjini". Write its code or its exact name, or add it on the Towns sheet of the workbook', 'No vehicle type called "Prime mover". Did you mean Prime mover (horse)?']);
    if (!(await list('countries', { search: 'Tanzania' })).length) await api().post('/api/v1/countries').set(bearer(owner)).send({ code: 'TZ', name: 'Tanzania', iso3: 'TZA', dialCode: '+255', currencyId: (await list('currencies', { search: 'ZMW' }))[0].id }).expect(201);
    const both = await send('towns.xlsx', await filled({ Towns: [{ Name: 'Mkushi Boma', Province: 'Faraway' }, { Name: 'Tunduma Mjini', Province: 'Faraway', Country: 'Tanzania' }], Places: places }));
    assert.deepEqual(both.counts, { new: 4, change: 0, same: 0, problem: 0 }, JSON.stringify(await rowsOf(both.id, { status: 'problem' })));
    const done = await load(both.id);
    assert.deepEqual([done.done.failed, done.done.added], [0, 6], JSON.stringify(await rowsOf(both.id, { status: 'failed' })));
    const [here, there] = [(await list('cities', { search: 'Mkushi Boma' }))[0], (await list('cities', { search: 'Tunduma Mjini' }))[0]];
    assert.notEqual(here.countryId, there.countryId, 'one name, a province in each country');
    assert.equal((await list('places', { search: 'Tunduma yard' }))[0].cityId, there.id);
  });

  test('two makes with a model of the same name each get their own, and R460 is not taken for a misspelt R450', async () => {
    const truck = (plate: string, Make: string, Model: string) => ({ 'Registration number': plate, Make, Model, 'Vehicle type': 'Prime mover (horse)' });
    const u = await send('models.xlsx', await filled({ Trucks: [truck('BAF 9101', 'Scania', 'Series 8'), truck('BAF 9102', 'Volvo', 'Series 8'), truck('BAF 9103', 'Scania', 'R450'), truck('BAF 9104', 'Scania', 'R460')] }));
    assert.equal(u.counts.problem, 0, JSON.stringify(await rowsOf(u.id, { status: 'problem' })));
    const done = await load(u.id);
    assert.equal(done.done.failed, 0, JSON.stringify(await rowsOf(u.id, { status: 'failed' })));
    const trucks = await list('vehicles', { search: 'BAF 91' });
    const models = await list('vehicle-models', { search: 'Series 8' });
    assert.equal(models.length, 2);
    for (const plate of ['BAF 9101', 'BAF 9102']) { const t = trucks.find((x) => x.registrationNumber === plate)!; assert.equal(models.find((m) => m.id === t.modelId)?.makeId, t.makeId, plate); }
    const again = await send('models.xlsx', await filled({ Trucks: [truck('BAF 9105', 'Scania', 'R470')] }));
    assert.equal(again.counts.problem, 0, 'R470 beside a saved R450');
  });

  test('a wrong file, a locked one, an old one or an empty one is refused in plain words', async () => {
    const refused = async (name: string, body: Buffer) => { const r = await send(name, body); assert.equal(r.status, 422, `${name}: ${JSON.stringify(r.body ?? r.counts)}`); return r.body.error.message as string; };
    const ole = (stream: string) => Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(1016), Buffer.from(stream, 'utf16le'), Buffer.alloc(512)]);
    assert.match(await refused('locked.xlsx', ole('EncryptedPackage')), /password/i);
    assert.match(await refused('old.xls', ole('Workbook')), /\.xlsx/);
    assert.match(await refused('scan.pdf', Buffer.from('%PDF-1.7 ...')), /PDF/);
    assert.match(await refused('photo.xlsx', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])), /picture/i);
    assert.match(await refused('empty.csv', Buffer.alloc(0)), /empty/i);
    assert.match(await refused('cut.xlsx', (await download('/workbook')).subarray(0, 3000)), /damaged|whole/i);
  });
});

describe('a company\'s own sheets', () => {
  test('a title over the table, its own headers, blank and total rows: matched by name, corrected once, remembered', async () => {
    const own = (rows: SheetCell[][]) => sheet('Fleet list 2026', [['MWALE HAULAGE LTD'], ['Fleet as at 1 March'], [], ['No.', 'Reg. No', 'Manufacturer', 'Mileage', 'Yr. of manuf.', 'Body'], ...rows, [], ['Total', null, null, 99]]);
    const u = await send('fleet.xlsx', own([[1, 'BAC 4001', 'Volvo', 99000, 2017, 'Rigid truck'], [2, 'BAC 4002', 'Volvo', '120 500', 2018, 'Rigid truck']]));
    const s = u.sheets[0];
    assert.deepEqual([s.kind, s.headerRow, s.rows], ['Trucks', 4, 2]);
    const path = (text: string) => s.headers.find((h: any) => h.text === text)?.path;
    assert.deepEqual([path('Reg. No'), path('Manufacturer'), path('Mileage'), path('No.')], ['registrationNumber', 'makeId', 'odometerKm', '']);
    assert.ok(s.missing.includes('vehicleTypeId'), 'the type still has to be matched');
    assert.equal(u.counts.problem, 2);
    const fixed = await match(u.id, [{ name: s.name, columns: s.headers.map((h: any) => ({ index: h.index, path: h.text === 'Body' ? 'vehicleTypeId' : h.text === 'Yr. of manuf.' ? 'year' : h.path })) }]);
    assert.deepEqual(fixed.counts, { new: 2, change: 0, same: 0, problem: 0 }, JSON.stringify(await rowsOf(u.id)));
    await load(u.id);
    assert.deepEqual((await list('vehicles', { search: 'BAC' })).map((v) => [v.odometerKm, v.year]).sort(), [[120500, 2018], [99000, 2017]]);
    const next = await send('fleet-april.xlsx', own([[1, 'BAC 4003', 'Volvo', 1000, 2020, 'Rigid truck']]));
    assert.deepEqual([next.counts.new, next.sheets[0].headers.find((h: any) => h.text === 'Body').path], [1, 'vehicleTypeId'], 'remembered');
  });

  test('a CSV with semicolons, decimal commas, the whole name in one column and phones as numbers', async () => {
    const csv = Buffer.from('\ufeffDriver name;Cell;NRC;Date joined\r\nMary Jane Lungu;260977444001;112233/44/1;03.02.2021\r\n"Sakala, Moses";0977444002;;15/06/2019\r\n', 'utf8');
    const u = await send('drivers.csv', csv);
    assert.deepEqual([u.sheets[0].kind, u.counts], ['Drivers', { new: 2, change: 0, same: 0, problem: 0 }], JSON.stringify([u.sheets[0], await rowsOf(u.id)]));
    await load(u.id);
    const drivers = (await list('drivers', { search: '44400' })).map((d) => [d.firstName, d.lastName, d.phone, d.joinedOn.slice(0, 10)]).sort();
    assert.deepEqual(drivers, [['Mary Jane', 'Lungu', '+260977444001', '2021-02-03'], ['Moses', 'Sakala', '+260977444002', '2019-06-15']]);
  });

  test('a list of suppliers says its role by its name, and a sheet nobody can place is asked about', async () => {
    const u = await send('book.xlsx', workbook([{ name: 'Suppliers', rows: [['Company', 'Tel'], ['Puma Energy', '0977555001']] }, { name: 'Notes', rows: [['Remember to call'], ['the bank']] }]));
    assert.deepEqual(u.sheets.map((s: any) => [s.name, s.kind, s.skip ?? null]), [['Suppliers', 'Customers and partners', null], ['Notes', '', 'unknown']]);
    assert.deepEqual([u.sheets[0].fixed, u.counts.new], [{ roles: 'Supplier' }, 1], JSON.stringify(await rowsOf(u.id)));
  });
});

describe('who may, and taking it back', () => {
  test('an upload is taken back: what nothing uses goes, what is used or changed since stays and says why', async () => {
    const u = await send('extra.xlsx', await filled({ Places: [{ Name: 'Solwezi pit', Type: 'Mine' }, { Name: 'Ndola bay', Type: 'Yard' }, { Name: 'Mufulira gate', Type: 'Yard' }], Goods: [{ Name: 'Sulphur', Group: 'Chemicals', Unit: 'Tonne' }] }));
    await load(u.id);
    const places = await list('places', { status: 'all' });
    const id = (name: string) => places.find((p) => p.name === name).id;
    await api().post('/api/v1/routes').set(bearer(owner)).send({ code: 'SOL', name: 'Solwezi to Lusaka', stops: [{ placeId: id('Solwezi pit'), kind: 'start', legKm: 0 }, { placeId: id('Solwezi pit'), kind: 'load', legKm: 0 }, { placeId: id('Lusaka yard'), kind: 'offload', legKm: 600 }, { placeId: id('Lusaka yard'), kind: 'end', legKm: 0 }] }).expect(201);
    const gate = places.find((p) => p.name === 'Mufulira gate');
    await api().patch(`/api/v1/places/${gate.id}`).set(bearer(owner)).send({ openingHours: 'All day', version: gate.version }).expect(200);
    const back = await settled((await api().post(`${BASE}/uploads/${u.id}/undo`).set(bearer(owner)).expect(200)).body.data);
    assert.equal(back.undone.removed, 3, 'the yard, the product and the group added for it');
    assert.deepEqual(back.undone.kept.map((k: any) => [k.title, k.reason]).sort(), [['Place Mufulira gate', 'It was changed since'], ['Place Solwezi pit', 'Used by 1 routes']]);
    const left = (await list('places', { status: 'all' })).map((p) => p.name);
    assert.ok(left.includes('Solwezi pit') && left.includes('Mufulira gate') && !left.includes('Ndola bay'));
    await api().post(`${BASE}/uploads/${u.id}/undo`).set(bearer(owner)).expect(409);
  });

  test('a role sees and loads only what it may add; someone who may add nothing is refused', async () => {
    const viewer = await userWithRole(owner, 'viewer');
    await api().get(BASE).set(bearer(viewer)).expect(403);
    await raw(api().get(`${BASE}/workbook`).set(bearer(viewer))).expect(403);
    const info = (await api().get(BASE).set(bearer(owner)).expect(200)).body.data;
    assert.ok(info.uploads.length > 3 && info.kinds[0].sheet === 'Customers and partners' && !info.missingLists.length);
    await api().get(`${BASE}/uploads/${info.uploads[0].id}`).set(bearer(viewer)).expect(404);
  });
});

describe('size', () => {
  test('5,000 rows are checked and loaded', { timeout: 300_000 }, async () => {
    const rows = Array.from({ length: 5000 }, (_, i): SheetCell[] => [`Site ${i + 1}`, i % 2 ? 'Customer site' : 'Warehouse', 'Lusaka', `Plot ${i + 1}`]);
    const started = Date.now();
    const u = await send('sites.xlsx', sheet('Places', [['Name', 'Type', 'Town', 'Address'], ...rows]));
    const checkedIn = Date.now() - started;
    assert.deepEqual([u.status, u.counts.new], ['checked', 5000], JSON.stringify(u.error));
    const done = await load(u.id);
    const loadedIn = Date.now() - started - checkedIn;
    assert.equal(done.done.added, 5000);
    console.log(`# 5,000 rows: checked in ${checkedIn} ms, loaded in ${loadedIn} ms`);
    assert.ok(checkedIn < 60_000, `checked in ${checkedIn} ms`);
  });
});
