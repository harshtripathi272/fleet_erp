import { companyColumns, normal } from './importColumns.js';
import { carryOut, planImport, type PlanOptions, type Problem } from './importPlan.js';
import type { ServiceContext } from './service.js';
import type { MasterDefinition } from './types.js';

export { companyColumns, importColumns, importableMaster, leftOutOfImport, templateCsv, type ImportColumn } from './importColumns.js';

/**
 * One master's rows, checked and loaded in one call: what the set-up and the import API use. A whole workbook goes
 * through src/modules/meta/companyData, on the same planner (./importPlan.ts).
 */

export interface RowResult {
  /** The spreadsheet row: 2 is the first row under the header. */
  row: number;
  status: 'ready' | 'exists' | 'invalid' | 'created' | 'failed';
  problems: { column: string; message: string }[];
  id?: string;
}
export const MAX_ROWS = 500;

/**
 * Checks (dry run) or loads rows. Rows are objects keyed by column path or label, as read from the sheet. A row whose
 * record is already there is "exists", never a duplicate, and is left as it is. Each row is saved on its own: one that
 * fails is reported and the others stay saved.
 */
export async function importRows(def: MasterDefinition, rows: Record<string, string>[], options: { dryRun: boolean; firstRow?: number; baseCurrencyId?: string; waits?: PlanOptions['waits'] }, ctx: ServiceContext): Promise<RowResult[]> {
  const columns = await companyColumns(def);
  const byHeader = new Map<string, string>();
  for (const c of columns) for (const name of [c.path, c.label, ...c.aliases]) if (!byHeader.has(normal(name))) byHeader.set(normal(name), c.path);
  const first = options.firstRow ?? 2;
  const paths = columns.map((c) => c.path);
  const results: RowResult[] = rows.map((_, i) => ({ row: first + i, status: 'ready', problems: [] }));
  const sheetRows = rows.map((raw, i) => {
    const cells: ({ t: 's'; v: string } | undefined)[] = [];
    for (const [header, value] of Object.entries(raw)) {
      const at = paths.indexOf(byHeader.get(normal(header)) ?? '');
      const text = String(value ?? '').trim();
      if (at >= 0 && text && !cells[at]) cells[at] = { t: 's', v: text };
    }
    return { row: first + i, cells };
  }).filter((r, i) => {
    if (r.cells.some(Boolean)) return true;
    results[i] = { ...results[i]!, status: 'invalid', problems: [{ column: '—', message: 'Empty row' }] };
    return false;
  });
  const plan = await planImport([{ sheet: def.label, master: def.key, columns: paths.map((path, index) => ({ path, index })), rows: sheetRows }], {
    access: () => ({ create: true, update: true, sensitive: ctx.canSeeSensitive !== false }), baseCurrencyId: options.baseCurrencyId, waits: options.waits,
  });
  const plain = (p: Problem) => ({ column: p.column || '—', message: p.message });
  for (const r of plan.rows) {
    const out = results[r.row - first]!;
    out.problems = r.problems.map(plain);
    out.status = r.record.existing && r.status !== 'problem' ? 'exists' : r.status === 'problem' ? 'invalid' : 'ready';
    // A record that is already there is left as it is, so what its row says about it doesn't matter here.
    if (r.record.existing && r.status === 'problem' && !r.problems.some((p) => /appears twice|already belongs/.test(p.message))) Object.assign(out, { status: 'exists', problems: [] });
  }
  if (options.dryRun) return results;
  await carryOut(plan, { update: false, ctx: () => ctx, onDone: (o) => {
    for (const r of o.record.rows) {
      const out = results[r.row - first]!;
      if (o.done === 'added') Object.assign(out, { status: 'created', id: o.record.savedId });
      if (o.done === 'failed') Object.assign(out, { status: 'failed', problems: [{ column: '—', message: o.message ?? 'It was refused' }] });
    }
  } });
  return results;
}
