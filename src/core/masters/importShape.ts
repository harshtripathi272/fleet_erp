import type { ImportColumn } from './importColumns.js';
import type { Plain } from './types.js';

/**
 * How a master's records lie in a spreadsheet, when one flat row per record built from the create schema isn't enough:
 * a route's stops, a contract's lines, a customer's contact person. A module registers the shape of its own masters
 * (see src/modules/meta/companyData/shapes.ts); the import, the workbook and the comparison all read it from here.
 */

/** A column's value as the import holds it: text, number, yes/no, YYYY-MM-DD, a choice's value, a record's id, an amount, a list. */
export type CellData = string | number | boolean | { amountMinor: number; currencyId: string } | string[];
export type RowData = Record<string, CellData | null | undefined>;

export interface ShapeTools {
  /** Finds a record by code or name, in the app or on another sheet of the file; records the problem when there is none. */
  find(target: string, text: string, column: string): Promise<string | null>;
  /** Looks without a problem: for a name that may be one kind of record or another. */
  peek(target: string, text: string): Promise<string | null>;
  /** One record's fields, from the app or from the file. */
  record(target: string, id: string): Promise<Plain | undefined>;
  problem(column: string, message: string): void;
}

export interface ImportShape {
  /** Columns beyond the flat ones. Those the shape builds itself have a path that starts with "$". */
  columns?: ImportColumn[];
  /** Flat columns these stand in for. */
  hide?: string[];
  /** Which column to name when the app refuses a field the sheet doesn't have: { stops: '$to' }. */
  blame?: Record<string, string>;
  /** Besides its code: what tells a record apart, so a row finds it again. `field` is where the app keeps it in that form. */
  keys?: { path: string; field: string; key?: (text: string) => string }[];
  /** Amounts with no currency written are in this column's currency, not the company's. */
  currencyFrom?: string;
  /** The "$" columns' values in a record, so it can be compared and written out. */
  read?: (record: Plain, tools: ShapeTools) => Promise<RowData> | RowData;
  /** The fields the "$" columns make. `row` has every "$" column, with the record's own value where the cell was empty. */
  build?: (row: RowData, existing: Plain | undefined, tools: ShapeTools) => Promise<Plain>;
  /** Several rows with one code make one record; each row is one entry of this list field. */
  lines?: { field: string; /** What tells entries apart. */ key: (line: Plain) => string };
}

const shapes = new Map<string, ImportShape>();
export const registerImportShape = (master: string, shape: ImportShape) => { shapes.set(master, shape); };
export const shapeOf = (master: string) => shapes.get(master);
