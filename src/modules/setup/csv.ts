import { readTable } from '../../core/export/csvTable.js';

/** A spreadsheet saved as CSV, as rows keyed by the header line. Two columns with one name: the first is read. */
export const readCsv = (text: string): Record<string, string>[] => readSheet(text).rows;

/** The same, with what the file says that its rows don't show: two columns with one name, cells past the header (#223). */
export function readSheet(text: string): { rows: Record<string, string>[]; warnings: string[] } {
  const table = readTable(text);
  const [header, ...rest] = table.rows;
  if (!header) return { rows: [], warnings: [] };
  const keys = header.cells.map((h) => h.trim());
  const rows = rest.map(({ cells }) => {
    const row: Record<string, string> = {};
    keys.forEach((k, i) => { if (k && !(k in row)) row[k] = (cells[i] ?? '').trim(); });
    return row;
  });
  return { rows, warnings: table.warnings };
}
