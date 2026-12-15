import { api, authorizedFetch, sendWithProgress } from "../api/client";

/**
 * A company's spreadsheets on the server (/meta/company-data, or the platform's copy of it for any company): the
 * shapes it answers with, and how to reach it. The screens are the same whoever is asking.
 */
export type RowStatus = "new" | "change" | "same" | "problem";
export type Counts = Record<RowStatus, number>;
export interface Kind { master: string; label: string; sheet: string; about: string; usual: boolean; records: number; canChange: boolean; limit?: number }
export interface UploadSummary {
  id: string; name: string; size: number; status: "checking" | "checked" | "loading" | "loaded" | "stopped" | "undoing" | "failed"; error?: string;
  byName: string; at: string; loadedAt?: string; counts: Counts; updated?: boolean;
  done?: { added: number; changed: number; left: number; failed: number };
  undone?: { removed: number; kept: { title: string; reason: string }[]; keptCount: number; at: string; byName: string };
  progress?: { done: number; total: number };
}
export interface Header { index: number; text: string; sample: string[]; path: string; how: "same" | "guess" | "remembered" | "person" | "none" }
export interface SheetState {
  name: string; master: string; kind: string; skip?: "person" | "empty" | "unknown" | "not allowed"; headerRow: number; headers: Header[]; fixed: Record<string, string>;
  rows: number; ours: boolean; notes: string[]; missing: string[]; counts: Counts;
}
export interface FieldInfo { path: string; label: string; required: boolean; options?: string[] }
export interface Upload extends UploadSummary { warnings: string[]; names: { label: string; names: string[] }[]; failedRows: number; fields: Record<string, FieldInfo[]>; sheets: SheetState[] }
export interface UploadRow {
  sheet: string; master: string; row: number; title: string; status: RowStatus; problems: { column: string; cell?: string; message: string }[];
  changes: { column: string; from: string; to: string }[]; outcome?: "added" | "changed" | "left" | "failed" | "removed"; message?: string; recordId?: string;
}
export interface Info { kinds: Kind[]; missingLists: string[]; canAddLists: boolean; busy: { id: string; name: string } | null; uploads: UploadSummary[] }
export interface SheetInput { name: string; master?: string; skip?: boolean; headerRow?: number; columns?: { index: number; path: string }[]; fixed?: Record<string, string> }

export interface Source {
  /** Tells one company's answers from another's in the query cache. */
  key: string;
  get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T>;
  write<T>(path: string, method: "POST" | "PUT" | "DELETE", body?: unknown): Promise<T>;
  send(file: File, query: Record<string, string | undefined>, onProgress: (share: number) => void): Promise<Upload>;
  fetch(path: string): Promise<Response>;
  /** Adds the lists nearly every company uses, where whoever is asking may. */
  addLists?: () => Promise<{ created: number; failed: string[] }>;
  /** What may be done here, beyond what the server says of each record. */
  may: { send: boolean; load: boolean; takeOut: boolean };
}

const BASE = "/meta/company-data";
/** The signed-in person's own company. */
export const ownCompany: Source = {
  key: "own",
  get: (path, query) => api(`${BASE}${path}`, { query }),
  write: (path, method, body) => api(`${BASE}${path}`, { method, body: method === "DELETE" ? undefined : body ?? {} }),
  send: (file, query, onProgress) => sendWithProgress<Upload>(`${BASE}/uploads`, query, file, { "Content-Type": "application/octet-stream" }, onProgress),
  fetch: (path) => authorizedFetch(`${BASE}${path}`),
  addLists: () => api("/meta/starter-lists", { method: "POST", body: {} }),
  may: { send: true, load: true, takeOut: true },
};

/** Saves a file the server made, under the name the server gave it. */
export async function saveFile(source: Source, path: string, fallback: string) {
  const res = await source.fetch(path);
  if (!res.ok) {
    const said = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(said?.error?.message ?? "The file could not be made. Try again in a moment.");
  }
  const named = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
  const url = URL.createObjectURL(await res.blob());
  const link = Object.assign(document.createElement("a"), { href: url, download: named ? decodeURIComponent(named) : fallback });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
export const working = (u?: Pick<UploadSummary, "status">) => Boolean(u && ["checking", "loading", "undoing"].includes(u.status));
