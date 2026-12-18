/**
 * The Guide kept on this device (#937): the edition's active build as one bundle (`GET …/guide/bundle`) beside the
 * kept prepared text of Keep on this device, the reader's Guide state, and the Guide's reads, which the server
 * answers while there is a connection and the kept bundle answers without one (guide-local.ts, the server's rules).
 *
 * - A kept book's bundle is saved with its text and asked for again with its ETag whenever the reader or the Guide
 *   opens it online, so Prepare again or a newly prepared chapter reaches the device; a 304 costs nothing.
 * - A book that is not kept has its bundle in memory only, for the reader's Term highlights.
 * - The state (mode and cutoff) is kept for every book read here. A change made without a connection is kept as
 *   pending and sent at the next read that reaches the server.
 * - An edition without a prepared Guide keeps no bundle, and its Keep is not held up by it.
 *
 * The server must not import this file.
 */
import { guideBundleTag, type GuideBundle, type GuideDetail, type GuideListing, type GuideMode, type GuideState } from "./guide-types";
import { apiUrl } from "./api-config";
import {
  localBook,
  offlinePosition,
  localStateFor,
  localStatePatch,
  queryLocalGuideEntry,
  queryLocalGuideList,
  queryLocalLookup,
  type GuideStatePatch,
  type LocalBook,
  type LocalLookupRequest,
  type StoredGuideState,
} from "./guide-local";
import type { LookupAnswer } from "./lookup-card-model";
import { readerTextKey } from "./keep";
import { ApiError, api, authDB, localDB } from "./lib";
import type { ReaderBook } from "./reading-types";

export { queryLocalGuideEntry, queryLocalGuideList, queryLocalLookup } from "./guide-local";

/** Fired with `{ id, state }` when a reader's Guide state changed here (the reader re-marks its Term highlights). */
export const GUIDE_STATE_EVENT = "sonder:guide-state";
const stateChanged = (id: string, state: GuideState) => {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(GUIDE_STATE_EVENT, { detail: { id, state } }));
};

const bundleKey = (id: string) => `guide-bundle:${id}`;
const stateKey = (id: string) => `guide-state:${id}`;
type KeptBundle = { bundle: GuideBundle; tag: string; at: number };
/** The device's copy of a reader's state: the stored one, and the position the server last counted from. */
type KeptState = StoredGuideState & { currentOrdinal?: number | null };

const address = (id: string) => `/ebooks/${encodeURIComponent(id)}/guide`;
/** Bundles read in this tab: a kept or fetched one, or null for an edition known to have none. */
const memory = new Map<string, { bundle: GuideBundle | null; tag: string | null; checked: number }>();
const asking = new Map<string, Promise<GuideBundle | null>>();
/** A bundle read online is asked for again at most this often while the reader or the Guide is open. */
const RECHECK_MS = 30_000;

/** No answer from the server: offline, the request failed on the way, or a gateway in front of a server that is down. */
export function noConnection(error: unknown) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (error instanceof ApiError) return error.status === 502 || error.status === 503 || error.status === 504;
  return error instanceof TypeError;
}
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Whether this device keeps the edition's text (Keep on this device): then its Guide is kept too. */
async function textKept(id: string) {
  return !!(await authDB.preferences.get(readerTextKey(id)).catch(() => undefined))?.value;
}

/** The kept bundle of an edition, or null. */
export async function loadKeptGuide(id: string): Promise<GuideBundle | null> {
  const row = (await authDB.preferences.get(bundleKey(id)).catch(() => undefined))?.value as KeptBundle | undefined;
  return isBundle(row?.bundle) ? row!.bundle : null;
}

/** Removes an edition's kept Guide: Keep turned off, or the book's files removed. The reader's state stays. */
export async function removeKeptGuide(id: string): Promise<void> {
  memory.delete(id);
  await authDB.preferences.delete(bundleKey(id)).catch(() => {});
}

/** Whether an answer is a bundle: every list the marks and the reads walk is there. */
function isBundle(value: unknown): value is GuideBundle {
  const bundle = value as Partial<GuideBundle> | null;
  return !!bundle && typeof bundle.buildId === "string" && typeof bundle.sentenceCount === "number" &&
    [bundle.sections, bundle.entries, bundle.aliases, bundle.snapshots, bundle.mentions].every(Array.isArray);
}

