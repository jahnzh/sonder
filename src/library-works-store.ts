// The library by work on the device (#528, spec #526 "The library by work on the device"): the per-user device
// database keeps one record per work of `GET /api/library` (the `works` table, Dexie version 5), read again
// with the route's entity tag when the app opens or comes back to the foreground, after an action on a work,
// and every six seconds while something of a work in it is moving. `useWork` gives a page its work.
// A page module: the server imports none of it.
import { liveQuery } from "dexie";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { accountDatabase, localDB, replaceForAccount, userId, whileServerAnswers, type SonderDB } from "./lib";
import { apiUrl } from "./api-config";
import { connection, notReached } from "./connection";
import { readJson } from "./within";
import { LEAVING_MS, pageLeaving } from "./page-leaving";
import { MOVING_REFRESH_MS, overlayDevicePlaces, workIsMoving, type DevicePlaces, type DeviceReadingPlace } from "./library-works-overlay";
import type { PendingReading } from "./reading";
import type { LibraryWork } from "./types";

/** The entity tag of the stored library, kept in this user's preferences beside the works it names. */
const TAG_KEY = "library-works-tag";
const READING_PREFIX = "reader-position:";

type Snapshot = {
  /** The user whose device database the works came from. */
  owner: number;
  /** The stored works have been read from the device database (they may still be empty). */
  stored: boolean;
  works: ReadonlyMap<string, LibraryWork>;
};

let snapshot: Snapshot = { owner: 0, stored: false, works: new Map() };
const listeners = new Set<() => void>();

