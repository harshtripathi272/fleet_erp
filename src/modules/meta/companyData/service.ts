import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../core/errors/index.js';
import { readFile, type ReadFile } from '../../../core/export/readWorkbook.js';
import { logger } from '../../../core/logger/index.js';
import { audit } from '../../../core/masters/audit.js';
import { choiceWord, companyColumns, normal } from '../../../core/masters/importColumns.js';
import { carryOut, inLoadOrder, planImport, problemsOf, type Access, type Plan, type PlanSheet, type RowStatus } from '../../../core/masters/importPlan.js';
import { getMaster, getRefTarget, listMasters } from '../../../core/masters/registry.js';
import * as MasterService from '../../../core/masters/service.js';
import { usageOf } from '../../../core/masters/references.js';
import type { MasterDefinition, Plain } from '../../../core/masters/types.js';
import { storeForNew, storeOf } from '../../../core/storage/index.js';
import { companyFileKey, currentTenant } from '../../../core/tenancy/context.js';
import { assertMasterUnlocked, limitOn } from '../../../core/tenancy/controls.js';
import { areasOn } from '../../company/areas.js';
import { Company } from '../../company/company.model.js';
import { GUIDES, guideOf } from './guide.js';
import { readSheetShape, rowsOf, toRemember, type Kind } from './match.js';
import { DataMatching, DataUpload, DataUploadRow, type Matching, type SheetState, type Upload, type UploadRow } from './models.js';
import { buildWorkbook, problemsWorkbook, type BookSheet } from './workbook.js';

/**
 * A company's data in one Excel file: the workbook to fill in, an upload checked row by row before anything is saved,
 * the load, its history, and taking an upload back. The company's own people use it within their roles, locks and plan
 * limits; the platform uses it for any company. Checking and loading run on their own, so a page can close meanwhile.
 */

/** Whoever is asking: a person in the company, or the platform. */
export interface Who {
  userId?: string;
  name: string;
  requestId?: string;
  viaPlatform?: boolean;
  can: (master: string, action: 'read' | 'create' | 'update' | 'delete' | 'sensitive') => boolean;
}

/** Masters that hold people's access or the system's own set-up, not a company's lists. */
const NOT_DATA = new Set(['custom-records', 'lists', 'field-definitions', 'custom-masters', 'connections', 'roles', 'numbering-series', 'approval-policies', 'print-layouts', 'message-templates', 'notification-rules']);
const locked = (key: string) => { try { assertMasterUnlocked(key); return false; } catch { return true; } };
const contextFor = (who: Who, master: string) => ({ actorId: who.userId, requestId: who.requestId, canSeeSensitive: who.can(master, 'sensitive') });

const accessOf = (who: Who) => (master: string): Access => ({ create: who.can(master, 'create') && !locked(master), update: who.can(master, 'update') && !locked(master), sensitive: who.can(master, 'sensitive') });

/** What can be loaded for this company by this person: the eight a company starts with, then every other list. */
async function available(who: Who): Promise<MasterDefinition[]> {
  const on = await areasOn();
  const defs = listMasters().filter((d) => !d.managed?.create && !NOT_DATA.has(d.key) && (!d.module || on.has(d.module)) && who.can(d.key, 'create') && !locked(d.key));
  const first = GUIDES.map((g) => defs.find((d) => d.key === g.master)).filter((d): d is MasterDefinition => Boolean(d));
  return [...first, ...defs.filter((d) => !first.includes(d)).sort((a, b) => a.label.localeCompare(b.label))];
}
const nameOfSheet = (def: MasterDefinition) => guideOf(def.key)?.sheet ?? def.label;