/** Asks for the bundle with the tag held; `kept` names a 304 (the held one is current). */
async function fetchBundle(id: string, tag: string | null, signal?: AbortSignal): Promise<{ bundle: GuideBundle | null; tag: string | null } | "kept"> {
  const response = await fetch(apiUrl(`/api${address(id)}/bundle`), { signal, cache: "no-cache", headers: tag ? { "If-None-Match": tag } : {} });
  if (response.status === 304) return "kept";
  if (response.status === 404) return { bundle: null, tag: null };
  if (!response.ok) throw new ApiError("The Guide could not be saved on this device.", response.status);
  const bundle = (await response.json().catch(() => null)) as GuideBundle | null;
  // An answer of another shape (an older server's, a stand-in's) is no Guide.
  if (!isBundle(bundle)) return { bundle: null, tag: null };
  return { bundle, tag: response.headers.get("ETag") ?? guideBundleTag(bundle) };
}

/**
 * Keep on this device's save of an edition's Guide, after its text: the bundle when it changed (or none when the
 * edition has no prepared Guide, which removes a kept one). `known` is a tag already held, if any.
 */
export async function saveKeptGuide(id: string, signal?: AbortSignal): Promise<void> {
  const row = (await authDB.preferences.get(bundleKey(id)).catch(() => undefined))?.value as KeptBundle | undefined;
  const answer = await fetchBundle(id, row?.tag ?? null, signal);
  signal?.throwIfAborted();
  if (answer === "kept") {
    if (row) memory.set(id, { bundle: row.bundle, tag: row.tag, checked: Date.now() });
    return;
  }
  memory.set(id, { ...answer, checked: Date.now() });
  if (!answer.bundle) return removeKeptGuide(id);
  await authDB.preferences.put({ key: bundleKey(id), value: { bundle: answer.bundle, tag: answer.tag!, at: Date.now() } satisfies KeptBundle });
}

/**
 * The edition's Guide for the reader and the Guide page: the one read in this tab, asked for again online (cheaply,
 * by its tag) at most every half minute and kept again when the book is kept; the kept one without a connection;
 * null when there is none.
 */
export function guideBundle(id: string): Promise<GuideBundle | null> {
  const held = memory.get(id);
  if (held && (offline() || Date.now() - held.checked < RECHECK_MS)) return Promise.resolve(held.bundle);
  const running = asking.get(id);
  if (running) return running;
  const ask = (async () => {
    const row = held ? null : await authDB.preferences.get(bundleKey(id)).then((found) => found?.value as KeptBundle | undefined).catch(() => undefined);
    const kept = row && isBundle(row.bundle) ? row : null;
    const current = held ?? (kept ? { bundle: kept.bundle, tag: kept.tag, checked: 0 } : null);
    if (offline()) {
      if (current) memory.set(id, current);
      return current?.bundle ?? null;
    }
    try {
      const answer = await fetchBundle(id, current?.tag ?? null);
      if (answer === "kept") {
        memory.set(id, { bundle: current!.bundle, tag: current!.tag, checked: Date.now() });
        return current!.bundle;
      }
      memory.set(id, { ...answer, checked: Date.now() });
      if (await textKept(id)) {
        if (answer.bundle) await authDB.preferences.put({ key: bundleKey(id), value: { bundle: answer.bundle, tag: answer.tag!, at: Date.now() } satisfies KeptBundle }).catch(() => {});
        else await removeKeptGuide(id);
      }
      return answer.bundle;
    } catch (error) {
      if (!noConnection(error) && !(error instanceof ApiError)) throw error;
      // No answer (or a refusal): what is held still serves; nothing is marked "none" for good.
      if (current) memory.set(id, { ...current, checked: Date.now() });
      return current?.bundle ?? null;
    }
  })().finally(() => asking.delete(id));
  asking.set(id, ask);
  return ask;
}

// ---------------------------------------------------------------- the book's sentences

const books = new Map<string, LocalBook>();
/** The kept book's sentences (`reader-book:<id>`, kept with its text), or the reader's book when it is open. */
export async function guideSentences(id: string, open?: Pick<ReaderBook, "sections"> | null): Promise<LocalBook> {
  if (open?.sections?.length) {
    const made = localBook(open.sections);
    books.set(id, made);
    return made;
  }
  const held = books.get(id);
  if (held) return held;
  const kept = (await localDB.preferences.get(`reader-book:${id}`).catch(() => undefined))?.value as ReaderBook | undefined;
  const made = localBook(kept?.sections ?? []);
  if (made.sentences.length) books.set(id, made);
  return made;
}

