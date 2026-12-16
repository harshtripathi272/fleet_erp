import { randomInt } from 'node:crypto';
import mongoose from 'mongoose';
import { normal } from '../../core/masters/importColumns.js';
import { MAX_ROWS, companyColumns, importRows, importableMaster } from '../../core/masters/import.js';
import { readSheet } from './csv.js';
import { env } from '../../config/env.js';
import { ForbiddenError, ValidationError } from '../../core/errors/index.js';
import { listMasters } from '../../core/masters/registry.js';
import { storeOf } from '../../core/storage/index.js';
import type { Plain } from '../../core/masters/types.js';
import { getMaster, refsOf } from '../../core/masters/registry.js';
import { SystemState } from '../auth/systemState.model.js';
import { Company } from '../company/company.model.js';
import { Connection } from '../connections/connection.model.js';
import { connectionRules, using } from '../connections/connections.service.js';
import { RecordLayout } from '../../core/masters/layout.js';
import { contextFor, providerFor, type Provider } from '../../core/connections/index.js';
import { companyPrefix } from '../../core/connections/registry.js';
import { CustomMaster, FieldDefinition, List } from '../configuration/models/configuration.model.js';
import { Driver } from '../drivers/models/driver.model.js';
import { StoredFile } from '../files/file.model.js';
import { Role } from '../roles/role.model.js';
import * as DriverAccess from '../users/driverAccess.service.js';
import { User } from '../users/user.model.js';
import { createUser, setPassword } from '../users/users.service.js';
import { isDeepStrictEqual } from 'node:util';
import { LIST_MASTERS, type Result, applyCompanyFile, applyFile, lastApplied, lastAppliedFile, mayPackage } from './apply.js';
import { type SampleSize, loadSampleData } from '../meta/sampleData.js';
import { TARGET_FIELDS, TARGET_NEEDS, deployGuide } from './guide.js';
import { type RecordsLevel, buildSnapshot, snapshotSummary } from './snapshot.js';
import { BRAND_FILES, COMPANY_FILE_FORMAT, type CompanyFile, type CompanyFileInput, TARGETS, companyFileSchema } from './companyFile.js';
import { TARGET_LABEL, TARGET_STATE, TESTED_TARGETS, buildKit, checkKit, kitName } from './kit.js';
import { companyModels } from '../../core/tenancy/model.js';
import { copyPurpose, trialEnds as trialEndsOn } from '../../core/tenancy/settings.js';
import { LOCK_KEYS, currentTenant, lockedForCompany } from '../../core/tenancy/context.js';

/**
 * The Company kit screen (#76). It starts from this installation, where the company was set up on the usual
 * screens, and adds what only a deployment needs: the owner, the staff, the data files and where it runs.
 */

/** A short name for resource names, from the company's name: "Acme Haulage Ltd" → acme-haulage-ltd. */
const keyOf = (name: string) => {
  const key = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return /^[a-z]/.test(key) && key.length >= 3 ? key : `co-${key}`.slice(0, 24);
};
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const codeOf = async (master: string, id: unknown) => (id ? (await getMaster(master)?.model.findById(id).select('code').lean<{ code?: string }>())?.code : undefined);
const defined = <T extends Plain>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;

