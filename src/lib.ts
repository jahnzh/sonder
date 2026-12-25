import { cleanReaderAppearance, retireGuide } from "./retired-guide";
import Dexie, { type Table } from "dexie";
import { upgradeFavoritesToWorks } from "./favorites-by-work";
import { dropPosition, peekPosition, recentPositions, recordPosition, serialQueue, type PositionEntry, type PositionHistory } from "./position-history";
import type { Book, LibraryWork, Progress, Download, DownloadPart, Track } from "./types";
import { DEVICE_SAVE_KEY_PREFIX, deviceSaveKey, readDeviceSaveRecord, type DeviceSaveRecord } from "./device-saves";
import type { KeepEntry } from "./keep";
import type { StoredSeriesAnswer } from "./series-store";
import { isKeptReaderFile, type ReaderFileRecord } from "./ebook-keep";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { connection, isNoAnswer, notReached } from "./connection";
import { BEGIN_MS, KEPT_COPY_WAIT_MS, readJson, SILENCE_MS, timeLimit, within, type TimeLimits } from "./within";
import { chunkValidator, completeChunks } from "./device-chunks";
import { deviceCopyUrl } from "./device-copy-url";
import { UNREADABLE_KEY_PREFIX, bytesReadable, copyName, failedAgain, failuresOf, isLasting, type UnreadableCopy } from "./unreadable-copies";
import { getOfflineBackend } from "./offline-backend";
import { ownFile } from "./own-file";
import {
  apiUrl,
  getAuthToken,
  getOrCreateDeviceId,
  getServerOrigin,
  isApiRequestUrl,
  isNativeApp,
  setActiveUserId,
} from "./api-config";
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
// Guard all script-initiated API requests, including downloads and ebook fetches.
const nativeFetch = window.fetch.bind(window);
// A captured-session request can decide whether a response is still current before any auth side effects.
export const fetchWithoutSessionEffects = nativeFetch;
let resolvingMismatch = false;

export function mismatchShouldReload(
  statusUser: { id?: number } | null | undefined,
  currentUserId: number,
): boolean {
  return statusUser?.id !== currentUserId;
}

export function resetMismatchForTesting() {
  resolvingMismatch = false;
}

