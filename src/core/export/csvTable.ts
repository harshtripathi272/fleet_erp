/**
 * A CSV file as rows of cells, however the program that made it writes one: comma, semicolon, tab or bar between the
 * cells (told from several lines, not only the first), quoted cells, a space before a quote, Excel's "sep=;" line and
 * a byte-order mark. Each row keeps its line number, so a problem names the row the person sees.
 */
export interface TableRow { line: number; cells: string[] }
export interface Table { separator: string; rows: TableRow[]; warnings: string[] }

const SEPARATORS = [',', ';', '\t', '|'];

function split(body: string, separator: string, stopAfter = Infinity): TableRow[] {
  const rows: TableRow[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let wasQuoted = false;
  // The spreadsheet row: a line break inside a quoted cell doesn't start a new one.
  let line = 1;
  const endCell = () => { cells.push(wasQuoted ? cell : cell.trim()); cell = ''; wasQuoted = false; };
  const endRow = () => { endCell(); if (cells.some((c) => c.trim() !== '')) rows.push({ line, cells }); cells = []; line += 1; };
  for (let i = 0; i < body.length && rows.length < stopAfter; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (body[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !wasQuoted && cell.trim() === '') { quoted = true; wasQuoted = true; cell = ''; }
    else if (ch === separator) endCell();
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && body[i + 1] === '\n') i++; endRow(); }
    // After a closing quote only spaces can follow; they aren't part of the cell.
    else if (!wasQuoted || ch.trim() !== '') cell += ch;
  }
  if (rows.length < stopAfter && (cell !== '' || cells.length)) endRow();
  return rows;
}

/** The separator that cuts the first lines into the same number of cells, and into the most of them. */
function separatorOf(body: string): string {
  const head = body.slice(0, 50_000);
  const scores = SEPARATORS.map((s) => {
    const counts = split(head, s, 20).map((r) => r.cells.length);
    const usual = [...counts].sort((a, b) => counts.filter((c) => c === b).length - counts.filter((c) => c === a).length || b - a)[0] ?? 0;
    return { s, score: usual > 1 ? counts.filter((c) => c === usual).length * 100 + usual : 0 };
  });
  const best = scores.reduce((a, b) => (b.score > a.score ? b : a));
  return best.score ? best.s : ',';
}

export function readTable(text: string): Table {
  let body = text.replace(/^﻿/, '');
  // Excel's own hint on the first line. It is a row of the file, so the rows after it keep their numbers.
  const hint = /^sep=(.)\r?\n/i.exec(body);
  if (hint) body = body.slice(hint[0].length);
  const separator = hint ? hint[1]! : separatorOf(body);
  const rows = split(body, separator).map((r) => (hint ? { ...r, line: r.line + 1 } : r));
  return { separator, rows, warnings: rows.length ? tableWarnings(rows) : [] };
}

/** What the file says that nothing would otherwise mention: two columns with one name, cells past the last header (#223). */
export function tableWarnings([header, ...rest]: TableRow[]): string[] {
  if (!header) return [];
  const warnings: string[] = [];
  const seen = new Map<string, number>();
  header.cells.forEach((h) => { const k = h.trim().toLowerCase(); if (k) seen.set(k, (seen.get(k) ?? 0) + 1); });
  for (const [k, n] of seen) if (n > 1) warnings.push(`${n} columns are called "${header.cells.find((h) => h.trim().toLowerCase() === k)!.trim()}". Give each its own name; only the first is read.`);
  const width = header.cells.length;
  const long = rest.filter((r) => r.cells.slice(width).some((c) => c.trim() !== ''));
  if (long.length) warnings.push(`${long.length === 1 ? `Row ${long[0]!.line} has` : `${long.length} rows (the first is ${long[0]!.line}) have`} more cells than the header, so something may be in the wrong column. A cell that contains a comma or semicolon needs quotes around it.`);
  return warnings;
}