/** This installation as a company file: details, regional settings, brand and its files, areas, connections, roles. */
export async function fromInstallation(): Promise<{ file: CompanyFileInput; attachments: Attachment[] }> {
  const c = (await Company.findOne().lean<Plain>()) ?? {};
  const legalName = String(c.legalName ?? '');
  const attachments: Attachment[] = [];
  const brand = (c.brand ?? {}) as Plain;
  const files: Record<string, string> = {};
  for (const [slot, field] of Object.entries(BRAND_FILES)) {
    if (!brand[field]) continue;
    const stored = await StoredFile.findById(brand[field]).select('key mime connectionId').lean<{ key: string; mime: string; connectionId?: unknown }>();
    if (!stored || !EXT[stored.mime]) continue;
    const chunks: Buffer[] = [];
    for await (const chunk of await (await storeOf(stored)).open(stored.key)) chunks.push(Buffer.from(chunk as Buffer));
    const path = `files/${slot}.${EXT[stored.mime]}`;
    attachments.push({ path, data: Buffer.concat(chunks).toString('base64') });
    files[slot] = path;
  }
  const { logoFileId: _a, logoDarkFileId: _b, iconFileId: _c, logoPdfFileId: _d, ...brandText } = brand;
  const connections = await Connection.find({ status: 'active' }).sort({ kind: 1, code: 1 }).lean<Plain[]>();
  const roles = await Role.find({ isSystem: { $ne: true }, status: 'active' }).sort({ key: 1 }).lean<Plain[]>();
  const [layouts, listDocs, fieldDocs, customDocs] = await Promise.all([
    RecordLayout.find().lean<Plain[]>(), List.find({ status: 'active' }).lean<Plain[]>(), FieldDefinition.find({ status: 'active' }).sort({ entity: 1, order: 1 }).lean<Plain[]>(), CustomMaster.find({ status: 'active' }).lean<Plain[]>(),
  ]);
  const listCode = new Map(listDocs.map((l) => [String(l._id), String(l.code)]));
  const spec = (f: Plain) => defined({
    key: f.key, label: f.label, type: f.type, required: f.required || undefined, options: f.options, referenceMaster: f.referenceMaster, min: f.min, max: f.max,
    maxLength: f.maxLength, pattern: f.pattern, helpText: f.helpText, order: f.order,
    maxSizeMb: f.maxSizeMb, maxFiles: f.maxFiles, accept: f.accept, withExpiry: f.withExpiry, listCode: f.listId ? listCode.get(String(f.listId)) : undefined,
  });
  const ownerRole = await Role.findOne({ key: 'owner' }).select('_id').lean<{ _id: unknown }>();
  const people = await User.find({ status: 'active', driverId: null }).sort({ createdAt: 1 }).select('name email phone roleIds').lean<Plain[]>();
  const roleKey = new Map((await Role.find().select('key').lean<Plain[]>()).map((r) => [String(r._id), String(r.key)]));
  const firstOwner = people.find((p) => ((p.roleIds ?? []) as unknown[]).some((id) => String(id) === String(ownerRole?._id)));
  const rateFeed = (c.rateFeed ?? {}) as { currencyIds?: unknown[] };
  const rateCodes = rateFeed.currencyIds?.length ? await Promise.all(rateFeed.currencyIds.map((id) => codeOf('currencies', id))) : [];
  const file: CompanyFileInput = {
    format: COMPANY_FILE_FORMAT,
    company: defined({
      key: keyOf(String(c.tradingName ?? legalName) || 'company'), legalName,
      tradingName: c.tradingName, registrationNumber: c.registrationNumber, taxId: c.taxId,
      address: c.address, phone: c.phone, email: c.email, website: c.website,
    }) as CompanyFileInput['company'],
    regional: defined({
      country: await codeOf('countries', c.countryId), baseCurrency: await codeOf('currencies', c.baseCurrencyId),
      timezone: c.timezone, dateFormat: c.dateFormat, fiscalYearStartMonth: c.fiscalYearStartMonth,
      style: c.regional, currencies: rateCodes.filter(Boolean).length ? rateCodes.filter(Boolean) : undefined,
    }) as CompanyFileInput['regional'],
    brand: { ...defined(brandText), files },
    watermark: c.watermark as CompanyFileInput['watermark'],
    areas: c.modules as CompanyFileInput['areas'],
    operations: c.operations as CompanyFileInput['operations'],
    // A consignment type is named by its id, which belongs to this copy; the rest of the block travels as it is.
    freight: c.freight ? (({ defaultConsignmentTypeId: _id, ...rest }: Plain) => (Object.keys(rest).length ? rest : undefined))(c.freight as Plain) as CompanyFileInput['freight'] : undefined,
    selfSignUp: Boolean(c.allowSelfRegistration),
    connections: connections.map((x) => defined({
      code: x.code, name: x.name, description: x.description, kind: x.kind, provider: x.provider, enabled: Boolean(x.enabled),
      settings: x.settings ?? {}, secrets: x.secrets ?? {}, webhookSecretEnv: x.webhookSecretEnv,
    })) as CompanyFileInput['connections'],
    roles: roles.map((r) => defined({ key: r.key, name: r.name, description: r.description, permissions: ((r.permissions ?? []) as Plain[]).map((p) => ({ resource: p.resource, actions: p.actions })) })) as CompanyFileInput['roles'],
    owner: { email: (currentTenant().isDefault ? env.OWNER_EMAIL : undefined) ?? String(firstOwner?.email ?? ''), ...(firstOwner?.name ? { name: String(firstOwner.name) } : {}) },
    // Everyone at a desk, except the demonstration's own sign-ins.
    staff: people.filter((p) => p !== firstOwner && !String(p.email).endsWith('.test') && p.email).map((p) => defined({
      name: p.name, email: p.email, phone: p.phone, roles: ((p.roleIds ?? []) as unknown[]).map((id) => roleKey.get(String(id))).filter(Boolean),
    })) as CompanyFileInput['staff'],
    data: { sample: 'none', files: [] },
    deploy: { target: 'compose' },
    purpose: (await lastApplied())?.purpose ?? 'real',
    connectionRules: Object.keys(await connectionRules()).length ? await connectionRules() as CompanyFileInput['connectionRules'] : undefined,
    masters: {
      layouts: layouts.map((l) => ({ entity: l.entity, master: l.master ?? {}, sections: l.sections ?? [], fields: l.fields ?? [], choices: l.choices ?? [] })),
      lists: listDocs.map((l) => defined({ code: l.code, name: l.name, description: l.description, values: ((l.values ?? []) as Plain[]).map((v) => defined({ value: v.value, label: v.label, order: v.order, active: v.active })) })),
      fields: fieldDocs.map((f) => defined({ entity: f.entity, ...spec(f), placement: f.placement, askedOf: f.askedOf, printOn: f.printOn })),
      customMasters: customDocs.map((m) => defined({ code: m.code, name: m.name, description: m.description, titleField: m.titleField, fields: ((m.fields ?? []) as Plain[]).map(spec) })),
    } as CompanyFileInput['masters'],
    maintenance: c.maintenance as CompanyFileInput['maintenance'],
    workspace: defined({ vocabulary: c.vocabulary, stages: c.stages, desks: c.desks }) as CompanyFileInput['workspace'],
  };
  return { file, attachments };
}