export async function resolveUserMismatch(
  fetchStatus: () => Promise<Pick<Response, "ok" | "json">> = () => {
    const token = getAuthToken();
    return nativeFetch(apiUrl("/api/auth/status"), {
      cache: "no-store",
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
  },
  reload = () => location.reload(),
  targetUserId = currentUserId,
): Promise<boolean | undefined> {
  if (resolvingMismatch) return undefined;
  resolvingMismatch = true;
  try {
    const res = await fetchStatus();
    if (!res.ok) throw new Error("Status check failed");
    const data = await res.json();
    if (mismatchShouldReload(data?.user, targetUserId)) {
      reload();
      return true;
    }
    return false;
  } catch {
    reload();
    return true;
  }
}

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
  let targetUrl = rawUrl;
  const serverOrigin = getServerOrigin();
  if (serverOrigin) {
    if (rawUrl === "/api" || rawUrl.startsWith("/api/") || rawUrl.startsWith("/api?")) {
      targetUrl = apiUrl(rawUrl);
    } else {
      try {
        const parsed = new URL(rawUrl, location.href);
        if (parsed.origin === location.origin && (parsed.pathname === "/api" || parsed.pathname.startsWith("/api/"))) {
          targetUrl = `${serverOrigin}${parsed.pathname}${parsed.search}`;
        }
      } catch {
        // Leave non-URL inputs untouched.
      }
    }
  }
  if (!isApiRequestUrl(targetUrl)) return nativeFetch(input, init);
  const url = new URL(targetUrl, location.href);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const guarded =
    !["/api/auth/status", "/api/auth/login"].includes(url.pathname) && userKnown;
  if (guarded && !headers.has("X-Sonder-User-Id")) headers.set("X-Sonder-User-Id", String(currentUserId));
  const token = getAuthToken();
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
  if ((token || isNativeApp()) && !headers.has("X-Sonder-Device-Id")) {
    headers.set("X-Sonder-Device-Id", getOrCreateDeviceId());
  }
  const rewritten =
    targetUrl === rawUrl
      ? input
      : input instanceof Request
        ? new Request(targetUrl, input)
        : targetUrl;
  const response = await nativeFetch(rewritten, { ...init, headers });
  if (guarded && response.status === 409 && (await response.clone().json().catch(() => null))?.code === "user_mismatch") {
    void resolveUserMismatch();
    throw new Error("Account changed in another tab.");
  }
  return response;
};
/** A refusal from the server, with its status. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** Seconds the server asked to wait before asking again (`Retry-After`), when it said so. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}
export async function api<T = unknown>(
  path: string,
  options: RequestInit = {},
  limits?: TimeLimits,
): Promise<T> {
  if (limits) {
    const limit = timeLimit(limits);
    try {
      return await request<T>(path, { ...options, signal: limit.signal }, limit.heard);
    } finally {
      limit.done();
    }
  }
  return request<T>(path, options);
}
/** `reports` false: a failure without an answer is the caller's to report (`whileServerAnswers`). */
async function request<T>(path: string, options: RequestInit, heard?: () => void, reports = true): Promise<T> {
  let response: Response;
  try {
    response = await fetch(apiUrl(`/api${path}`), {
      ...options,
      headers: {
        ...(userKnown && path !== "/auth/status" && path !== "/auth/login" ? { "X-Sonder-User-Id": String(currentUserId) } : {}),
        ...(options.body != null && !(options.body instanceof FormData)
          ? { "Content-Type": "application/json" }
          : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    // No answer at all: the shell's offline line shows until a request is answered again (#581).
    if (reports && isNoAnswer(error)) connection.unanswered();
    throw error;
  }
  heard?.();
  connection.answered();
  if (response.status === 401)
    window.dispatchEvent(new Event("sonder:unauthorized"));
  const result = await (heard ? readJson(response, heard) : response.json());
  if (!response.ok)
    throw new ApiError(
      result.error || "Could not connect. Please try again.",
      response.status,
      result.code,
      Number(response.headers.get("Retry-After")) || undefined,
    );
  return result as T;
}
let checking: Promise<boolean> | null = null;
/** Whether the server answers at all, from one small request that everyone who asks meanwhile shares. */
const serverAnswers = () =>
  (checking ??= api("/health", { cache: "no-store" }, { answer: 5_000, silence: 5_000 })
    .then(() => true, (error) => error instanceof ApiError)
    .finally(() => { checking = null; }));
/**
 * A request that may take the server long (it asks TorBox, or prepares a book's text), given up only when the server
 * answers nothing at all: every 5 s in which nothing of its answer arrived (`heard`), a small request decides whether
 * to wait on. An answer that has not begun after BEGIN_MS, or that began and then stays silent for SILENCE_MS, is given
 * up too.
 *
 * The small request alone decides whether the shell calls the server out of reach. One slow or failing request while
 * others are answered would otherwise end and begin the connection over and over, and each beginning reads the library
 * again (`connection.onBack`).
 */
export async function whileServerAnswers<T>(ask: (signal: AbortSignal, heard: () => void) => Promise<T>, everyMs = 5_000): Promise<T> {
  const abort = new AbortController();
  let settled = false;
  let arrived = false;
  let quiet = { since: Date.now(), most: BEGIN_MS };
  const heard = () => {
    arrived = true;
    quiet = { since: Date.now(), most: SILENCE_MS };
    connection.answered();
  };
  const asked = ask(abort.signal, heard).catch((error) => {
    if (notReached(error, true)) void serverAnswers();
    throw error;
  }).finally(() => { settled = true; });
  for (;;) {
    arrived = false;
    await within(everyMs, asked).catch(() => {});
    if (settled) return asked;
    if (arrived) continue;
    const stalled = Date.now() - quiet.since >= quiet.most;
    if (!stalled && ((await serverAnswers()) || arrived)) continue;
    if (settled) return asked;
    asked.catch(() => {});
    abort.abort();
    throw new DOMException("The server did not answer.", "TimeoutError");
  }
}
/** `api` for a read that may take long, on a slow server or a slow line: see `whileServerAnswers`. */
export const patientApi = <T = unknown>(path: string, options: RequestInit = {}): Promise<T> =>
  whileServerAnswers((signal, heard) => request<T>(path, { ...options, signal }, heard, false));
export class SonderDB extends Dexie {
  books!: Table<Book, string>;
  /** The library by work on the device (#528): one record per work of `GET /api/library`. */
  works!: Table<LibraryWork, string>;
  progress!: Table<Progress & { pending?: boolean }, string>;
  positionHistory!: Table<PositionHistory, string>;
  /** Keep on this device, this account's choices on this device (#550, ADR 0021): one record per work. */
  keep!: Table<KeepEntry, string>;
  /**
   * The last answer of `GET /api/series` and of each saved series opened on this device (#568, spec #560 "Without a
   * connection"): the Library's Series chip and the Series page show it without a connection.
   */
  seriesAnswers!: Table<StoredSeriesAnswer, string>;
  downloads!: Table<Download, string>;
  preferences!: Table<{ key: string; value: unknown }, string>;
  downloadParts!: Table<DownloadPart, string>;
  downloadChunks!: Table<
    { trackId: string; offset: number; blob: Blob },
    [string, number]
  >;
  constructor(name = "sonder") {
    super(name);
    this.version(1).stores({
      books: "id",
      progress: "recordingId",
      downloads: "trackId,recordingId",
      preferences: "key",
    });
    this.version(2).stores({
      downloadParts: "trackId,recordingId",
      downloadChunks: "[trackId+offset],trackId",
    });
    this.version(3).stores({});
    this.version(4).stores({ positionHistory: "recordingId" });
    this.version(5).stores({ works: "workId" });
    // Additive: a new table, nothing of the earlier ones changes (places, downloads, favourites, history stay).
    this.version(6).stores({ keep: "workId" });
    // Additive: a new table for the saved series without a connection (#568); every earlier table and its rows stay.
    this.version(7).stores({ seriesAnswers: "key" });
    // Additive: favourites by work (#577). Version 8 maps the favourite edition ids to their works into a new
    // preference; the old one stays for an older tab, and no table changes.
    this.version(8).stores({}).upgrade((tx) => upgradeFavoritesToWorks(tx.table("preferences"), tx.table("books")));
    this.version(9).stores({}).upgrade(retireGuide);
  }
}

// Upgrade inactive accounts too. If enumeration is unavailable, each database still upgrades on first use.
export async function cleanRetiredGuide() {
  try { cleanReaderAppearance(localStorage); } catch { /* Storage can be disabled. */ }
  const names = await Dexie.getDatabaseNames().catch(() => []);
  for (const name of names) {
    if (!/^sonder(?:-user-\d+)?$/.test(name)) continue;
    const db = new SonderDB(name);
    try {
      await db.open();
    } catch {
      // A failed upgrade rolls back. Retry on the next open.
    } finally {
      db.close();
    }
  }
}

const sharedDB = new SonderDB();
let personalDB = sharedDB;
export function selectUserStorage(id: number, role: "admin" | "user" = "admin") {
  // The start names the account twice, from the device and from the server: its open database stays (#1080).
  if (id !== currentUserId) personalDB = id === 1 ? sharedDB : new SonderDB(`sonder-user-${id}`);
  currentUserId = id;
  userKnown = true;
  currentRole = role;
  setActiveUserId(id);
  sessionStorage.setItem("sonder-current-user", String(id));
}
let currentUserId = 1;
let userKnown = false;
let currentRole: "admin" | "user" = "admin";
export function userId() { return currentUserId; }
export function isUserKnown() { return userKnown; }

/**
 * The signed-in account and its device database, fixed at the call. `localDB` resolves the personal tables
 * again on every access, so a write that spans several awaits would follow an account switch into the other
 * account's database; a write that takes its tables from here stays in the database it was started for.
 */
export function accountDatabase(): { owner: number; db: SonderDB } {
  return { owner: currentUserId, db: personalDB };
}

/** Thrown inside a replace when the account it was started for is no longer signed in; rolls it back. */
export class AccountChanged extends Error {
  constructor() {
    super("Another account is signed in.");
    this.name = "AccountChanged";
  }
}

/**
 * Replaces personal tables of `owner`'s device database in one transaction. `body` calls `stillSignedIn()`
 * between its steps; once another account is signed in the transaction is rolled back and nothing is written
 * (resolves false). Resolves true when the replace landed.
 */
export async function replaceForAccount(
  owner: number,
  db: Pick<SonderDB, "transaction">,
  tables: Table[],
  body: (stillSignedIn: () => void) => Promise<void>,
  signedIn: () => number = userId,
): Promise<boolean> {
  const stillSignedIn = () => {
    if (signedIn() !== owner) throw new AccountChanged();
  };
  if (signedIn() !== owner) return false;
  try {
    await db.transaction("rw", tables, async () => {
      stillSignedIn();
      await body(stillSignedIn);
      stillSignedIn();
    });
  } catch (error) {
    if (error instanceof AccountChanged) return false;
    throw error;
  }
  return true;
}
export function isAdmin() { return currentRole === "admin"; }
export function userStorageKey(key: string) { return currentUserId === 1 ? key : `sonder-user-${currentUserId}:${key}`; }

/**
 * Ebook edition ids with a reader-file entry in Dexie (device offline copy). The reader writes them to the shared
 * database (`saveEpubOffline` in reading.ts), as the downloads are not per user either; an older build may have left
 * one in a personal database.
 */
export async function listOfflineEbookEditionIds(): Promise<string[]> {
  return (await listOfflineEbookCopies()).map((copy) => copy.id);
}
/**
 * The same copies, each with whether the user kept it (#671): the reader's own reading cache is marked `cache` and
 * is not kept (`isKeptReaderFile`). A copy in either database that is kept counts as kept.
 */
export async function listOfflineEbookCopies(): Promise<{ id: string; kept: boolean }[]> {
  const read = (db: typeof sharedDB) => db.preferences.where("key").startsWith("reader-file:").toArray();
  const rows = [...(await read(sharedDB)), ...(personalDB === sharedDB ? [] : await read(personalDB))];
  const copies = new Map<string, boolean>();
  for (const row of rows) {
    const id = String(row.key).slice("reader-file:".length);
    copies.set(id, (copies.get(id) ?? false) || isKeptReaderFile(row.value as ReaderFileRecord));
  }
  return [...copies].map(([id, kept]) => ({ id, kept }));
}
/** Removes an ebook edition's offline copy from this device (#518): its file and its reader-file entry. */
export async function removeOfflineEbook(editionId: string) {
  const key = `reader-file:${editionId}`;
  const stored = (await sharedDB.preferences.get(key))?.value as { opfs?: boolean } | undefined;
  if (stored?.opfs || !stored) {
    try {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("sonder-ebooks");
      await folder.removeEntry(`${editionId}.epub`);
    } catch {
      // No folder or no file: nothing of it is left to remove.
    }
  }
  await sharedDB.preferences.delete(key);
  if (personalDB !== sharedDB) await personalDB.preferences.delete(key);
}

export const localDB = new Proxy(sharedDB, {
  get(target, prop) {
    const db = ["books", "works", "progress", "positionHistory", "preferences", "keep"].includes(String(prop)) ? personalDB : target;
    if (prop === "preferences" && personalDB !== sharedDB) {
      const table = personalDB.preferences;
      return new Proxy(table, { get(obj, key) {
        if (key === "get") return async (id: string) => {
          if (!id.startsWith("device-fault:")) return table.get(id);
          const shared = await sharedDB.preferences.get(id);
          if (shared) return shared;
          const legacy = await table.get(id);
          if (legacy) { await sharedDB.preferences.put(legacy); await table.delete(id); }
          return legacy;
        };
        if (key === "put") return (row: { key: string; value: unknown }) => (row.key.startsWith("device-fault:") ? sharedDB.preferences : table).put(row);
        if (key === "delete") return async (id: string) => { if (id.startsWith("device-fault:")) await sharedDB.preferences.delete(id); await table.delete(id); };
        const value = Reflect.get(obj, key, obj);
        return typeof value === "function" ? value.bind(obj) : value;
      }});
    }
    if (prop === "transaction") return (...args: unknown[]) => {
      const table = args[1] as { db?: SonderDB };
      return (table?.db || target).transaction.apply(table?.db || target, args as never);
    };
    const value = Reflect.get(db, prop, db);
    return typeof value === "function" ? value.bind(db) : value;
  },
}) as SonderDB;
export const authDB = sharedDB;

// Every read and write of one recording's history goes through this queue, so an
// undo straight after a jump sees the entry that jump wrote.
const historyQueue = serialQueue();

export function updatePositionHistory(recordingId: string, entry: PositionEntry) {
  return historyQueue.run(recordingId, async () => {
    const table = localDB.positionHistory;
    await localDB.transaction("rw", table, async () => {
      const row = await table.get(recordingId);
      await table.put({ recordingId, entries: recordPosition(row?.entries || [], entry) });
    });
  });
}

/** The newest entry, left in place until a restore has actually happened. */
export function peekPositionHistory(recordingId: string) {
  return historyQueue.run(recordingId, async () => {
    const row = await localDB.positionHistory.get(recordingId);
    return peekPosition(row?.entries || [], Date.now());
  });
}

/** Recent position history for one recording, oldest first. */
export function listPositionHistory(recordingId: string) {
  return historyQueue.run(recordingId, async () => {
    const row = await localDB.positionHistory.get(recordingId);
    return recentPositions(row?.entries || [], Date.now());
  });
}

export function forgetPositionHistory(recordingId: string, entry: PositionEntry) {
  return historyQueue.run(recordingId, async () => {
    const table = localDB.positionHistory;
    await localDB.transaction("rw", table, async () => {
      const row = await table.get(recordingId);
      if (!row) return;
      const entries = dropPosition(row.entries, entry, Date.now());
      if (entries.length) await table.put({ recordingId, entries });
      else await table.delete(recordingId);
    });
  });
}

/** Resolves once the history writes queued so far for this recording have landed. */
export function positionHistorySettled(recordingId: string) {
  return historyQueue.settled(recordingId);
}

export function prunePositionHistory(recordingId: string) {
  return historyQueue.run(recordingId, async () => {
    const table = localDB.positionHistory;
    await localDB.transaction("rw", table, async () => {
      const row = await table.get(recordingId);
      if (!row) return;
      const entries = recentPositions(row.entries, Date.now());
      if (entries.length === row.entries.length) return;
      if (entries.length) await table.put({ recordingId, entries });
      else await table.delete(recordingId);
    });
  });
}
/**
 * The recordings whose saves wait on this device until something has been read from the server, by account: what sends
 * the saves (`syncProgress`, whoever calls it) leaves these out until then, and sends every other recording's.
 */
const heldSaves = new Map<string, Promise<unknown>>();
const heldKey = (owner: number, recordingId: string) => `${owner}:${recordingId}`;
/** Holds a recording's saves until `read` ends, however it ends, and sends them then. */
function holdSaves(key: string, read: Promise<unknown>) {
  heldSaves.set(key, read);
  const release = () => {
    if (heldSaves.get(key) !== read) return;
    heldSaves.delete(key);
    void syncProgress().catch(() => {});
  };
  void read.then(release, release);
}
let syncing = false;
export async function syncProgress() {
  if (syncing || !navigator.onLine) return;
  syncing = true;
  const owner = currentUserId;
  const progress = localDB.progress;
  try {
    while (navigator.onLine && owner === currentUserId) {
      const pending = (await progress.filter((p) => !!p.pending).toArray()).filter((p) => !heldSaves.has(heldKey(owner, p.recordingId)));
      if (!pending.length) break;
      for (const p of pending) {
        const result = await patientApi<{ progress: Progress }>("/progress", {
          method: "POST",
          headers: { "X-Sonder-User-Id": String(owner) },
          body: JSON.stringify(p),
        });
        await progress.db.transaction("rw", progress, async () => {
          const latest = await progress.get(p.recordingId);
          if (latest?.updatedAt === p.updatedAt)
            await progress.put({ ...result.progress, pending: false });
        });
      }
      // A seek or file switch can queue a newer checkpoint while a request is
      // in flight. Drain it now instead of leaving it until the next sync event.
    }
  } finally {
    syncing = false;
  }
}
/** Keeps the place on this device at once, and sends it; after `first`, when something is to be read before that. */
export async function saveProgress(p: Progress, first?: Promise<unknown>) {
  if (first) holdSaves(heldKey(currentUserId, p.recordingId), first);
  await localDB.progress.put({ ...p, pending: true });
  void syncProgress().catch(() => {});
}
/**
 * The server's place for one recording (#773), or undefined when there is no answer: offline, a failed request, or none
 * within `timeoutMs`. Reads only; the outbox of pending saves is not touched.
 */
export async function serverProgressOf(recordingId: string, timeoutMs: number): Promise<Progress | null | undefined> {
  if (!navigator.onLine) return undefined;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const answer = await api<{ progress: Progress | null }>(`/progress/${encodeURIComponent(recordingId)}`, { signal: abort.signal, cache: "no-store" });
    return answer.progress ?? null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
/**
 * Keeps a place picked up from the server (#773) as this device's last save for its recording, unless a newer one was
 * made here meanwhile. Not pending: the server already has it.
 */
export async function keepServerProgress(p: Progress) {
  const progress = localDB.progress;
  await progress.db.transaction("rw", progress, async () => {
    const latest = await progress.get(p.recordingId);
    if (!latest || latest.updatedAt < p.updatedAt) await progress.put({ ...p, pending: false });
  });
}
type BooksRead = { owner: number; done: Promise<Book[]> };
let booksRead: BooksRead | null = null;
/** `GET /api/books`. `share` joins a read under way, and reads again only if that one fails. */
function readBooks(owner: number, share: boolean): Promise<Book[]> {
  if (share && booksRead?.owner === owner) return booksRead.done.catch(() => readBooks(owner, true));
  const read: BooksRead = { owner, done: patientApi<Book[]>("/books").finally(() => { if (booksRead === read) booksRead = null; }) };
  booksRead = read;
  return read.done;
}
/** `share`: nothing changed since a read under way began (the connection is back), so its answer will do. */
export async function loadBooks(share = false) {
  await syncProgress().catch(() => {});
  // The account's own tables, so a sign-in as another account during the read cannot carry these books
  // into that account's database (or clear this one's).
  const { owner, db } = accountDatabase();
  let books: Book[];
  try {
    books = await readBooks(owner, share);
    const fetched = books;
    await replaceForAccount(owner, db, [db.books], async (stillSignedIn) => {
      await db.books.clear();
      stillSignedIn();
      await db.books.bulkPut(fetched);
    });
  } catch (error) {
    books = await db.books.toArray();
    if (!books.length) throw error;
  }
  return withDevicePlaces(books, db);
}
/** The books this device keeps for the signed-in account, without asking the server (#1080). */
export async function storedBooks() {
  const { db } = accountDatabase();
  return withDevicePlaces(await db.books.toArray(), db);
}
/** Lays this device's newer places over the books; a book it started since is being listened to, as in `onProgress`. */
async function withDevicePlaces(books: Book[], db: SonderDB) {
  const progress = new Map((await db.progress.toArray()).map((p) => [p.recordingId, p]));
  return books.map((b) => {
    const local = progress.get(b.recordingId);
    return local && local.updatedAt > (b.progress?.updatedAt || 0)
      ? { ...b, progress: local, status: b.status === "unread" ? "listening" : b.status }
      : b;
  });
}
export function duration(seconds: number) {
  if (!seconds) return "—";
  const h = Math.floor(seconds / 3600),
    m = Math.round((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m} min`;
}
export function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return "0:00";
  const h = Math.floor(seconds / 3600),
    m = Math.floor((seconds % 3600) / 60),
    s = Math.floor(seconds % 60);
  return `${h ? `${h}:` : ""}${h ? String(m).padStart(2, "0") : m}:${String(s).padStart(2, "0")}`;
}
export { bytes } from "./size-format";
export function percent(book: Book) {
  if (book.status === "finished") return 100;
  if (!book.progress || !book.duration) return 0;
  const index = book.tracks.findIndex((t) => t.id === book.progress?.trackId);
  const played =
    book.tracks
      .slice(0, Math.max(0, index))
      .reduce((a, t) => a + t.duration, 0) + book.progress.position;
  return Math.min(100, Math.round((played / book.duration) * 100));
}
/** A file of its own; a save that cannot load it stops as one without a connection, and asks for it again. */
const mediaDownload = ownFile(() => import("./media-download"));
export async function downloadTrack(
  track: Track,
  signal: AbortSignal,
  onProgress: (loaded: number, total: number) => void,
) {
  const entry = await localDB.downloads.get(track.id);
  if (entry) {
    if (await copyHeld(entry)) {
      // A copy lost for good (#1082) is saved again beside the old one, unless it reads after all.
      if (!isLasting(await copyFailures(entry))) return;
      const answer = await checkCopy(entry);
      if (answer !== "unreadable") return void (await noteCheck(entry, answer));
    } else if (entry.storage !== "native") await removeIncomplete(entry);
  }
  const { downloadInChunks } = await mediaDownload();
  return downloadInChunks(track, signal, onProgress);
}
/**
 * The device's records of its saves (#517): one per recording, in the shared database's key-value store beside the
 * downloads (not per user, as the downloads are not).
 */
export async function listDeviceSaveRecords(): Promise<DeviceSaveRecord[]> {
  const rows = await sharedDB.preferences.where("key").startsWith(DEVICE_SAVE_KEY_PREFIX).toArray();
  return rows.flatMap((row) => readDeviceSaveRecord(row.value) ?? []);
}
/** Writes what became of a save: started, paused by the user, failed with its reason, or finished. */
export async function writeDeviceSaveRecord(
  recordingId: string,
  workId: string,
  change:
    | { state: "saving"; job?: DeviceSaveRecord["job"] }
    | { state: "paused" }
    | { state: "failed"; reason: string; failure?: DeviceSaveRecord["failure"] }
    | { state: "finished" }
    | { state: "interrupted"; how: "network" | "closed" },
  now = Date.now(),
) {
  const key = deviceSaveKey(recordingId);
  await sharedDB.transaction("rw", sharedDB.preferences, async () => {
    const previous = readDeviceSaveRecord((await sharedDB.preferences.get(key))?.value);
    // A progress note of a running save keeps when it started.
    const progressNote = change.state === "saving" && change.job != null && previous?.state === "saving";
    const record: DeviceSaveRecord = {
      recordingId,
      workId,
      startedAt: (change.state === "saving" && !progressNote) || !previous ? now : previous.startedAt,
      state: change.state,
      reason: change.state === "failed" ? change.reason : null,
      finishedAt: change.state === "finished" ? now : null,
      ...(change.state === "interrupted" ? { how: change.how } : {}),
      ...(change.state === "failed" && change.failure ? { failure: change.failure } : {}),
      ...(change.state === "saving" && change.job ? { job: change.job } : {}),
    };
    await sharedDB.preferences.put({ key, value: record });
  });
}
export async function deleteDownloads(recordingId: string) {
  const offline = getOfflineBackend();
  await sharedDB.preferences.delete(deviceSaveKey(recordingId));
  const items = await localDB.downloads
    .where("recordingId")
    .equals(recordingId)
    .toArray();
  for (const item of items) {
    if (offline) await offline.removeAudio(item.trackId);
    if (item.storage === "opfs") {
      try {
        const dir = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle("sonder-audio");
        await dir.removeEntry(`${item.trackId}.audio`);
      } catch {}
    }
    await localDB.downloads.delete(item.trackId);
    await localDB.downloadChunks.where("trackId").anyOf(item.trackId, item.chunks ?? item.trackId).delete();
    await sharedDB.preferences.delete(UNREADABLE_KEY_PREFIX + item.trackId);
  }
  for (const item of await localDB.downloadParts
    .where("recordingId")
    .equals(recordingId)
    .toArray())
    await localDB.downloadChunks.where("trackId").anyOf(item.trackId, item.into ?? item.trackId).delete();
  await localDB.downloadParts.where("recordingId").equals(recordingId).delete();
}
async function removeIncomplete(entry: Download) {
  // A newer completed copy may have replaced this one while the read was in flight.
  const removed = await localDB.transaction("rw", localDB.downloads, localDB.downloadChunks, async () => {
    const current = await localDB.downloads.get(entry.trackId);
    if (!current || current.generation !== entry.generation || current.completedAt !== entry.completedAt) return false;
    await localDB.downloads.delete(entry.trackId);
    // A copy saved beside an old one (#1082) has its sections under a key of its own, which nothing else would find.
    if (entry.chunks) await localDB.downloadChunks.where("trackId").equals(entry.chunks).delete();
    return true;
  });
  if (removed) window.dispatchEvent(new Event("sonder:downloads-changed"));
}

/** The copy's file, undefined when there certainly is none; rejects when the browser could not tell. */
async function savedFile(entry: Download): Promise<Blob | undefined> {
  if (entry.storage !== "opfs") return entry.blob;
  try {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle("sonder-audio");
    return await (await directory.getFileHandle(`${entry.trackId}.audio`)).getFile();
  } catch (error) {
    if ((error as Error)?.name === "NotFoundError") return undefined;
    throw error;
  }
}
/**
 * Whether a track's file is in the app's storage. Only a certain "no such file" is a no: when the device could not tell
 * (the plugin failed or is not there), the record stands and the next check asks again.
 */
async function nativeFileHeld(trackId: string) {
  const offline = getOfflineBackend();
  if (!offline) return true;
  return offline.audioSize(trackId).then((size) => size !== null, () => true);
}
const validChunks = chunkValidator();
const chunksOf = (item: Download) => localDB.downloadChunks.where("trackId").equals(item.chunks ?? item.trackId);
/**
 * Whether the device holds a track's complete copy. Only a certain no is a no, in the browser's storage as in the app's:
 * after a read that failed the record and the copy stand, and the next check asks again.
 */
async function copyHeld(item: Download): Promise<boolean> {
  if (item.storage === "native") return nativeFileHeld(item.trackId);
  try {
    return item.storage === "chunks"
      ? await validChunks(item, chunksOf(item))
      : (await savedFile(item))?.size === item.size;
  } catch {
    return true;
  }
}

/** The failed checks of this copy (#1082); null when it has none, or when the device could not tell. */
async function copyFailures(item: Download): Promise<UnreadableCopy | null> {
  if (item.storage === "native") return null;
  const row = await sharedDB.preferences.get(UNREADABLE_KEY_PREFIX + item.trackId).catch(() => undefined);
  return failuresOf(item, row?.value);
}
/** Reads a copy's bytes now. A copy that is certainly incomplete is `validatedDownloads`' to remove, not a failure here. */
async function checkCopy(item: Download): Promise<"readable" | "unreadable" | "incomplete"> {
  try {
    if (item.storage === "chunks") {
      const chunks = await chunksOf(item).toArray();
      if (!completeChunks(chunks, item.size)) return "incomplete";
      return (await bytesReadable(chunks.map((chunk) => chunk.blob))) ? "readable" : "unreadable";
    }
    const file = await savedFile(item);
    if (!file || !file.size || file.size !== item.size) return "incomplete";
    return (await bytesReadable([file])) ? "readable" : "unreadable";
  } catch {
    return "unreadable";
  }
}
/**
 * Notes what a check found. A copy that reads again loses its failures and whatever was saved to replace it. Answers
 * whether the copy became lost for good, or no longer is.
 */
async function noteCheck(item: Download, answer: "readable" | "unreadable" | "incomplete", now = Date.now()): Promise<boolean> {
  if (answer === "incomplete") return false;
  const { downloads, downloadParts, downloadChunks, preferences } = sharedDB;
  const key = UNREADABLE_KEY_PREFIX + item.trackId;
  return sharedDB.transaction("rw", downloads, downloadParts, downloadChunks, preferences, async () => {
    // Removed or saved again while it was read: that failure says nothing.
    const current = await downloads.get(item.trackId);
    if (!current || copyName(current) !== copyName(item)) return false;
    const stored = (await preferences.get(key))?.value;
    const lasting = isLasting(failuresOf(item, stored));
    if (answer === "unreadable") {
      const failures = failedAgain(item, stored, now);
      await preferences.put({ key, value: failures });
      return isLasting(failures) !== lasting;
    }
    if (stored) await preferences.delete(key);
    const part = await downloadParts.get(item.trackId);
    if (part?.into) {
      await downloadChunks.where("trackId").equals(part.into).delete();
      await downloadParts.delete(item.trackId);
    }
    return lasting;
  });
}
/**
 * A copy that counted as lost reads again: the save that was replacing it ends, and with it Keep's run. Keep starts
 * another (`keep-runtime.ts`), so the books behind it do not wait for the next occasion.
 */
export const COPY_READS_EVENT = "sonder:copy-reads-again";
/**
 * At Listen: whether this copy cannot be read, so the server's plays while it answers. A copy whose last check failed is
 * read once more, and one that reads again loses its failures. A failure here counts for nothing: only starts count.
 */
export async function copyUnreadable(item: Download | undefined): Promise<boolean> {
  if (!item || !(await copyFailures(item))) return false;
  const answer = await within(KEPT_COPY_WAIT_MS, checkCopy(item)).catch(() => "unreadable" as const);
  if (answer !== "readable") return true;
  if (await noteCheck(item, answer).catch(() => false)) {
    window.dispatchEvent(new Event("sonder:downloads-changed"));
    window.dispatchEvent(new Event(COPY_READS_EVENT));
  }
  return false;
}
/**
 * The check at a start of Sonder (#1082): reads each copy in the browser's storage, one after another, and notes the
 * failures. Answers whether a copy became lost for good, or no longer is.
 */
export async function checkDeviceCopies(): Promise<boolean> {
  let changed = false;
  for (const item of await sharedDB.downloads.toArray())
    if (item.storage !== "native" && (await noteCheck(item, await checkCopy(item)))) changed = true;
  return changed;
}

/**
 * The shell and the saver want metadata only. Limit simultaneous IndexedDB reads for long recordings. A copy lost for
 * good (#1082) is left out, so its book is not complete and Keep saves it again; its record stands until then.
 */
export async function validatedDownloads(rows: Download[]) {
  const valid: Download[] = [];
  const check = async (item: Download) => {
    if (await copyHeld(item)) {
      if (isLasting(await copyFailures(item))) return null;
      const { blob, ...metadata } = item;
      return metadata;
    }
    await removeIncomplete(item);
    return null;
  };
  for (let start = 0; start < rows.length; start += 4) {
    const batch = await Promise.all(rows.slice(start, start + 4).map(check));
    for (const item of batch) if (item) valid.push(item);
  }
  return valid;
}

export async function getDownloadedBlob(trackId: string) {
  const entry = await localDB.downloads.get(trackId);
  // A file in the app's storage is no Blob here, and says nothing of whether it is complete.
  if (!entry || entry.storage === "native") return null;
  try {
    if (entry.storage === "chunks") {
      const chunks = await chunksOf(entry).toArray();
      if (completeChunks(chunks, entry.size))
        return new Blob(chunks.map((chunk) => chunk.blob), { type: entry.mime || "audio/mpeg" });
    } else {
      const blob = await savedFile(entry);
      if (blob && blob.size === entry.size) return new Blob([blob], { type: entry.mime || blob.type || "audio/mpeg" });
    }
  } catch {
    // The browser could not read it now: that says nothing of whether the copy is complete.
    return null;
  }
  await removeIncomplete(entry);
  return null;
}
export async function offlineUrl(track: Track) {
  const blob = await getDownloadedBlob(track.id);
  return blob ? URL.createObjectURL(blob) : null;
}
/**
 * The URL a track's complete device copy plays from (#783): the service worker's ranges when it controls the page and
 * holds the copy, otherwise a Blob URL (`offlineUrl`); null when there is no complete copy.
 */
export async function deviceCopyPlayUrl(track: Track) {
  const offline = getOfflineBackend();
  if (offline) {
    const nativeUrl = await offline.getAudioUrl(track.id);
    if (nativeUrl) return nativeUrl;
  }
  return deviceCopyUrl(track.id, {
    controlled: () => !!navigator.serviceWorker?.controller,
    // No `cache: "no-store"`: offline, Firefox refuses such a request before the service worker sees it.
    head: (url) => fetch(url, { method: "HEAD" }),
    blobUrl: () => offlineUrl(track),
  });
}
/** Lets a device copy's URL go: a Blob URL is revoked, the service worker's address needs nothing. */
export function releaseDeviceCopyUrl(url: string | null) {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}
