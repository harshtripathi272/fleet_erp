import { useSyncExternalStore } from "react";
import { api, ApiError } from "../api/client";
import { uploadFile } from "../api/files";

/**
 * What the driver sends, kept on the phone (IndexedDB) until the API has it, so a weak signal loses
 * nothing. Items go in the order they were made. Each carries its own id, sent as the Idempotency-Key,
 * so an item the API received but whose answer was lost is not recorded twice when it is sent again.
 */

export type DocKind = "loading" | "delivery" | "expense" | "fuel" | "other";

export interface OutboxItem {
  id: string;
  /** The signed-in driver's user id: items wait for their own driver if someone else signs in. */
  userId: string;
  at: string;
  /** What the driver sees in "Waiting to send". */
  label: string;
  type: "send" | "arrive" | "defect" | "fields";
  /** Answers to what the company asks of the driver. */
  values?: Record<string, unknown>;
  kind?: DocKind;
  note?: string;
  stopId?: string;
  file?: Blob;
  fileName?: string;
  /** Set once the photo is stored, so a retry sends only the small part that is left. */
  fileId?: string;
  /** The consignment, pickup or drop and paper the driver chose it for (#135). */
  consignmentId?: string;
  legId?: string;
  documentTypeId?: string;
  /** Times the server failed on it (not a lost connection). After MAX_TRIES it stops being tried on its own (#271). */
  tries?: number;
  /**
   * Set when it can't go as it is: the server kept failing, or refused it. It stays on the phone, with its photo,
   * until the driver sends it again or removes it, so nothing is lost without a word (#271, #272).
   */
  stuck?: { message: string; refused: boolean };
}

export interface OutboxState {
  items: OutboxItem[];
  /** Labels sent since the last look, for a short "Sent" line. */
  sent: string[];
  /** Items the API refused (not a connection problem): shown once and dropped, since sending again won't help. */
  refused: { label: string; message: string }[];
  sending: boolean;
  online: boolean;
}

const DB = "fleet-driver";
const STORE = "outbox";
const RETRY_MS = 20_000;
/** Server failures in a row before an item is set aside for the driver to look at. */
const MAX_TRIES = 5;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = work(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let state: OutboxState = { items: [], sent: [], refused: [], sending: false, online: navigator.onLine };
const listeners = new Set<() => void>();
const set = (patch: Partial<OutboxState>) => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};
let userId = "";
let onSent: (() => void) | undefined;

async function load() {
  const all = (await tx("readonly", (s) => s.getAll())) as OutboxItem[];
  set({ items: all.filter((i) => i.userId === userId).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)) });
}

/**
 * A failure worth trying again later: no connection, a server problem, the same item still being handled,
 * or a signed-out session (the items wait for the driver to sign in again).
 */
const retryable = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || [401, 408, 429].includes(error.status) || error.code === "IDEMPOTENCY_IN_PROGRESS";

async function deliver(item: OutboxItem) {
  const headers = { "Idempotency-Key": item.id };
  if (item.type === "arrive") {
    await api(`/driver-app/stops/${item.stopId}/arrive`, { method: "POST", headers });
    return;
  }
  if (item.type === "fields") {
    await api("/driver-app/fields", { method: "POST", headers, body: { values: item.values, ...(item.consignmentId ? { consignmentId: item.consignmentId } : {}) } });
    return;
  }
  if (item.type === "defect") {
    await api("/driver-app/defects", { method: "POST", headers, body: { note: item.note } });
    return;
  }
  let fileId = item.fileId;
  if (item.file && !fileId) {
    // The upload carries its own key, so a lost answer doesn't store the photo twice (#272).
    const stored = await uploadFile(item.file, `${item.id}-file`, item.fileName ?? "photo.jpg");
    fileId = stored.id;
    await save({ ...item, fileId });
  }
  await api("/driver-app/send", {
    method: "POST", headers,
    body: { kind: item.kind, fileId, note: item.note, ...(item.consignmentId ? { consignmentId: item.consignmentId } : {}), ...(item.legId ? { legId: item.legId } : {}), ...(item.documentTypeId ? { documentTypeId: item.documentTypeId } : {}) },
  });
}