/** What the screen needs besides the file: the targets, the masters a data file can fill, the last start. */
export async function kitOptions() {
  return {
    targets: TARGETS.map((key) => ({ key, label: TARGET_LABEL[key], tested: TESTED_TARGETS.includes(key), state: TARGET_STATE[key], needs: TARGET_NEEDS[key], fields: TARGET_FIELDS[key] })),
    capture: await snapshotSummary(),
    masters: listMasters().filter((d) => !d.managed?.create).map((d) => ({
      key: d.key, label: d.label, group: d.group,
      // What must already be there, so spreadsheets can be put in the right order for the person.
      needs: [...new Set(refsOf(d).filter((r) => r.path !== 'branchIds').map((r) => r.target))].filter((t) => t !== d.key),
    })),
    lastApplied: await lastApplied(),
    /** Only where there is something to deploy: a company the platform made runs here already. */
    packages: mayPackage(),
    /** What kind of copy this is: only a demonstration copy can be set up as one. */
    purpose: copyPurpose(),
    /** Whether people can be e-mailed their invitation, or get a first password to pass on. */
    emails: (await using('email')).via !== 'simulated',
    /** What the platform keeps for itself: shown as set, never asked. */
    locked: LOCK_KEYS.filter((k) => lockedForCompany(k)),
    allowedAreas: currentTenant().allowedAreas ?? null,
    /** What this company's own key names start with, after CONNECTION_: the server reads no others for it. */
    secretPrefix: companyPrefix(),
    /** Whether this copy may be cleared from the screen: never a real company's, once it is live. */
    canClear: await mayClear(),
  };
}

/** A file the kit carries, base64. */
export interface Attachment { path: string; data: string }
export interface KitRequest { file: unknown; attachments?: Attachment[] }

/** Checks a company file and its files: the problems, each with where it is, or the file as it will be written. */
export function check(input: KitRequest & { finish?: Finish }): { ok: boolean; problems: { path: string; message: string }[]; file?: CompanyFile } {
  const parsed = companyFileSchema.safeParse(input.file);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  // The guided set-up asks for what the money screens can't work without; a file for a deployment may bring them as data.
  // The platform's region lock keeps the country; the currency is still the company's own to choose.
  const guided = input.finish ? [
    ...(parsed.data.regional.country || lockedForCompany('regional') ? [] : [{ path: 'regional.country', message: 'Choose the country the company works in.' }]),
    ...(parsed.data.regional.baseCurrency ? [] : [{ path: 'regional.baseCurrency', message: 'Choose the currency its books are kept in.' }]),
  ] : [];
  const problems = checkKit(parsed.data, attachmentsOf(input))
    .map((p) => {
      const at = p.indexOf(': ');
      return { path: p.slice(0, at), message: p.slice(at + 2) };
    })
    // Set up here, nothing is deployed, so nothing about deploying can be wrong.
    .filter((p) => input.finish !== 'here' || !p.path.startsWith('deploy'))
    .concat(guided);
  return { ok: problems.length === 0, problems, file: parsed.data };
}

