import { readTable } from '../../core/export/csvTable.js';

/** A spreadsheet saved as CSV, as rows keyed by the header line. Two columns with one name: the first is read. */
export function readCsv(text: string): Record<string, string>[] {
  const [header, ...rest] = readTable(text).rows;
  if (!header) return [];
  const keys = header.cells.map((h) => h.trim());
  return rest.map(({ cells }) => {
    const row: Record<string, string> = {};
    keys.forEach((k, i) => { if (k && !(k in row)) row[k] = (cells[i] ?? '').trim(); });
    return row;
  });
}