function publish(next: Snapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function current() {
  return snapshot;
}

const byId = (works: LibraryWork[]) => new Map(works.map((work) => [work.workId, work]));

type WorksDatabase = Pick<SonderDB, "transaction" | "works" | "preferences">;
let accountStorage: () => { owner: number; db: WorksDatabase } = accountDatabase;
/** Unit tests give the loader in-memory databases (Node has no IndexedDB); pass nothing to restore. */
export function setAccountStorageForTesting(storage?: () => { owner: number; db: WorksDatabase }) {
  accountStorage = storage ?? accountDatabase;
}

/** Reads the stored works of the signed-in user once (after a user change, again). */
let storeRead: { owner: number; done: Promise<void> } | null = null;
function readStore() {
  const { owner, db } = accountStorage();
  if (storeRead?.owner === owner) return storeRead.done;
  const done = db.works
    .toArray()
    .catch(() => [] as LibraryWork[])
    .then((works) => {
      if (owner !== userId()) return;
      // A server read that landed first is newer than the device's copy.
      if (snapshot.owner === owner && snapshot.stored) return;
      publish({ owner, stored: true, works: byId(works) });
    });
  storeRead = { owner, done };
  return done;
}

let loading: Promise<void> | null = null;
let loadingFor = 0;
let again = false;
/** The user whose library the server has answered for, or could not be reached for, at least once since the app opened. */
let answeredFor = 0;
/** Why a read brought no library: the server was not reached, or it was and still gave none. */
export type LibraryUnread = "unreached" | "refused";
/** The user whose last read of the library brought nothing, and why. */
let unread: { owner: number; why: LibraryUnread } | null = null;
/**
 * The places last read from this device, and whose they are (`useDevicePlaces`): what was read for one account says
 * nothing about the next one's, who can sign in without a reload (#1088).
 */
let lastPlaces: { owner: number; places: DevicePlaces } | null = null;
const placesRead = () => lastPlaces?.owner === userId();
/** Tells the pages that one of the two became known; the works themselves are as they were. */
const known = () => publish({ ...snapshot });

/**
 * Reads `GET /api/library` with the stored entity tag. "Not modified" leaves the store as it is; a new body
 * replaces the stored works and the tag in one transaction. Without a connection the stored works stay. Concurrent passive reads share the response. A mutation or account
 * switch during a read always queues another pass.
 */
export function refreshLibraryWorks(afterChange = true): Promise<void> {
  if (loading) {
    if (afterChange || loadingFor !== userId()) again = true;
    return loading;
  }
  loading = (async () => {
    let missed: LibraryUnread | null = "refused";
    try {
      do {
        loadingFor = userId();
        again = false;
        missed = await loadOnce();
      } while (again);
    } finally {
      loading = null;
      const owner = loadingFor;
      const changed = missed !== (unread?.owner === owner ? unread.why : null);
      unread = missed && { owner, why: missed };
      // Answered, refused or out of reach: what the device holds now is all there is to decide by.
      if (owner === userId() && (answeredFor !== owner || changed)) {
        answeredFor = owner;
        known();
      }
    }
  })();
  return loading;
}

/** Resolves why the server gave no library, or null when it did. */
async function loadOnce(): Promise<LibraryUnread | null> {
  // This account's device database, fixed now: `localDB` would follow a sign-in as another account mid-read.
  const { owner, db } = accountStorage();
  await readStore();
  const tag = (await db.preferences.get(TAG_KEY).catch(() => undefined))?.value;
  let response: Response;
  let works: LibraryWork[] | null;
  try {
    ({ response, works } = await whileServerAnswers(async (signal, heard) => {
      const response = await fetch(apiUrl("/api/library"), {
        cache: "no-store",
        signal,
        headers: typeof tag === "string" && tag ? { "If-None-Match": tag } : {},
      });
      heard();
      return { response, works: response.ok ? ((await readJson(response, heard)) as LibraryWork[]) : null };
    }));
  } catch (error) {
    return notReached(error) ? "unreached" : "refused"; // The stored works stay.
  }
  if (owner !== userId()) return null;
  if (response.status === 304) return null;
  if (response.status === 401) window.dispatchEvent(new Event("sonder:unauthorized"));
  if (!Array.isArray(works)) return "refused";
  // What Keep on this device saves from: the recordings and their tracks, and which is chosen; the ebook editions and
  // the shared default; the reading sync jobs as far as a map's readiness and identity go (#551), so an EPUB that
  // arrives, a map that becomes ready and a map prepared again are saved without a tap.
  const keepFacts = (list: Iterable<LibraryWork>) =>
    JSON.stringify(
      [...list]
        .map((w) => [
          w.workId,
          w.inLibrary,
          w.chosenRecordingId,
          (w.recordings ?? []).map((r) => [r.recordingId, (r.tracks ?? []).map((t) => t.id)]),
          w.chosenEbookId ?? null,
          (w.ebooks ?? []).map((e) => [e.id, e.format, e.available]),
          (w.readingSync ?? []).map((j) => [j.id, j.ebookId, j.recordingId, j.status, j.updatedAt, j.intervalCount]),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  const before = snapshot.owner === owner && snapshot.stored ? keepFacts(snapshot.works.values()) : null;
  if (!(await storeLibraryWorks(owner, db, works, response.headers.get("ETag")))) return null;
  publish({ owner, stored: true, works: byId(works) });
  // A read that changed the library: Keep on this device saves what arrived (#550, `keep-runtime.ts`).
  if (before !== keepFacts(works)) window.dispatchEvent(new Event("sonder:library-works-stored"));
  return null;
}

/**
 * Replaces `owner`'s stored works and entity tag in `db` in one transaction. Every step goes to `db`, and once
 * another account is signed in the write is rolled back: a refresh started for one account never clears that
 * account's works half-way nor writes into another's. Resolves true when the works landed.
 */
export function storeLibraryWorks(
  owner: number,
  db: WorksDatabase,
  works: LibraryWork[],
  nextTag: string | null,
  signedIn: () => number = userId,
): Promise<boolean> {
  return replaceForAccount(
    owner,
    db,
    [db.works, db.preferences],
    async (stillSignedIn) => {
      await db.works.clear();
      stillSignedIn();
      await db.works.bulkPut(works);
      stillSignedIn();
      if (nextTag) await db.preferences.put({ key: TAG_KEY, value: nextTag });
      else await db.preferences.delete(TAG_KEY);
    },
    signedIn,
  );
}

let started = false;
/**
 * Starts the loader once: a read now, again when the app comes back to the foreground or online, when a
 * work changes (`sonder:library-changed`), and every six seconds while a work in
 * the store is moving (`workIsMoving`).
 */
export function startLibraryWorks() {
  void readStore();
  if (started) return;
  started = true;
  const read = () => void refreshLibraryWorks(false).catch(() => {});
  read();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") read();
  });
  // Queued behind a read the lost connection still holds, which ends once the server answers nothing.
  const back = () => void refreshLibraryWorks().catch(() => {});
  window.addEventListener("online", back);
  connection.onBack(back);
  window.addEventListener("sonder:library-changed", () => void refreshLibraryWorks().catch(() => {}));
  setInterval(() => {
    if (document.visibilityState !== "visible" || !navigator.onLine || snapshot.owner !== userId()) return;
    if ([...snapshot.works.values()].some(workIsMoving)) read();
  }, MOVING_REFRESH_MS);
}

/** The stored works of the signed-in user, as the store holds them now (no device places laid over). */
export function useStoredWorks(): LibraryWork[] {
  const value = useSyncExternalStore(subscribe, current);
  useEffect(() => startLibraryWorks(), []);
  return value.owner === userId() ? [...value.works.values()] : [];
}

const noPlaces: DevicePlaces = { listening: [], reading: [] };

/** Every place saved on this device, kept current as the device saves new ones. */
function useDevicePlaces(): DevicePlaces {
  // Each use reads for itself, but all show the places last read by any: one that is still reading would otherwise be
  // without places in the moment another's read decides what is shown (`useLibraryDecided`).
  const [, setPlaces] = useState(noPlaces);
  useEffect(() => {
    const owner = userId();
    const seen = (value: DevicePlaces) => {
      // A read that ends once another account has signed in is not that account's.
      if (owner !== userId()) return;
      const first = !placesRead();
      lastPlaces = { owner, places: value };
      setPlaces(value);
      if (first) known();
    };
    const subscription = liveQuery(async (): Promise<DevicePlaces> => {
      const listening = await localDB.progress.toArray();
      const rows = await localDB.preferences.where("key").startsWith(READING_PREFIX).toArray();
      const reading: DeviceReadingPlace[] = [];
      for (const row of rows) {
        const checkpoint = (row.value as PendingReading | undefined)?.checkpoint;
        if (!checkpoint || typeof checkpoint.updatedAt !== "number") continue;
        reading.push({
          ebookId: row.key.slice(READING_PREFIX.length),
          progression: typeof checkpoint.locator?.progression === "number" ? checkpoint.locator.progression : null,
          origin: checkpoint.origin ?? null,
          updatedAt: checkpoint.updatedAt,
        });
      }
      return { listening, reading };
    }).subscribe({
      next: seen,
      error: () => {
        if (!placesRead()) seen(noPlaces);
      },
    });
    return () => subscription.unsubscribe();
  }, []);
  return placesRead() ? lastPlaces!.places : noPlaces;
}

export type WorkRead = {
  /** The work with this device's newer places laid over it; null while loading or when it cannot be read. */
  work: LibraryWork | null;
  /**
   * "loading" until the store or the server has answered; "ready" with a work; "missing" when the server does
   * not know it (or this user may not see it); "offline" for a work outside the library without a connection,
   * where the page shows the Library.
   */
  status: "loading" | "ready" | "missing" | "offline";
  /** Reads the library (and a work outside it) again, after an action on the work. */
  reload: () => Promise<void>;
};

/**
 * Gives a page its work: the stored record of the library by work, or `GET /api/works/<workId>` for a work
 * outside the library (which needs a connection). Either way every place saved on this device that is newer
 * than the server's is laid over it.
 */
export function useWork(workId: string): WorkRead {
  const store = useSyncExternalStore(subscribe, current);
  const places = useDevicePlaces();
  const [outside, setOutside] = useState<{ workId: string; owner: number; work: LibraryWork | null; status: WorkRead["status"] } | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => startLibraryWorks(), []);
  const owner = userId();
  const ownStore = store.owner === owner;
  const stored = ownStore ? store.works.get(workId) ?? null : null;
  // No work (the Get sheet without a book, #576): nothing to read.
  const needsRead = ownStore && store.stored && !stored && !!workId;
  useEffect(() => {
    if (!needsRead) return;
    let live = true;
    let askAgain: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      let next: { work: LibraryWork | null; status: WorkRead["status"] };
      try {
        const response = await fetch(apiUrl(`/api/works/${encodeURIComponent(workId)}`), { cache: "no-store" });
        if (response.status === 401) window.dispatchEvent(new Event("sonder:unauthorized"));
        next = response.ok
          ? { work: (await response.json()) as LibraryWork, status: "ready" }
          : { work: null, status: response.status === 404 ? "missing" : "offline" };
      } catch {
        // "offline" shows the Library in the page's place: a page that is going must not change its address, or the
        // reload opens the Library.
        if (pageLeaving()) {
          if (live) askAgain = setTimeout(() => setNonce((value) => value + 1), LEAVING_MS);
          return;
        }
        next = { work: null, status: "offline" };
      }
      if (live && owner === userId()) setOutside({ workId, owner, ...next });
    })();
    return () => {
      live = false;
      clearTimeout(askAgain);
    };
  }, [needsRead, workId, owner, nonce]);
  const reload = useCallback(async () => {
    await refreshLibraryWorks();
    setNonce((value) => value + 1);
  }, []);
  const read = needsRead && outside?.workId === workId && outside.owner === owner ? outside : null;
  const base = stored ?? read?.work ?? null;
  const work = useMemo(() => base && overlayDevicePlaces(base, places), [base, places]);
  return { work, status: stored ? "ready" : read ? read.status : "loading", reload };
}