const attachmentsOf = (input: KitRequest) => new Map((input.attachments ?? []).map((a) => [a.path, Buffer.from(a.data, 'base64')]));

/** The zip, when the file is good; otherwise the same answer as check(). */
export async function kitFromDraft(input: KitRequest) {
  if (!mayPackage()) throw new ForbiddenError("This copy doesn't make packages for other companies.");
  // The guided set-up keeps its files with the draft and doesn't send them again.
  return kit(input.attachments?.length ? input : { ...input, attachments: await draftFiles() });
}

export function kit(input: KitRequest) {
  const result = check(input);
  if (!result.ok || !result.file) return { ...result, zip: undefined, name: undefined };
  // Only the files the company file names go in the kit.
  const named = new Set([...Object.values(result.file.brand.files), ...result.file.data.files.map((f) => f.file)].filter(Boolean));
  const attachments = new Map([...attachmentsOf(input)].filter(([path]) => named.has(path)));
  return { ...result, zip: buildKit(result.file, attachments), name: kitName(result.file) };
}

/* The guided set-up: its draft, saved as the person goes, and setting up this copy. */

export type Finish = 'here' | 'package';
const DRAFT = 'setup-draft';
const DRAFT_FILE = 'setup-draft-file:';

export interface Draft { file: unknown; step?: string; visited?: string[]; finish?: Finish; finishedAt?: string; updatedAt?: string }

/** The draft and its files. Each file has its own record: logos and spreadsheets together could outgrow one. */
export async function readDraft(): Promise<{ draft: Draft | null; attachments: Attachment[] }> {
  const state = await SystemState.findOne({ key: DRAFT }).lean<{ value?: Draft; updatedAt?: Date }>();
  if (!state?.value) return { draft: null, attachments: [] };
  return { draft: { ...state.value, updatedAt: state.updatedAt?.toISOString() }, attachments: await draftFiles() };
}
export async function draftFiles(): Promise<Attachment[]> {
  const docs = await SystemState.find({ key: { $regex: `^${DRAFT_FILE}` } }).lean<{ key: string; value: string }[]>();
  return docs.map((d) => ({ path: d.key.slice(DRAFT_FILE.length), data: d.value }));
}
export async function saveDraft(draft: Draft) {
  const state = await SystemState.findOneAndUpdate({ key: DRAFT }, { $set: { value: draft } }, { upsert: true, new: true }).lean<{ updatedAt?: Date }>();
  return { updatedAt: state?.updatedAt?.toISOString() };
}
export const saveDraftFile = async ({ path, data }: Attachment) => { await SystemState.updateOne({ key: DRAFT_FILE + path }, { $set: { value: data } }, { upsert: true }); };
export const removeDraftFile = async (path: string) => { await SystemState.deleteOne({ key: DRAFT_FILE + path }); };
/** Throws the draft away. What was already set up on this copy stays. */
export const discardDraft = async () => { await SystemState.deleteMany({ key: { $in: [DRAFT] } }); await SystemState.deleteMany({ key: { $regex: `^${DRAFT_FILE}` } }); };

/** What the desks need to offer the set-up: whether this copy has been set up yet, or one is under way. */
export async function setupStatus() {
  const [company, state, last] = await Promise.all([
    Company.findOne().select('baseCurrencyId countryId').lean<{ baseCurrencyId?: unknown; countryId?: unknown }>(), SystemState.findOne({ key: DRAFT }).select('value.finishedAt value.step').lean<{ value?: Draft }>(), lastApplied(),
  ]);
  return {
    hasCompany: Boolean(company),
    // A company nobody has touched: the platform made it with a name and nothing else. The set-up opens by itself for it, once.
    untouched: !last && !state?.value && !company?.baseCurrencyId && !company?.countryId,
    applied: Boolean(last), started: Boolean(state?.value), finished: Boolean(state?.value?.finishedAt || last),
    ...installationFacts(),
    appliedAt: last?.at ?? null,
  };
}