const companyFacts = async () => {
  const company = await Company.findOne().select('legalName tradingName baseCurrencyId countryId').lean<{ legalName?: string; tradingName?: string; baseCurrencyId?: unknown; countryId?: unknown }>();
  const currency = company?.baseCurrencyId ? await getRefTarget('currencies')?.model.findById(company.baseCurrencyId).select('code').lean<{ code?: string }>() : null;
  return { name: company?.tradingName || company?.legalName || currentTenant().name, baseCurrencyId: company?.baseCurrencyId ? String(company.baseCurrencyId) : undefined, countryId: company?.countryId ? String(company.countryId) : undefined, baseCurrency: currency?.code };
};

/** The lists the sheets choose from that nothing can be loaded without: a truck needs a type, goods need a unit. */
const NEEDED = ['vehicle-types', 'trailer-types', 'units', 'product-groups'] as const;

export async function info(who: Who) {
  const defs = await available(who);
  if (!defs.length) throw new ForbiddenError('Your role does not allow adding records, so there is nothing to load here');
  const kinds = await Promise.all(defs.map(async (def) => {
    const limit = await limitOn(def.key, def.model);
    return {
      master: def.key, label: def.label, sheet: nameOfSheet(def), about: guideOf(def.key)?.about ?? def.description ?? '', usual: Boolean(guideOf(def.key)),
      records: await def.model.countDocuments({ status: { $ne: 'archived' } }), canChange: who.can(def.key, 'update'), ...(limit ? { limit: limit.max } : {}),
    };
  }));
  const missing = (await Promise.all(NEEDED.map(async (k) => ((await getMaster(k)?.model.exists({ status: 'active' })) ? null : getMaster(k)?.label)))).filter((l): l is string => Boolean(l));
  const busy = await DataUpload.findOne({ status: { $in: ['loading', 'undoing'] }, beatAt: { $gte: stale() } }).select('_id name').lean<{ _id: unknown; name: string }>();
  return { kinds, missingLists: missing, canAddLists: who.can('company', 'update'), busy: busy ? { id: String(busy._id), name: busy.name } : null };
}

export async function makeWorkbook(who: Who, options: { filled: boolean; masters?: string[] }): Promise<{ name: string; body: Buffer }> {
  const defs = await available(who);
  const chosen = options.masters?.length ? defs.filter((d) => options.masters!.includes(d.key)) : defs.filter((d) => guideOf(d.key));
  const list = chosen.filter((d) => !options.filled || who.can(d.key, 'read'));
  if (!list.length) throw new ForbiddenError('Your role does not allow adding any of these records');
  // Filling order: what others point at comes first, and the usual ones keep their own order.
  const order = [...inLoadOrder(list.filter((d) => !guideOf(d.key)).map((d) => d.key)), ...GUIDES.map((g) => g.master)];
  const company = await companyFacts();
  const sheets: BookSheet[] = [...list].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)).map((def) => ({ def, name: nameOfSheet(def), canSeeSensitive: who.can(def.key, 'sensitive') }));
  const body = await buildWorkbook(sheets, { company: company.name, baseCurrency: company.baseCurrency, baseCurrencyId: company.baseCurrencyId, filled: options.filled });
  const slug = company.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'Company';
  return { name: `${slug}-${options.filled ? 'data' : 'workbook'}.xlsx`, body };
}

/* ---------- Uploading and checking ---------- */

const stale = () => new Date(Date.now() - 2 * 60_000);
const wait = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
/** Runs on its own; whoever asked waits only a moment, then sees how far it is. */
const start = async (job: Promise<void>, ms = 2500) => { job.catch((err) => logger.error({ err }, 'Company data job failed')); await Promise.race([job.catch(() => undefined), wait(ms)]); };

async function bytesOf(upload: Upload): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await (await storeOf(upload)).open(upload.key)) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}
/** An upload shows every row it holds, so only its sender, and whoever may add and see all it holds, can open it. */
const mayOpen = (who: Who, u: Upload) => who.viaPlatform || (Boolean(who.userId) && String(u.by) === who.userId)
  || [...new Set(u.sheets.map((s) => s.master).filter(Boolean))].every((m) => who.can(m, 'create') && who.can(m, 'read') && (!getMaster(m)?.sensitive?.length || who.can(m, 'sensitive')));