/** What `libraryDecided` reads, apart from the works. */
export type LibraryKnown = { stored: boolean; works: number; placesRead: boolean; answered: boolean };
/**
 * Whether the Library knows enough to draw what stands above its chips (the Continue block, #841). The chips must
 * not move once they are shown, and the Continue block above them comes from the works with this device's places:
 *
 * - nothing is decided before the device's stored works and its own places have been read;
 * - a device that holds works decides by them at once, as it always did: it does not wait for the server;
 * - a device that holds none (a new device, or an empty library) waits for the server's first answer, or for the
 *   request to fail, since that answer may bring the book in progress.
 */
export function libraryDecided(known: LibraryKnown): boolean {
  return known.stored && known.placesRead && (known.works > 0 || known.answered);
}

/** `libraryDecided` for the signed-in user. While it is undecided for want of the server's answer, the answer is asked for. */
export function useLibraryDecided(): boolean {
  const store = useSyncExternalStore(subscribe, current);
  const owner = userId();
  const own = store.stored && store.owner === owner;
  const decided = libraryDecided({ stored: own, works: own ? store.works.size : 0, placesRead: placesRead(), answered: answeredFor === owner });
  const waiting = own && placesRead() && !decided;
  useEffect(() => {
    // Asked for when the app opened; asked again here in case that answer was another account's.
    if (waiting) void refreshLibraryWorks(false).catch(() => {});
  }, [waiting, owner]);
  return decided;
}