/**
 * What kind of copy this is comes from the environment it was deployed with (COPY_PURPOSE), not from a file
 * applied inside it: a demonstration, a trial or production. Only a demonstration can be cleared or reset.
 */
export function installationFacts() {
  const trialEnds = trialEndsOn();
  const daysLeft = trialEnds ? Math.ceil((Date.parse(`${trialEnds}T23:59:59Z`) - Date.now()) / 86_400_000) : null;
  return { purpose: copyPurpose(), trialEnds, trialDaysLeft: daysLeft, version: env.APP_VERSION ?? null };
}

async function mayClear() {
  return copyPurpose() === 'demo';
}
export const companyName = async () => {
  const c = await Company.findOne().select('tradingName legalName').lean<{ tradingName?: string; legalName?: string }>();
  return c?.tradingName || c?.legalName || '';
};

/**
 * Empties this copy for a new start: every record, except the person doing it and the built-in roles. Files
 * already in storage stay there, unreferenced. Allowed only by mayClear, confirmed by typing the company's name.
 */
export async function clearCopy(confirm: string | undefined, keepUserId: string) {
  if (!(await mayClear())) throw new ForbiddenError(`This is a ${copyPurpose()} copy: only a demonstration copy can be cleared.`);
  const name = await companyName();
  if (name && (confirm ?? '').trim().toLowerCase() !== name.toLowerCase()) throw new ValidationError(`Type the company's name, ${name}, to clear this copy`, { confirm: ['Does not match'] });
  const models = companyModels() as Record<string, mongoose.Model<unknown>>;
  for (const [modelName, model] of Object.entries(models)) {
    if (modelName === 'User') await model.deleteMany({ _id: { $ne: keepUserId } });
    else if (modelName === 'Role') await model.deleteMany({ isSystem: { $ne: true } });
    else if (modelName === 'Session') await model.deleteMany({ userId: { $ne: keepUserId } });
    else if (modelName === 'SystemState') await model.deleteMany({ key: { $nin: ['owner-claimed', DRAFT] }, $nor: [{ key: { $regex: `^${DRAFT_FILE}` } }] });
    else await model.deleteMany({});
  }
}