// ---------------------------------------------------------------- the reader's state

async function keptState(id: string): Promise<KeptState | null> {
  return ((await localDB.preferences.get(stateKey(id)).catch(() => undefined))?.value as KeptState | undefined) ?? null;
}
async function rememberState(id: string, state: GuideState) {
  const value: KeptState = { mode: state.mode, cutoffOrdinal: state.cutoffOrdinal, currentOrdinal: state.currentOrdinal, at: Date.now() };
  await localDB.preferences.put({ key: stateKey(id), value }).catch(() => {});
}

/** A change made without a connection, sent now that the server answers; then it is the server's. */
async function sendPending(id: string): Promise<GuideState | null> {
  const stored = await keptState(id);
  if (!stored?.pending || stored.cutoffOrdinal === null) return null;
  const state = await api<GuideState>(`${address(id)}/state`, { method: "PUT", body: JSON.stringify({ mode: stored.mode, cutoffOrdinal: stored.cutoffOrdinal }) });
  await rememberState(id, state);
  return state;
}

/** The reader's state without the server: the kept one (or a first one at the position), at `offlinePosition`. */
export async function localGuideState(id: string, bundle: GuideBundle, narrated?: number | null, place?: number | null, book?: LocalBook): Promise<GuideState> {
  const stored = await keptState(id);
  const current = offlinePosition(bundle, stored?.currentOrdinal, place, narrated);
  return localStateFor(bundle, stored ?? { mode: "spoiler_free", cutoffOrdinal: null }, current, book ?? (await guideSentences(id)));
}

/**
 * The reader's Guide state: the server's (kept for later), else the device's. `position` is the narrated sentence
 * (sent to the server, which it may only lower); `place` the reader's place, used without a connection. Null offline
 * without a kept Guide.
 */
export async function readGuideState(id: string, position?: number | null, place?: number | null): Promise<GuideState | null> {
  if (!offline())
    try {
      const pending = await sendPending(id);
      const state = pending ?? (await api<GuideState>(`${address(id)}/state${typeof position === "number" ? `?position=${position}` : ""}`));
      await rememberState(id, state);
      return state;
    } catch (error) {
      if (!noConnection(error)) throw error;
    }
  const bundle = await guideBundle(id);
  return bundle ? localGuideState(id, bundle, position, place) : null;
}

/**
 * A change of mode or cutoff: the server's answer, else made on the device and sent when the server answers again.
 * `place` is the reader's place, the position without a connection.
 */
export async function changeGuideState(id: string, patch: GuideStatePatch & { positionOrdinal?: number | null }, place?: number | null): Promise<GuideState> {
  if (!offline())
    try {
      const state = await api<GuideState>(`${address(id)}/state`, { method: "PUT", body: JSON.stringify(patch) });
      await rememberState(id, state);
      stateChanged(id, state);
      return state;
    } catch (error) {
      if (!noConnection(error)) throw error;
    }
  const bundle = await guideBundle(id);
  if (!bundle) throw new TypeError("The Guide is not kept on this device.");
  const stored = (await keptState(id)) ?? { mode: "spoiler_free" as GuideMode, cutoffOrdinal: null };
  const current = offlinePosition(bundle, stored.currentOrdinal, place, patch.positionOrdinal);
  const { positionOrdinal: _, ...change } = patch;
  const next: KeptState = { ...localStatePatch(bundle, stored, current, change), currentOrdinal: stored.currentOrdinal ?? null };
  await localDB.preferences.put({ key: stateKey(id), value: next }).catch(() => {});
  const state = localStateFor(bundle, next, current, await guideSentences(id));
  stateChanged(id, state);
  return state;
}

// ---------------------------------------------------------------- the Guide's reads

export type GuideListQuery = { q?: string; kind?: string; inSection?: boolean; sectionIndex?: number | null };

