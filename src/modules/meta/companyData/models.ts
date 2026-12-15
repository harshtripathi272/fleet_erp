import { Schema, type Types } from 'mongoose';
import { model } from '../../../core/tenancy/model.js';
import type { Change, Problem, RowStatus } from '../../../core/masters/importPlan.js';

/**
 * A company's uploads: the file as it was sent, what each of its rows would do and did, and how the company's own
 * sheets match ours. Ids here are plain values, not references, so a record that an upload added can still be deleted.
 */

export type UploadStatus = 'checking' | 'checked' | 'loading' | 'loaded' | 'stopped' | 'undoing' | 'failed';
export interface Header { index: number; text: string; sample: string[]; path: string; how: 'same' | 'guess' | 'remembered' | 'person' | 'none' }
export interface SheetState {
  name: string;
  /** The kind of record it holds; empty when nobody knows yet or it is left out. */
  master: string;
  /** Left out by the person, or because it holds nothing to load. */
  skip?: 'person' | 'empty' | 'unknown' | 'not allowed';
  headerRow: number;
  headers: Header[];
  /** The same for every row, by field: for a field the sheet has no column for. */
  fixed: Record<string, string>;
  rows: number;
  /** Made from our workbook, so its columns are known. */
  ours: boolean;
  notes: string[];
}
export interface Upload {
  _id: Types.ObjectId; name: string; size: number; key: string; connectionId?: unknown; status: UploadStatus; error?: string;
  by?: unknown; byName: string; viaPlatform?: boolean; sheets: SheetState[]; warnings: string[];
  counts?: Record<RowStatus, number>; names?: { label: string; names: string[] }[];
  update?: boolean; done?: { added: number; changed: number; left: number; failed: number };
  undone?: { removed: number; kept: { title: string; reason: string }[]; at: Date; byName: string };
  progress?: { done: number; total: number }; beatAt: Date; loadedAt?: Date; createdAt: Date;
}

const uploadSchema = new Schema({
  name: { type: String, required: true }, size: { type: Number, required: true }, key: { type: String, required: true }, connectionId: Schema.Types.ObjectId,
  status: { type: String, required: true }, error: String,
  by: Schema.Types.ObjectId, byName: { type: String, default: '' }, viaPlatform: Boolean,
  sheets: { type: Schema.Types.Mixed, default: [] }, warnings: { type: [String], default: [] },
  counts: Schema.Types.Mixed, names: Schema.Types.Mixed, update: Boolean, done: Schema.Types.Mixed, undone: Schema.Types.Mixed,
  progress: Schema.Types.Mixed, beatAt: { type: Date, default: () => new Date() }, loadedAt: Date,
}, { timestamps: true, versionKey: false, minimize: false });
uploadSchema.index({ createdAt: -1 });
export const DataUpload = model('DataUpload', uploadSchema);

export interface UploadRow {
  _id?: Types.ObjectId; uploadId: Types.ObjectId; seq: number; sheet: string; master: string; row: number; title: string; status: RowStatus; problems: Problem[]; changes: Change[];
  outcome?: 'added' | 'changed' | 'left' | 'failed' | 'removed'; message?: string; recordId?: string; order?: number;
}
const rowSchema = new Schema({
  uploadId: { type: Schema.Types.ObjectId, required: true }, seq: Number, sheet: String, master: String, row: Number, title: String,
  status: String, problems: { type: Schema.Types.Mixed, default: [] }, changes: { type: Schema.Types.Mixed, default: [] },
  outcome: String, message: String, recordId: String, order: Number,
}, { versionKey: false });
rowSchema.index({ uploadId: 1, seq: 1 });
rowSchema.index({ uploadId: 1, status: 1, seq: 1 });
export const DataUploadRow = model('DataUploadRow', rowSchema);

/** How one kind of record's columns were matched last time, by the column's name; "" is a column left out. */
export interface Matching { master: string; headers: Record<string, string>; fixed: Record<string, string>; sheets: string[] }
const matchingSchema = new Schema({
  master: { type: String, required: true }, headers: { type: Schema.Types.Mixed, default: {} }, fixed: { type: Schema.Types.Mixed, default: {} }, sheets: { type: [String], default: [] },
}, { timestamps: true, versionKey: false, minimize: false });
matchingSchema.index({ master: 1 }, { unique: true });
export const DataMatching = model('DataMatching', matchingSchema);