/** Sets up this copy from the draft's company file, telling `onResult` of each step as it finishes. */
export async function applyHere(input: { file: unknown; clear?: { confirm?: string } }, actor: { userId: string }, onResult: (r: Result) => void) {
  const parsed = companyFileSchema.safeParse(input.file);
  if (!parsed.success) throw new ValidationError('The company file has problems', { problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  // A file can't turn a trial or production copy into a demonstration: what a copy is comes from its environment.
  if (parsed.data.purpose === 'demo' && copyPurpose() !== 'demo') throw new ForbiddenError(`This is a ${copyPurpose()} copy, so it can't be set up as a demonstration. Demonstrations run on a demo copy (COPY_PURPOSE=demo).`);
  if (input.clear) {
    await clearCopy(input.clear.confirm, actor.userId);
    onResult({ step: 'clear', outcome: 'updated', detail: 'Everything on this copy was removed, except your account.' });
  }
  const files = new Map((await draftFiles()).map((a) => [a.path, Buffer.from(a.data, 'base64')]));
  const named = [...Object.values(parsed.data.brand.files), ...parsed.data.data.files.map((f) => f.file)].filter((n): n is string => Boolean(n));
  const missing = named.filter((n) => !files.has(n));
  if (missing.length) throw new ValidationError(`Add these files again: ${missing.join(', ')}`);
  const read = async (name: string) => files.get(name)!;
  const result = await applyFile(parsed.data, JSON.stringify(parsed.data), read, { onResult, inviteOwner: true });
  const state = await SystemState.findOne({ key: DRAFT }).lean<{ value?: Draft }>();
  if (state?.value) await saveDraft({ ...state.value, finishedAt: new Date().toISOString() });
  const logins = parsed.data.purpose === 'demo' ? await demoLogins(parsed.data.company.key, actor.userId, onResult) : await staffLogins(parsed.data, result.results, actor.userId, onResult);
  return { ...result, logins };
}

/**
 * Resets a demonstration copy (#95): removes everything except the person doing it, then sets it up again the
 * way it was, from the company file last applied (or the one in COMPANY_CONFIG), or else the sample at the size
 * last loaded. Works every time, because clearing also forgets what was applied. Never on a trial or production copy.
 */
export async function resetDemo(confirm: string | undefined, actor: { userId: string }) {
  if (copyPurpose() !== 'demo') throw new ForbiddenError(`This is a ${copyPurpose()} copy: only a demonstration copy can be reset.`);
  const last = await lastAppliedFile();
  const sample = await SystemState.findOne({ key: 'sample-data' }).select('value.size').lean<{ value?: { size?: SampleSize } }>();
  const files = new Map((await draftFiles()).map((a) => [a.path, Buffer.from(a.data, 'base64')]));
  await clearCopy(confirm, actor.userId);
  const results: Result[] = [{ step: 'clear', outcome: 'updated', detail: 'Everything on this copy was removed, except your account.' }];
  // COMPANY_CONFIG is the server's file for its first company; the platform's other companies reset from their own.
  if (env.COMPANY_CONFIG && currentTenant().isDefault) {
    const out = await applyCompanyFile(env.COMPANY_CONFIG);
    results.push(...out.results);
  } else if (last) {
    // Files the last set-up named but this copy no longer has are left out, rather than stopping the reset.
    const file: CompanyFile = {
      ...last,
      brand: { ...last.brand, files: Object.fromEntries(Object.entries(last.brand.files).filter(([, n]) => !n || files.has(n))) as CompanyFile['brand']['files'] },
      data: { ...last.data, files: last.data.files.filter((f) => files.has(f.file)), snapshot: last.data.snapshot && files.has(last.data.snapshot) ? last.data.snapshot : undefined },
    };
    const out = await applyFile(file, JSON.stringify(file), async (n) => files.get(n)!, { onResult: () => undefined, inviteOwner: false });
    results.push(...out.results);
  } else {
    const { created } = await loadSampleData(actor.userId, sample?.value?.size ?? 'full');
    results.push({ step: 'sample', outcome: 'created', detail: `${created} sample records` });
  }
  const applied = await lastAppliedFile();
  // Every desk gets a sign-in, whether the demonstration came from a company file or the sample operation (#139).
  const key = applied?.company.key ?? ((await companyName()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'demo');
  const logins = await demoLogins(key, actor.userId, () => undefined);
  return { results, logins };
}

/** The sections of a company file, in the order the screen lists them, with what each covers. */
const SECTIONS: { key: keyof CompanyFile; label: string }[] = [
  { key: 'company', label: 'Company details' }, { key: 'regional', label: 'Region: currency, time zone, formats' }, { key: 'brand', label: 'Brand' },
  { key: 'areas', label: 'Areas switched on' }, { key: 'operations', label: 'Trip settings' }, { key: 'freight', label: 'Freight: consignments, revenue and profit' }, { key: 'workspace', label: 'Words, stages and desks' },
  { key: 'masters', label: 'Masters: fields, lists, custom masters' }, { key: 'roles', label: 'Roles' }, { key: 'owner', label: 'Owner' }, { key: 'staff', label: 'Staff' },
  { key: 'connections', label: 'Connections' }, { key: 'connectionRules', label: 'Locked settings' }, { key: 'data', label: 'Data: sample and spreadsheets' },
];

/**
 * What applying a company file here would change, section by section, without changing anything: new on a
 * copy never set up from a file, changed where the file differs from the one last applied, unchanged otherwise.
 * Applying changes only what the file changed; nothing is ever deleted.
 */
export async function previewApply(input: { file: unknown }) {
  const parsed = companyFileSchema.safeParse(input.file);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), sections: [] };
  const last = await lastAppliedFile();
  const refused = parsed.data.purpose === 'demo' && copyPurpose() !== 'demo' ? `This is a ${copyPurpose()} copy, so a demonstration file can't be applied here.` : null;
  const sections = SECTIONS.filter((s) => s.key in parsed.data).map((s) => ({
    key: s.key, label: s.label,
    change: !last ? 'new' as const : isDeepStrictEqual(parsed.data[s.key], last[s.key as keyof typeof last]) ? 'unchanged' as const : 'changed' as const,
  }));
  return { ok: !refused, problems: refused ? [{ path: 'purpose', message: refused }] : [], sections, company: parsed.data.company.legalName, lastAppliedAt: last ? true : false };
}

export interface DemoLogin { role: string; login: string; password: string }

/** Letters and digits that can't be mistaken for each other when read aloud in a demonstration. */
const demoPassword = () => {
  const letters = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const pick = (from: string, n: number) => Array.from({ length: n }, () => from[randomInt(from.length)]).join('');
  return `${pick(letters, 5)}-${pick(digits, 4)}-${pick(letters, 5)}`;
};

/**
 * One sign-in per built-in role and one for a driver, so a demonstration can be shown from every side. Made
 * once, with one new password that's shown on the finishing screen and kept nowhere in readable form. Real
 * companies never get these: their people are invited by e-mail.
 */
/**
 * People this set-up added while the copy has no e-mail server (#102): nobody could be e-mailed, so each gets a
 * first password, shown once on the screen. They choose their own when they first sign in.
 */
async function staffLogins(file: CompanyFile, results: Result[], actorId: string, onResult: (r: Result) => void): Promise<DemoLogin[]> {
  if ((await using('email')).via !== 'simulated') return [];
  const added = new Set(results.filter((r) => r.outcome === 'created' && r.step.startsWith('staff ')).map((r) => r.step.slice('staff '.length)));
  const out: DemoLogin[] = [];
  for (const person of file.staff) {
    if (!added.has(person.email)) continue;
    const user = await User.findOne({ email: person.email }).select('_id').lean<{ _id: unknown }>();
    if (!user) continue;
    const password = demoPassword();
    try {
      await setPassword(String(user._id), password, { actorId, canSeeSensitive: true });
      out.push({ role: person.name ?? person.email, login: person.email, password });
      onResult({ step: `staff ${person.email}`, outcome: 'updated', detail: 'Not e-mailed: this copy has no e-mail server. A first password is shown below.' });
    } catch (err) { onResult({ step: `staff ${person.email}`, outcome: 'failed', detail: `No password set: ${(err as Error).message}. Set one under Masters → Users.` }); }
  }
  return out;
}

async function demoLogins(companyKey: string, actorId: string, onResult: (r: Result) => void): Promise<DemoLogin[]> {
  const password = demoPassword();
  const system = { actorId, canSeeSensitive: true };
  const out: DemoLogin[] = [];
  for (const key of ['operations', 'finance', 'viewer']) {
    const email = `${key}@${companyKey}.test`;
    if (await User.exists({ email })) continue;
    const role = await Role.findOne({ key }).select('_id name').lean<{ _id: unknown; name: string }>();
    if (!role) continue;
    try {
      await createUser({ name: `${role.name} (demo)`, email, roleIds: [String(role._id)], password }, system);
      out.push({ role: role.name, login: email, password });
    } catch (err) { onResult({ step: `demo sign-in ${email}`, outcome: 'failed', detail: (err as Error).message }); }
  }
  const driver = await Driver.findOne({ status: 'active', phone: { $exists: true } }).select('_id phone name').lean<{ _id: unknown; phone: string; name?: string }>();
  if (driver && !(await User.exists({ driverId: driver._id } as Plain))) {
    try {
      await DriverAccess.setAccess(String(driver._id), { phone: driver.phone, password }, actorId);
      out.push({ role: `Driver${driver.name ? `: ${driver.name}` : ''}`, login: driver.phone, password });
    } catch (err) { onResult({ step: `demo sign-in ${driver.phone}`, outcome: 'failed', detail: (err as Error).message }); }
  }
  return out;
}

/* Packaging this company as it stands, and what to do with the package. */

/** The guide for a company file: its environment variables and each step, or the problems that come first. */
export function guideFor(input: { file: unknown }) {
  const parsed = companyFileSchema.safeParse(input.file);
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  return { problems: [], ...deployGuide(parsed.data) };
}

/**
 * The whole company as a package, in one go: the file as given (the screen starts it from this copy), this copy's
 * logos, and, if asked, its records and uploaded files exactly as they stand. Built here, since records and files
 * can be far larger than a request could carry.
 */
export async function packageCurrent(input: { file: unknown; include?: { records?: RecordsLevel; files?: boolean } }) {
  if (!mayPackage()) throw new ForbiddenError("This copy doesn't make packages for other companies.");
  const level = input.include?.records ?? 'none';
  const attachments = new Map<string, Buffer>((await draftFiles()).map((a) => [a.path, Buffer.from(a.data, 'base64')]));
  for (const a of (await fromInstallation()).attachments) if (!attachments.has(a.path)) attachments.set(a.path, Buffer.from(a.data, 'base64'));
  const file = structuredClone(input.file) as Plain & { data?: Plain };
  if (level !== 'none') {
    const snap = await buildSnapshot(level, Boolean(input.include?.files));
    attachments.set('data/snapshot.json', snap.body);
    for (const [path, body] of snap.uploads) attachments.set(path, body);
    file.data = { ...(file.data ?? {}), sample: 'none', snapshot: 'data/snapshot.json' };
  }
  const parsed = companyFileSchema.safeParse(file);
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  const problems = checkKit(parsed.data, attachments);
  if (problems.length) return { problems };
  const named = new Set([...Object.values(parsed.data.brand.files), ...parsed.data.data.files.map((f) => f.file), parsed.data.data.snapshot].filter(Boolean));
  const carried = new Map([...attachments].filter(([path]) => named.has(path) || path.startsWith('data/upload-')));
  return { problems: [], zip: buildKit(parsed.data, carried), name: kitName(parsed.data) };
}

/** Today's rates from a service that needs no key, so the set-up can show them working before anything is saved. */
export async function ratesPreview(input: { provider: string; base: string; codes: string[] }) {
  const provider = providerFor('rates', input.provider);
  if (!provider) throw new ValidationError('No such rate service');
  if (provider.secrets?.some((s) => s.required)) return { needsKey: true, rates: {} };
  const source = provider.open(contextFor(provider as unknown as Provider)) as { fetch(i: { base: string; codes: string[] }): Promise<{ perBase: Record<string, number>; asOf: Date }> };
  const { perBase, asOf } = await source.fetch({ base: input.base, codes: input.codes });
  return { needsKey: false, rates: perBase, asOf: asOf.toISOString(), missing: input.codes.filter((c) => !perBase[c]) };
}

/**
 * A spreadsheet checked against what the company will have, before anything is saved: each row that would be refused
 * and why. A link to a record in another of its spreadsheets can't be checked yet, so it isn't counted against the row.
 */
export async function checkSheet(input: { master: string; path: string; others?: string[] }) {
  const def = importableMaster(input.master);
  const stored = (await draftFiles()).find((a) => a.path === input.path);
  if (!stored) return { rows: 0, ready: 0, exists: 0, problems: [], warnings: [] };
  const body = Buffer.from(stored.data, 'base64');
  // An Excel file renamed, or chosen by mistake: read as text it would be one long row of nonsense.
  if (body.subarray(0, 2).toString('latin1') === 'PK' || body.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw new ValidationError('This is an Excel file. Save it as CSV here, or bring it in later under Masters, Company data, which takes Excel.');
  const { rows, warnings } = readSheet(body.toString('utf8'));
  // A column under a name the master doesn't have would be left out without a word.
  const known = new Set((await companyColumns(def)).flatMap((c) => [c.path, c.label, ...c.aliases].map(normal)));
  const unread = Object.keys(rows[0] ?? {}).filter((h) => h && !h.endsWith('(add on the record)') && !known.has(normal(h)) && rows.some((r) => r[h]));
  if (unread.length) warnings.push(`Not read, because no field has that name: ${unread.slice(0, 8).join(', ')}${unread.length > 8 ? ` and ${unread.length - 8} more` : ''}. Rename them to the template's names.`);
  const draft = (await SystemState.findOne({ key: DRAFT }).select('value.file.data.sample').lean<{ value?: { file?: { data?: { sample?: string } } } }>())?.value;
  // The usual lists go in before these records, so a make or a town they bring isn't missing yet.
  const usualToCome = draft?.file?.data?.sample === 'starter' && (await lastAppliedFile())?.data.sample !== 'starter';
  const waits = new Set([...(input.others ?? []), ...(usualToCome && !LIST_MASTERS.has(input.master) ? LIST_MASTERS : [])]);
  const company = await Company.findOne().select('baseCurrencyId').lean<{ baseCurrencyId?: unknown }>();
  const problems: { row: number; column: string; message: string }[] = [];
  let ready = 0;
  let exists = 0;
  for (let start = 0; start < rows.length; start += MAX_ROWS) {
    const results = await importRows(def, rows.slice(start, start + MAX_ROWS), { dryRun: true, firstRow: start + 2, baseCurrencyId: company?.baseCurrencyId ? String(company.baseCurrencyId) : undefined, waits }, { canSeeSensitive: true });
    for (const r of results) {
      if (r.status === 'exists') exists += 1;
      else if (!r.problems.length) ready += 1;
      else for (const p of r.problems) problems.push({ row: r.row, column: p.column, message: p.message });
    }
  }
  return { rows: rows.length, ready, exists, problems: problems.slice(0, 200), problemCount: problems.length, warnings };
}