const save = async (item: OutboxItem) => {
  await tx("readwrite", (s) => s.put(item));
  set({ items: state.items.map((i) => (i.id === item.id ? item : i)) });
};
const drop = async (id: string) => {
  await tx("readwrite", (s) => s.delete(id));
  set({ items: state.items.filter((i) => i.id !== id) });
};
const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "The server could not take it.");

/**
 * Sends what is waiting, oldest first. No connection or a signed-out session stops the round (everything else
 * would fail the same way). A server failure on one item doesn't hold up the rest: it is tried again next round,
 * and after MAX_TRIES it is set aside for the driver (#271). A refused item that carries a photo is set aside
 * too, photo and all, rather than dropped (#272); one without is shown once and dropped, as sending it again won't help.
 */
export async function flush() {
  if (state.sending || !userId) return;
  set({ sending: true });
  let delivered = false;
  try {
    for (const item of [...state.items]) {
      if (item.stuck) continue;
      try {
        await deliver(item);
        await drop(item.id);
        set({ sent: [...state.sent, item.label], online: true });
        delivered = true;
      } catch (error) {
        // No answer at all means no connection, even when the phone thinks it has one.
        if (!(error instanceof ApiError)) {
          set({ online: false });
          break;
        }
        // Signed out, or the server away (restarting, or the gateway in front can't reach it): nothing would go now,
        // and it isn't this item's fault, so it isn't counted against it.
        if ([0, 401, 502, 503, 504].includes(error.status) || error.code === "UNAVAILABLE") break;
        // Still being handled from an earlier try: its answer comes next round.
        if (error.code === "IDEMPOTENCY_IN_PROGRESS") continue;
        const latest = state.items.find((i) => i.id === item.id) ?? item;
        if (retryable(error)) {
          const tries = (latest.tries ?? 0) + 1;
          await save({ ...latest, tries, ...(tries >= MAX_TRIES ? { stuck: { message: messageOf(error), refused: false } } : {}) });
          continue;
        }
        if (latest.file || latest.fileId) {
          await save({ ...latest, stuck: { message: messageOf(error), refused: true } });
          continue;
        }
        await drop(item.id);
        set({ refused: [...state.refused, { label: item.label, message: messageOf(error) }] });
      }
    }
  } finally {
    set({ sending: false });
    if (delivered) onSent?.();
  }
}

/** The driver sends a set-aside item again, as it was. */
export async function tryAgain(id: string) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  await save({ ...item, tries: 0, stuck: undefined });
  void flush();
}

/**
 * The driver sends a refused photo to the office as a general photo, without the consignment or paper it was
 * refused for, so the office still gets it and can file it. The photo already stored is reused.
 */
export async function sendAsPhoto(id: string) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  const { consignmentId: _c, legId: _l, documentTypeId: _d, ...rest } = item;
  await save({ ...rest, kind: "other", label: `${item.label} (as a general photo)`, tries: 0, stuck: undefined, id: item.id });
  void flush();
}

/** The driver removes a set-aside item from the phone. */
export const discard = (id: string) => drop(id);

/** Puts something in the outbox and tries to send it at once. */
export async function enqueue(item: Omit<OutboxItem, "id" | "userId" | "at">) {
  const full: OutboxItem = { ...item, id: crypto.randomUUID(), userId, at: new Date().toISOString() };
  await tx("readwrite", (s) => s.put(full));
  set({ items: [...state.items, full] });
  void flush();
}

export const clearNotices = () => set({ sent: [], refused: [] });

let started = "";
/** Starts the outbox for the signed-in driver: loads what was waiting and keeps trying while the page is open. */
export function startOutbox(forUser: string, afterSend: () => void) {
  onSent = afterSend;
  if (started === forUser) return;
  started = userId = forUser;
  void load().then(flush);
  window.addEventListener("online", () => {
    set({ online: true });
    void flush();
  });
  window.addEventListener("offline", () => set({ online: false }));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void flush());
  window.setInterval(() => state.items.length && void flush(), RETRY_MS);
}

/** Marks the connection as back (a fetch succeeded), and sends anything waiting. */
export function connectionWorks() {
  if (!state.online) set({ online: true });
  if (state.items.length) void flush();
}
export const connectionLost = () => state.online && set({ online: false });

export function useOutbox(): OutboxState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}