/** This device holds no works and the server's last read brought none (#1080), and why: the library is not known to be empty. */
export function useLibraryUnread(): LibraryUnread | null {
  const store = useSyncExternalStore(subscribe, current);
  const owner = userId();
  return store.stored && store.owner === owner && !store.works.size && unread?.owner === owner ? unread.why : null;
}

/**
 * The stored works of the signed-in user by work id, each with this device's newer places laid over it: what
 * today's Library reads In progress, Not started and Finished from (#556, `workProgress`).
 */
export function useStoredWorksWithPlaces(): ReadonlyMap<string, LibraryWork> {
  const store = useSyncExternalStore(subscribe, current);
  const places = useDevicePlaces();
  useEffect(() => startLibraryWorks(), []);
  const own = store.owner === userId();
  return useMemo(() => {
    const works = new Map<string, LibraryWork>();
    if (!own) return works;
    for (const [workId, work] of store.works) works.set(workId, overlayDevicePlaces(work, places));
    return works;
  }, [own, store.works, places]);
}

/** The stored cover of a work of the signed-in user's library (#763's cover choice), or null outside it. */
export function storedWorkCover(workId: string | null | undefined): string | null {
  return workId && snapshot.owner === userId() ? (snapshot.works.get(workId)?.cover ?? null) : null;
}
/** `storedWorkCover`, read again when the stored works change. */
export function useStoredWorkCover(workId: string | null | undefined): string | null {
  useSyncExternalStore(subscribe, current);
  return storedWorkCover(workId);
}
