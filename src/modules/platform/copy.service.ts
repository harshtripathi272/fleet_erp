import { ValidationError } from '../../core/errors/index.js';
import { runAsPlatform, type Tenant } from '../../core/tenancy/context.js';
import { applyFile, type Result } from '../setup/apply.js';
import { companyFileSchema } from '../setup/companyFile.js';
import { fromInstallation } from '../setup/setup.service.js';
import { copyRecords, RECORD_PART_KEYS, RECORD_PARTS, type RecordPart } from './models.service.js';

/**
 * Copies how one company is set up onto another (multi-tenant): a trial set up like a company that already works
 * the same way, or a template company kept for each kind of customer. Only set-up moves, never records or people:
 * the target keeps its own name, details, Owner, staff, connections (their secrets are its own) and data.
 */

export const COPY_PARTS = {
  regional: ['regional'],
  brand: ['brand', 'watermark'],
  areas: ['areas'],
  workflow: ['operations', 'maintenance', 'freight', 'workspace'],
  masters: ['masters'],
  roles: ['roles'],
  rules: ['connectionRules', 'selfSignUp'],
} as const;
export type FilePart = keyof typeof COPY_PARTS;
const FILE_PART_KEYS = Object.keys(COPY_PARTS) as FilePart[];
/** Every part of a copy: what the company file carries, then the set-up kept as records (models.service.ts). */
export type CopyPart = FilePart | RecordPart;
export const COPY_PART_KEYS: CopyPart[] = [...FILE_PART_KEYS, ...RECORD_PART_KEYS];
/** What a new company copies from its model unless the developer says otherwise: everything but the model's brand. */
export const MODEL_PART_KEYS: CopyPart[] = COPY_PART_KEYS.filter((p) => p !== 'brand');

const isFilePart = (p: CopyPart): p is FilePart => (FILE_PART_KEYS as string[]).includes(p);

export async function copyConfiguration(from: Tenant, to: Tenant, parts: CopyPart[] = COPY_PART_KEYS): Promise<Result[]> {
  if (from.id === to.id) throw new ValidationError('Choose another company to copy from', { from: ['Same company'] });
  const fileParts = parts.filter(isFilePart);
  const results = fileParts.length ? await copyFileParts(from, to, fileParts) : [];
  const masters = RECORD_PART_KEYS.filter((p) => parts.includes(p)).flatMap((p) => RECORD_PARTS[p]);
  if (masters.length) {
    for (const r of await copyRecords(from, to, masters)) {
      const done = [r.added ? `${r.added} added` : '', r.updated ? `${r.updated} brought in line` : ''].filter(Boolean).join(', ');
      const left = r.skipped.map((s) => `${s.name} (${s.why})`).join('; ');
      results.push({
        step: r.label, outcome: r.skipped.length && !r.added && !r.updated ? 'skipped' : r.added ? 'created' : r.updated ? 'updated' : 'unchanged',
        ...(done || left ? { detail: [done, left ? `left out: ${left}` : ''].filter(Boolean).join('; ') } : {}),
      });
    }
  }
  return results;
}

async function copyFileParts(from: Tenant, to: Tenant, parts: FilePart[]): Promise<Result[]> {
  const source = await runAsPlatform(from, fromInstallation);
  const target = await runAsPlatform(to, fromInstallation);
  const file: Record<string, unknown> = { ...target.file, staff: [], data: { sample: 'none', files: [] } };
  for (const part of parts) for (const key of COPY_PARTS[part]) file[key] = (source.file as Record<string, unknown>)[key];
  const attachments = new Map((parts.includes('brand') ? source : target).attachments.map((a) => [a.path, Buffer.from(a.data, 'base64')]));
  const parsed = companyFileSchema.safeParse(file);
  if (!parsed.success) throw new ValidationError(`The set-up can't be copied: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
  const read = async (name: string) => {
    const found = attachments.get(name);
    if (!found) throw new Error(`Missing file ${name}`);
    return found;
  };
  const { results } = await runAsPlatform(to, () => applyFile(parsed.data, JSON.stringify(parsed.data), read));
  return results;
}