/** The Guide page's list: the server's, else the kept Guide's at the device's state. */
export async function guideListing(id: string, query: GuideListQuery, position?: number | null): Promise<GuideListing> {
  if (!offline())
    try {
      await sendPending(id);
      const params = new URLSearchParams();
      if (query.q) params.set("q", query.q);
      if (query.kind && query.kind !== "all") params.set("kind", query.kind);
      if (query.inSection) params.set("inSection", "1");
      if (query.sectionIndex != null) params.set("sectionIndex", String(query.sectionIndex));
      const listing = await api<GuideListing>(`${address(id)}?${params}`);
      await rememberState(id, listing.state);
      // The Guide page keeps a kept book's bundle current too, as the reader does.
      void guideBundle(id).catch(() => {});
      return listing;
    } catch (error) {
      if (!noConnection(error)) throw error;
    }
  const bundle = await guideBundle(id);
  if (!bundle) throw new TypeError("The Guide is not kept on this device.");
  const book = await guideSentences(id);
  const state = await localGuideState(id, bundle, null, position, book);
  return queryLocalGuideList(bundle, state, { q: query.q, kind: query.kind, inSection: query.inSection, sectionIndex: query.sectionIndex ?? undefined }, book);
}

/** An entry of the Guide page: the server's, else the kept Guide's. */
export async function guideEntry(id: string, entryId: string, at: Pick<GuideState, "mode" | "cutoffOrdinal">, position?: number | null): Promise<GuideDetail> {
  if (!offline())
    try {
      const params = new URLSearchParams({ mode: at.mode, cutoffOrdinal: String(at.cutoffOrdinal) });
      return await api<GuideDetail>(`${address(id)}/entries/${encodeURIComponent(entryId)}?${params}`);
    } catch (error) {
      if (!noConnection(error)) throw error;
    }
  const bundle = await guideBundle(id);
  if (!bundle) throw new TypeError("The Guide is not kept on this device.");
  const book = await guideSentences(id);
  const detail = queryLocalGuideEntry(bundle, await localGuideState(id, bundle, null, position, book), entryId, book, { mode: at.mode, cutoffOrdinal: at.cutoffOrdinal });
  if (!detail) throw new ApiError("This Guide entry could not be found.", 404);
  return detail;
}

/**
 * The Lookup card's answer: the server's, else the kept Guide's, with the earlier mentions from the book's sentences
 * (the reader's open book, or the kept one). A book with no kept Guide still answers its earlier mentions.
 */
export async function guideLookup(id: string, request: LocalLookupRequest & { positionOrdinal?: number | null }, open?: Pick<ReaderBook, "sections"> | null, place?: number | null): Promise<LookupAnswer> {
  if (!offline())
    try {
      const answer = await api<LookupAnswer>(`${address(id)}/lookup`, { method: "POST", body: JSON.stringify(request) });
      return answer;
    } catch (error) {
      if (!noConnection(error)) throw error;
    }
  const book = await guideSentences(id, open);
  const bundle = await guideBundle(id);
  if (!bundle && !book.sentences.length) throw new TypeError("The Guide is not kept on this device.");
  let state: GuideState;
  if (bundle) state = await localGuideState(id, bundle, request.positionOrdinal, place, book);
  else {
    // No Guide kept: only the earlier mentions, never past the device's position (or the place looked up).
    const stored = await keptState(id);
    const at = request.sentenceId ? book.ordinals.get(request.sentenceId) ?? null : request.ordinal ?? null;
    const shape = { sections: sectionsOf(book), sentenceCount: book.sentences.length };
    const current = stored?.currentOrdinal == null && place == null && at !== null ? Math.min(at, request.positionOrdinal ?? at) : offlinePosition(shape, stored?.currentOrdinal, place, request.positionOrdinal);
    state = localStateFor(shape, stored ?? { mode: "spoiler_free", cutoffOrdinal: null }, current, book);
  }
  return queryLocalLookup(bundle, state, request, book);
}

/** A book's sections in the Guide's order, from its sentences, for a book with no kept Guide. */
function sectionsOf(book: LocalBook): GuideBundle["sections"] {
  const sections: GuideBundle["sections"] = [];
  book.sentences.forEach((sentence, ordinal) => {
    const last = sections[sections.length - 1];
    if (last && last.index === sentence.sectionIndex) last.endOrdinal = ordinal;
    else sections.push({ index: sentence.sectionIndex, title: sentence.sectionTitle, startOrdinal: ordinal, endOrdinal: ordinal, body: true });
  });
  return sections;
}