const find = async (who: Who, id: string): Promise<Upload> => {
  const upload = await DataUpload.findById(id).lean<Upload>();
  if (!upload || !mayOpen(who, upload)) throw new NotFoundError('Upload not found');
  // The server stopped in the middle: what was loaded is there, and loading again takes up the rest.
  if (['checking', 'loading', 'undoing'].includes(upload.status) && upload.beatAt < stale()) {
    const error = upload.status === 'checking' ? 'Checking stopped before it finished. Check the file again.' : 'This stopped before it finished. What was done is kept; do it again to finish the rest.';
    await DataUpload.updateOne({ _id: upload._id, beatAt: upload.beatAt }, { status: 'stopped', error });
    return { ...upload, status: 'stopped', error };
  }
  return upload;
};

const kindsFor = async (defs: MasterDefinition[]): Promise<Kind[]> => Promise.all(defs.map(async (d) => ({ master: d.key, label: d.label, singular: d.singular, columns: await companyColumns(d) })));
const memory = async () => new Map((await DataMatching.find().lean<Matching[]>()).map((m) => [m.master, m]));

export async function upload(who: Who, rawName: string | undefined, body: Buffer, only?: string) {
  const defs = await available(who);
  if (only && !defs.some((d) => d.key === only)) throw new ForbiddenError('Your role does not allow adding these records');
  if (!defs.length) throw new ForbiddenError('Your role does not allow adding records');
  if (!body.length) throw new ValidationError('The file is empty');
  const name = (rawName ?? '').replace(/[\\/\u0000-\u001f]/g, '').trim().slice(0, 200) || 'Upload';
  const file = readFile(body, name);
  const kinds = await kindsFor(defs);
  const remembered = await memory();
  // The usual kinds are tried first; another list only when the sheet's name says so.
  const usual = kinds.filter((k) => guideOf(k.master));
  const sheets = file.sheets.filter((s) => !s.hidden || usual.some((k) => normal(guideOf(k.master)!.sheet) === normal(s.name))).map((s) => {
    const named = kinds.filter((k) => !guideOf(k.master) && [k.label, k.singular, k.master].some((w) => normal(w) === normal(s.name)));
    const known = [...remembered.values()].find((m) => m.sheets.includes(normal(s.name)) && kinds.some((k) => k.master === m.master));
    return readSheetShape(s, only ? kinds : named.length ? named : known ? [...usual, ...kinds.filter((k) => k.master === known.master && !usual.includes(k))] : usual, remembered, only ? { only } : undefined);
  });
  if (sheets.every((s) => s.skip === 'empty')) throw new ValidationError(sheets.some((s) => s.ours) ? 'The workbook has no rows yet. Write under the grey example row, save the file, and send it again.' : 'There are no rows in this file under its column names.');
  const { store, connectionId } = await storeForNew();
  const at = new Date();
  const key = companyFileKey(`${at.toISOString().slice(0, 7)}/company-data-${randomUUID()}.${file.kind}`);
  await store.put(key, body, file.kind === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
  const doc = await DataUpload.create({ name, size: body.length, key, connectionId, status: 'checking', by: who.userId, byName: who.name, viaPlatform: who.viaPlatform, sheets, warnings: file.warnings, beatAt: at });
  const id = String(doc._id);
  await start(check(who, id, file));
  void tidyOld().catch((err) => logger.warn({ err }, 'Old uploads not tidied'));
  return describe(who, id);
}

/** Files that were only looked at, never loaded, aren't kept for ever. */
async function tidyOld() {
  const old = await DataUpload.find({ loadedAt: { $exists: false }, status: { $in: ['checked', 'stopped', 'failed'] }, createdAt: { $lt: new Date(Date.now() - 14 * 86_400_000) } }).limit(20).lean<Upload[]>();
  for (const u of old) await forget(u);
}
async function forget(u: Upload) {
  await (await storeOf(u)).remove(u.key).catch(() => undefined);
  await DataUploadRow.deleteMany({ uploadId: u._id });
  await DataUpload.deleteOne({ _id: u._id });
}

const active = (s: SheetState) => Boolean(s.master) && !s.skip;
async function planOf(who: Who, upload: Upload, file: ReadFile): Promise<Plan> {
  const company = await companyFacts();
  const allowed = new Set((await available(who)).map((d) => d.key));
  const sheets: PlanSheet[] = upload.sheets.filter((s) => active(s) && allowed.has(s.master)).flatMap((s) => {
    const read = file.sheets.find((x) => x.name === s.name);
    return read ? [{ sheet: s.name, master: s.master, columns: s.headers.filter((h) => h.path).map((h) => ({ index: h.index, path: h.path })), fixed: s.fixed, rows: rowsOf(read, s).rows }] : [];
  });
  return planImport(sheets, { access: accessOf(who), baseCurrencyId: company.baseCurrencyId, countryId: company.countryId, separator: file.separator, addNames: true, sheetFor: (m) => guideOf(m)?.sheet });
}

const countsOf = (plan: Plan) => {
  const counts: Record<RowStatus, number> = { new: 0, change: 0, same: 0, problem: 0 };
  for (const r of plan.rows) counts[r.status] += 1;
  return counts;
};
/** Keeps what each row would do, beside what rows loaded before already did. */
async function keepRows(id: Types.ObjectId, plan: Plan) {
  await DataUploadRow.deleteMany({ uploadId: id, outcome: { $nin: ['added', 'changed'] } });
  const done = new Set((await DataUploadRow.find({ uploadId: id }).select('sheet row').lean<UploadRow[]>()).map((r) => `${r.sheet}:${r.row}`));
  const rows = plan.rows.map((r, seq) => ({ uploadId: id, seq, sheet: r.sheet, master: r.master, row: r.row, title: r.title.slice(0, 200), status: r.status, problems: r.problems, changes: r.changes })).filter((r) => !done.has(`${r.sheet}:${r.row}`));
  for (let i = 0; i < rows.length; i += 1000) await DataUploadRow.insertMany(rows.slice(i, i + 1000), { ordered: false });
}

async function check(who: Who, id: string, given?: ReadFile) {
  const beat = setInterval(() => { void DataUpload.updateOne({ _id: id }, { beatAt: new Date() }).exec(); }, 20_000);
  try {
    const upload = (await DataUpload.findById(id).lean<Upload>())!;
    const plan = await planOf(who, upload, given ?? readFile(await bytesOf(upload), upload.name));
    await keepRows(upload._id, plan);
    await DataUpload.updateOne({ _id: id }, { $set: { status: 'checked', counts: countsOf(plan), names: plan.names.map((n) => ({ label: n.label, names: n.names })), beatAt: new Date() }, $unset: { error: 1 } });
  } catch (err) {
    logger.error({ err, upload: id }, 'Checking an upload failed');
    await DataUpload.updateOne({ _id: id }, { status: 'failed', error: (err as { isOperational?: boolean }).isOperational ? (err as Error).message : 'The file could not be checked. Try again; if it happens again, tell whoever looks after the app.' });
  } finally { clearInterval(beat); }
}

/** The person's corrections: which record each sheet holds, which column is what, and values for every row. */
export interface SheetInput { name: string; master?: string; skip?: boolean; headerRow?: number; columns?: { index: number; path: string }[]; fixed?: Record<string, string> }
export async function match(who: Who, id: string, input: SheetInput[]) {
  const upload = await find(who, id);
  if (!['checked', 'stopped', 'failed'].includes(upload.status) || upload.loadedAt) throw new ConflictError('This file is already being loaded. Send it again to match its columns differently.');
  const file = readFile(await bytesOf(upload), upload.name);
  const kinds = await kindsFor(await available(who));
  const remembered = await memory();
  const sheets = upload.sheets.map((s): SheetState => {
    const asked = input.find((x) => x.name === s.name);
    if (!asked) return s;
    if (asked.skip) return { ...s, skip: 'person' };
    const read = file.sheets.find((x) => x.name === s.name);
    const master = asked.master ?? s.master;
    if (!read || !kinds.some((k) => k.master === master)) throw new ValidationError(`Say what the sheet ${s.name} holds`);
    const moved = master !== s.master || (asked.headerRow !== undefined && asked.headerRow !== s.headerRow);
    const next = moved ? readSheetShape(read, kinds, remembered, { master, headerRow: asked.headerRow ?? (master === s.master ? s.headerRow : undefined) }) : { ...s, skip: s.skip === 'person' ? undefined : s.skip };
    const kind = kinds.find((k) => k.master === master)!;
    const valid = new Set(kind.columns.map((c) => c.path));
    if (asked.columns && !(moved && asked.master)) {
      const to = new Map(asked.columns.map((c) => [c.index, c.path]));
      const twice = asked.columns.map((c) => c.path).filter((p, i, all) => p && all.indexOf(p) !== i);
      if (twice.length) throw new ValidationError(`Two columns of ${s.name} are both matched to ${kind.columns.find((c) => c.path === twice[0])?.label ?? twice[0]}. Keep one of them.`);
      next.headers = next.headers.map((h) => { const path = to.get(h.index); return path === undefined || path === h.path || (path && !valid.has(path)) ? h : { ...h, path, how: 'person' as const }; });
    }
    if (asked.fixed) next.fixed = Object.fromEntries(Object.entries(asked.fixed).filter(([p, v]) => valid.has(p) && v.trim()).map(([p, v]) => [p, v.trim().slice(0, 300)]));
    const data = rowsOf(read, next);
    return { ...next, rows: data.rows.length, notes: data.notes, skip: data.rows.length ? next.skip === 'empty' ? undefined : next.skip : 'empty' };
  });
  await DataUpload.updateOne({ _id: id }, { sheets, status: 'checking', beatAt: new Date() });
  await start(check(who, id, file));
  return describe(who, id);
}

/* ---------- Loading ---------- */

const oneAtATime = async (id: string) => {
  const other = await DataUpload.findOne({ _id: { $ne: id }, status: { $in: ['loading', 'undoing'] }, beatAt: { $gte: stale() } }).select('name').lean<{ name: string }>();
  if (other) throw new ConflictError(`${other.name} is being loaded now. Wait until it is done.`);
};

export async function load(who: Who, id: string, options: { update: boolean }) {
  const upload = await find(who, id);
  if (upload.undone) throw new ConflictError('This upload was taken back. Send the file again to load it.');
  await oneAtATime(id);
  const taken = await DataUpload.updateOne({ _id: id, status: { $in: ['checked', 'stopped', 'loaded'] } }, { $set: { status: 'loading', update: options.update, beatAt: new Date(), progress: { done: 0, total: 0 } }, $unset: { error: 1 } });
  if (!taken.modifiedCount) throw new ConflictError('This file is being checked or loaded already.');
  await start(run(who, upload, options.update));
  return describe(who, id);
}

async function run(who: Who, upload: Upload, update: boolean) {
  const id = upload._id;
  try {
    const plan = await planOf(who, upload, readFile(await bytesOf(upload), upload.name));
    await keepRows(id, plan);
    for (const s of upload.sheets.filter((x) => active(x))) {
      const before = await DataMatching.findOne({ master: s.master }).lean<Matching>();
      const { master, ...next } = toRemember(s, before ?? undefined);
      await DataMatching.updateOne({ master }, { $set: next }, { upsert: true });
    }
    const total = plan.records.filter((r) => r.input).length;
    const done = { added: upload.done?.added ?? 0, changed: upload.done?.changed ?? 0, left: 0, failed: 0 };
    let seen = 0;
    let order = upload.loadedAt ? 1_000_000 : 0;
    await DataUpload.updateOne({ _id: id }, { counts: countsOf(plan), progress: { done: 0, total } });
    await carryOut(plan, {
      update, ctx: (master) => contextFor(who, master),
      onDone: async (o) => {
        done[o.done] += 1;
        seen += 1;
        order += 1;
        const set = { outcome: o.done, order, ...(o.message ? { message: o.message } : {}), recordId: o.record.savedId ?? (o.record.existing ? o.record.id : undefined) };
        // A name added to a list on the way (a make) has no row of its own.
        if (!o.record.rows.length) await DataUploadRow.create({ uploadId: id, seq: -1, sheet: '', master: o.record.master, row: 0, title: o.record.title, status: 'new', problems: [], changes: [], ...set });
        for (const r of o.record.rows) await DataUploadRow.updateOne({ uploadId: id, sheet: r.sheet, row: r.row }, { $set: set });
        if (seen % 20 === 0) await DataUpload.updateOne({ _id: id }, { beatAt: new Date(), progress: { done: seen, total } });
      },
    });
    const bad = plan.rows.filter((r) => r.problems.length).length;
    await DataUpload.updateOne({ _id: id }, { status: 'loaded', done, loadedAt: new Date(), beatAt: new Date(), progress: { done: total, total } });
    await audit({ entity: 'company-data', entityId: id, action: 'custom', actorId: who.userId, requestId: who.requestId, summary: `Loaded ${upload.name}: ${[done.added ? `${done.added} added` : '', done.changed ? `${done.changed} changed` : '', done.left ? `${done.left} left as they were` : '', bad + done.failed ? `${bad + done.failed} not loaded` : ''].filter(Boolean).join(', ') || 'nothing to add or change'}${who.viaPlatform ? ` (by the platform, ${who.name})` : ''}` });
  } catch (err) {
    logger.error({ err, upload: String(id) }, 'Loading an upload failed');
    await DataUpload.updateOne({ _id: id }, { status: 'stopped', error: 'Loading stopped before it finished. What was added is kept; load it again to finish the rest.' });
  }
}

/* ---------- Taking an upload back ---------- */

export async function undo(who: Who, id: string) {
  const upload = await find(who, id);
  if (!upload.loadedAt && upload.status !== 'stopped') throw new ConflictError('Nothing from this file was loaded yet.');
  if (upload.undone && upload.status !== 'stopped') throw new ConflictError('This upload was already taken back.');
  const masters = await DataUploadRow.distinct('master', { uploadId: upload._id, outcome: 'added' }) as string[];
  const refused = masters.filter((m) => !who.can(m, 'delete') || locked(m)).map((m) => getMaster(m)?.label.toLowerCase() ?? m);
  if (refused.length) throw new ForbiddenError(`Your role does not allow deleting ${refused.join(', ')}. Ask someone who may.`);
  await oneAtATime(id);
  const taken = await DataUpload.updateOne({ _id: id, status: { $in: ['loaded', 'stopped'] } }, { status: 'undoing', beatAt: new Date(), progress: { done: 0, total: 0 } });
  if (!taken.modifiedCount) throw new ConflictError('This file is being loaded or taken back already.');
  await start(takeBack(who, upload));
  return describe(who, id);
}

async function takeBack(who: Who, upload: Upload) {
  const id = upload._id;
  const rows = await DataUploadRow.find({ uploadId: id, outcome: 'added' }).sort({ order: -1 }).lean<UploadRow[]>();
  const records = [...new Map(rows.map((r) => [r.recordId, r])).values()];
  const kept: { title: string; reason: string }[] = [];
  let removed = upload.undone?.removed ?? 0;
  try {
    for (const [i, r] of records.entries()) {
      const def = getMaster(r.master);
      const reason = def ? await takeOne(def, r, who) : 'This kind of record no longer exists';
      if (reason) kept.push({ title: `${def ? `${def.singular} ` : ''}${r.title}`, reason });
      else { removed += 1; await DataUploadRow.updateMany({ uploadId: id, recordId: r.recordId }, { outcome: 'removed' }); }
      if (i % 20 === 0) await DataUpload.updateOne({ _id: id }, { beatAt: new Date(), progress: { done: i, total: records.length } });
    }
    await DataUpload.updateOne({ _id: id }, { $set: { status: 'loaded', undone: { removed, kept: kept.slice(0, 200), keptCount: kept.length, at: new Date(), byName: who.name }, beatAt: new Date() }, $unset: { error: 1 } });
    await audit({ entity: 'company-data', entityId: id, action: 'custom', actorId: who.userId, requestId: who.requestId, summary: `Took back ${upload.name}: ${removed} removed${kept.length ? `, ${kept.length} kept because they are used or were changed` : ''}${who.viaPlatform ? ` (by the platform, ${who.name})` : ''}` });
  } catch (err) {
    logger.error({ err, upload: String(id) }, 'Taking an upload back failed');
    await DataUpload.updateOne({ _id: id }, { status: 'stopped', error: 'Taking it back stopped before it finished. Take it back again to finish the rest.' });
  }
}
/** Deletes one record the upload added, or says why it stays. */
async function takeOne(def: MasterDefinition, r: UploadRow, who: Who): Promise<string | null> {
  const doc = await def.model.findById(r.recordId).lean<Plain>();
  if (!doc) return null;
  if (Number(doc.version ?? 0) > 0) return 'It was changed since';
  const uses = await usageOf(def.key, String(r.recordId), false);
  if (uses.length) return `Used by ${uses.map((u) => `${u.count} ${u.label.toLowerCase()}`).join(', ')}`;
  try { await MasterService.remove(def, String(r.recordId), contextFor(who, def.key)); return null; } catch (err) { return problemsOf(err)[0]!.message; }
}

/* ---------- Reading ---------- */

/** What the page needs about a field, to let a person match a column to it. */
async function fieldsOf(master: string) {
  const def = getMaster(master);
  if (!def) return [];
  return Promise.all((await companyColumns(def)).map(async (c) => ({
    path: c.path, label: c.label, required: c.required,
    ...(c.choices ? { options: c.choices.map((v) => choiceWord(c, v)) } : c.kind === 'boolean' ? { options: ['Yes', 'No'] } : c.required && c.target ? { options: await optionsOf(c.target) } : {}),
  })));
}
async function optionsOf(target: string): Promise<string[]> {
  const t = getRefTarget(target);
  if (!t) return [];
  return (await t.model.find({ status: 'active' }).select(t.titleField).sort(t.titleField).limit(300).lean<Plain[]>()).map((d) => String(d[t.titleField] ?? '')).filter(Boolean);
}

export async function describe(who: Who, id: string) {
  const u = await find(who, id);
  const [bySheet, failed, sheets] = await Promise.all([
    DataUploadRow.aggregate<{ _id: { sheet: string; status: RowStatus; outcome?: string }; n: number }>([{ $match: { uploadId: u._id } }, { $group: { _id: { sheet: '$sheet', status: '$status', outcome: '$outcome' }, n: { $sum: 1 } } }]),
    DataUploadRow.countDocuments({ uploadId: u._id, outcome: 'failed' }),
    Promise.all(u.sheets.map(async (s) => {
      const missing = s.master && !s.skip ? (await fieldsOf(s.master)).filter((f) => f.required && !s.headers.some((h) => h.path === f.path || (h.path === '$fullName' && /^(first|last)Name$/.test(f.path))) && !s.fixed[f.path]) : [];
      return { ...s, kind: s.master ? nameOfSheet(getMaster(s.master)!) : '', missing: missing.map((f) => f.path) };
    })),
  ]);
  const count = (sheet: string, test: (x: { status: RowStatus; outcome?: string }) => boolean) => bySheet.filter((b) => b._id.sheet === sheet && test(b._id)).reduce((n, b) => n + b.n, 0);
  const fields: Record<string, Awaited<ReturnType<typeof fieldsOf>>> = {};
  for (const s of u.sheets) if (s.master && !fields[s.master]) fields[s.master] = await fieldsOf(s.master);
  return {
    ...summary(u), warnings: u.warnings, names: u.names ?? [], failedRows: failed, fields,
    sheets: sheets.map((s) => ({ ...s, counts: { new: count(s.name, (x) => x.status === 'new'), change: count(s.name, (x) => x.status === 'change'), same: count(s.name, (x) => x.status === 'same'), problem: count(s.name, (x) => x.status === 'problem') } })),
  };
}
const summary = (u: Upload) => ({
  id: String(u._id), name: u.name, size: u.size, status: u.status, error: u.error, byName: u.viaPlatform ? `${u.byName} (platform)` : u.byName, at: u.createdAt, loadedAt: u.loadedAt,
  counts: u.counts ?? { new: 0, change: 0, same: 0, problem: 0 }, done: u.done, undone: u.undone, progress: u.progress, updated: u.update,
});

export async function rows(who: Who, id: string, query: { sheet?: string; status?: RowStatus | 'failed'; page: number; limit: number }) {
  const u = await find(who, id);
  const filter: Plain = { uploadId: u._id, seq: { $gte: 0 }, ...(query.sheet ? { sheet: query.sheet } : {}), ...(query.status === 'failed' ? { outcome: 'failed' } : query.status ? { status: query.status } : {}) };
  const [list, total] = await Promise.all([DataUploadRow.find(filter).sort({ seq: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean<UploadRow[]>(), DataUploadRow.countDocuments(filter)]);
  return { total, rows: list.map((r) => ({ sheet: r.sheet, master: r.master, row: r.row, title: r.title, status: r.status, problems: r.problems.map(({ column, cell, message }) => ({ column, cell, message })), changes: r.changes, outcome: r.outcome, message: r.message, recordId: r.recordId })) };
}

export const history = async (who: Who) => (await DataUpload.find({ $or: [{ loadedAt: { $exists: true } }, { status: { $in: ['loading', 'undoing', 'stopped', 'checked', 'checking'] } }] }).sort({ createdAt: -1 }).limit(50).lean<Upload[]>()).filter((u) => mayOpen(who, u)).map(summary);

export async function original(who: Who, id: string) { const u = await find(who, id); return { name: u.name, body: await bytesOf(u) }; }

/** The rows that can't be loaded, in the sheet they came from, each with what to fix. */
export async function toFix(who: Who, id: string) {
  const u = await find(who, id);
  const bad = await DataUploadRow.find({ uploadId: u._id, $or: [{ status: 'problem' }, { outcome: 'failed' }] }).sort({ seq: 1 }).lean<UploadRow[]>();
  if (!bad.length) throw new NotFoundError('No row of this file has a problem');
  const file = readFile(await bytesOf(u), u.name);
  const body = problemsWorkbook(file, u.sheets.map((s) => ({
    name: s.name, headerRow: s.headerRow, ours: s.ours,
    rows: bad.filter((r) => r.sheet === s.name).map((r) => ({
      row: r.row, reasons: r.problems.length ? r.problems.map((p) => (p.column ? `${p.column}: ${p.message}` : p.message)) : [r.message ?? 'It was refused'],
      columns: r.problems.map((p) => s.headers.find((h) => h.path === p.path)?.index ?? -1).filter((i) => i >= 0),
    })),
  })));
  return { name: `${u.name.replace(/\.[^.]+$/, '')} - rows to fix.xlsx`, body };
}

export async function discard(who: Who, id: string) {
  const u = await find(who, id);
  if (u.loadedAt || ['loading', 'undoing'].includes(u.status) || (await DataUploadRow.exists({ uploadId: u._id, outcome: { $in: ['added', 'changed'] } }))) throw new ConflictError('This file was loaded, so it stays in the history.');
  await forget(u);
}
