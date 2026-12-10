// Add to library's searches for a book added on its own (#965, spec #964 part A): one for its audiobook, one for its
// ebook, per user and work, in `title_search_jobs`. The series queue's loop (`server/series-acquisition.ts`) works
// through them with the series searches: one search at a time, in one order (`server/series-queue-order.ts`), with the
// same retries and the same pause. This file holds what is the title search's own and imports nothing of that loop:
//
// - which searches an add queues (`titleSearchKinds`) and their rows;
// - when a release is the book's (`releaseIsBook`), the facts of the book's catalogue entry that the pick needs
//   (`titleAudioFacts`), and the audiobook search itself (`runTitleAudioSearch`), which downloads only a pick the series
//   queue's rule is sure of (`acquireAutoPick`) and joins a download already running for the work;
// - what the Book page reads of them (`titleSearchesByWork`).
//
// The ebook search is a series book's (`runEbookJob` in the loop's file).
import { randomUUID } from "node:crypto";
import { sqlite } from "./db.ts";
import { isActiveAcquisitionStatus } from "./acquisition-vocabulary.ts";
import { audiobookDbBook, audiobookDbReleaseDates, isEnglish, releasedLater } from "./audiobookdb.ts";
import { CatalogueError } from "./catalogue-provider.ts";
import {
  authorMatches,
  authorNames,
  englishRelease,
  normaliseTitle,
  searchTitle,
  titleMatch,
  titlePosition,
  workLink,
  workReleases,
  workSeriesPosition,
} from "./catalogue-links.ts";
import { languageCode } from "./release-language.ts";
import {
  acquireAutoPick,
  searchAudioCandidates,
  type SeriesAudioCandidate,
  type SeriesAudioExpectation,
  type SeriesAudioSearchDeps,
} from "./series-audio.ts";
import { searchQueuePlaces } from "./series-queue-order.ts";
import { setWorkMediaHold, trackWorkMediaState, workHasPlayableAudio } from "./work-media-state.ts";
import { worksWithEbook, worksWithFile } from "./work-files.ts";
import type { WorkSearch } from "../src/types.ts";

export type TitleSearchKind = "audio" | "ebook";
export type TitleSearchJob = {
  id: string;
  userId: number;
  workId: string;
  kind: TitleSearchKind;
  status: "pending" | "searching" | "done" | "failed";
  error: string | null;
  autoRetries: number;
  retryAt: number | null;
};

const COLUMNS = "id, user_id AS userId, work_id AS workId, kind, status, error, auto_retries AS autoRetries, retry_at AS retryAt";

// ---- The rows ----

export function titleSearchJob(id: string) {
  return sqlite.prepare(`SELECT ${COLUMNS} FROM title_search_jobs WHERE id=?`).get(id) as TitleSearchJob | undefined;
}

export function titleSearchOf(userId: number, workId: string, kind: TitleSearchKind) {
  return sqlite.prepare(`SELECT ${COLUMNS} FROM title_search_jobs WHERE user_id=? AND work_id=? AND kind=?`).get(userId, workId, kind) as
    | TitleSearchJob
    | undefined;
}

/**
 * The searches an add queues for the work (spec #964 part A), read from what the server holds, without a provider
 * call: the audiobook's unless the work has playable audio or is linked to Open Library only (a book with no audiobook
 * yet), the ebook's unless the work has an ebook the reader opens. A file a search of one of the user's saved series
 * looks for now (one that waits or runs) is left to that search.
 */
export function titleSearchKinds(userId: number, workId: string): TitleSearchKind[] {
  const provider = sqlite.prepare("SELECT provider FROM work_catalogue_links WHERE work_id=?").pluck().get(workId) as string | undefined;
  const kinds: TitleSearchKind[] = [];
  if (provider !== "openlibrary" && !workHasPlayableAudio(workId)) kinds.push("audio");
  if (!worksWithEbook(sqlite, [workId]).has(workId)) kinds.push("ebook");
  const series = sqlite.prepare("SELECT 1 FROM series_acquisition_jobs WHERE user_id=? AND work_id=? AND kind=? AND status IN ('pending','searching')");
  return kinds.filter((kind) => !series.get(userId, workId, kind));
}

/**
 * The search waits in the queue: a new row, or the user's row for the work set to wait again with its own tries. One
 * that waits or runs already is left as it is, so a file is never searched for twice at once. A row keeps the age it
 * was made with, as a series search keeps its place when it is retried.
 */
export function queueTitleSearch(userId: number, workId: string, kind: TitleSearchKind, now = Date.now()) {
  const existing = titleSearchOf(userId, workId, kind);
  if (existing?.status === "pending" || existing?.status === "searching") return existing.id;
  if (existing) {
    sqlite
      .prepare("UPDATE title_search_jobs SET status='pending', error=NULL, auto_retries=0, retry_at=NULL, updated_at=? WHERE id=?")
      .run(now, existing.id);
    return existing.id;
  }
  const id = randomUUID();
  sqlite
    .prepare("INSERT INTO title_search_jobs(id,user_id,work_id,kind,status,error,queued_at,updated_at) VALUES(?,?,?,?,'pending',NULL,?,?)")
    .run(id, userId, workId, kind, now, now);
  return id;
}

/**
 * The user's searches for the work leave the queue (all kinds without one): at Remove from library, and when a search
 * of a saved series takes the file over. One that runs now ends without a download: its row is gone when it asks.
 */
export function dropTitleSearches(userId: number, workId: string, kind?: TitleSearchKind) {
  return sqlite
    .prepare(`DELETE FROM title_search_jobs WHERE user_id=? AND work_id=?${kind ? " AND kind=?" : ""}`)
    .run(...(kind ? [userId, workId, kind] : [userId, workId])).changes;
}

export function titleSearchStillSearching(id: string) {
  return titleSearchJob(id)?.status === "searching";
}

/**
 * The user's searches for `workIds` as the Book page's rows read them (`LibraryWork.searches`): the ones that wait,
 * run or failed, each waiting one with its place in the one queue. A search that is done has no line (the media state
 * and the download say the rest), nor has a failed one whose work has the file by now, by any route.
 */
export function titleSearchesByWork(userId: number, workIds: readonly string[], now = Date.now()) {
  const byWork = new Map<string, { audio: WorkSearch | null; ebook: WorkSearch | null }>();
  if (!workIds.length) return byWork;
  const rows = sqlite
    .prepare(
      `SELECT ${COLUMNS} FROM title_search_jobs
       WHERE user_id=? AND status IN ('pending','searching','failed') AND work_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, JSON.stringify(workIds)) as TitleSearchJob[];
  if (!rows.length) return byWork;
  const places = searchQueuePlaces(sqlite, now);
  for (const row of rows) {
    if (row.status === "failed" && (row.error === "no_permission" || worksWithFile(sqlite, row.kind, [row.workId]).has(row.workId))) continue;
    const retrying = row.status === "pending" && !!row.retryAt && row.retryAt > now;
    const search: WorkSearch = {
      status: row.status as WorkSearch["status"],
      place: places.get(row.id) ?? null,
      retrying,
      retryAt: retrying ? row.retryAt : null,
      reason: row.status === "failed" || retrying ? row.error : null,
    };
    byWork.set(row.workId, { audio: null, ebook: null, ...byWork.get(row.workId), [row.kind]: search });
  }
  return byWork;
}

// ---- When a release is the book's (pure) ----

/** The book a title search looks for: its title and author as the work stores them, and its place in a series where known. */
export type TitleBook = { title: string; author: string; position: number | null };

/** The author's names the work stores, without the words it is stored with when its source named none. */
function knownAuthors(author: string) {
  return authorNames(author).filter((name) => normaliseTitle(name) && normaliseTitle(name) !== "unknown author");
}
/** A name's last name: before the comma of "Corey, James S. A.", else its last word. */
function lastName(name: string) {
  const comma = name.indexOf(",");
  return (comma > 0 ? name.slice(0, comma) : name).trim().split(/\s+/).pop() ?? "";
}
const BRACKETED = /[([{][^)\]}]*[)\]}]/g;

/**
 * Whether a release is the book's (spec #964 part A). Its title is the book's by the catalogue matcher's title rule
 * (`titleMatch`), and:
 *
 * - a release that names a place in a series ("Book 2", "#2") is at the book's place; where the book's place is not
 *   known, the title after that series prefix is the book's ("Dune - Book 2 - Dune Messiah" is not "Dune");
 * - where the source names authors (MyAnonamouse), one of them is the book's; where it names none (AudioBookBay,
 *   Prowlarr), a title that carries more than the book's title carries the author's last name ("Legacy - James Kerr" is
 *   not another author's "Legacy") or names the book's own place in its series ("The Expanse, Book 2: Caliban's War").
 */
export function releaseIsBook(book: TitleBook, release: { title: string; authors?: readonly string[] | null }): boolean {
  const names = knownAuthors(book.author);
  if (!titleMatch(book.title, release.title, names)) return false;
  const own = new Set([normaliseTitle(book.title), normaliseTitle(book.title.replace(BRACKETED, " ")), normaliseTitle(searchTitle(book.title, names))]);
  const place = titlePosition(release.title);
  if (place !== null && (book.position !== null ? place !== book.position : !own.has(normaliseTitle(searchTitle(release.title, names))))) return false;
  const lastNames = names.map((name) => normaliseTitle(lastName(name))).filter(Boolean);
  if (release.authors?.length) {
    const theirs = release.authors.map((name) => normaliseTitle(name).split(" "));
    return authorMatches(book.author, [...release.authors]) || lastNames.some((name) => theirs.some((words) => words.includes(name)));
  }
  if (own.has(normaliseTitle(release.title.replace(BRACKETED, " ")))) return true;
  if (place !== null && place === book.position) return true;
  const words = normaliseTitle(release.title).split(" ");
  return lastNames.some((name) => words.includes(name));
}

/** The search's queries: the title (without a series prefix, subtitle or note), and with the author's last name. */
export function titleSearchQueries(book: Pick<TitleBook, "title" | "author">): string[] {
  const names = knownAuthors(book.author);
  const title = searchTitle(book.title, names);
  const last = names.length ? lastName(names[0]) : "";
  return [...new Set([title, last ? `${title} ${last}` : null].filter((query): query is string => !!query?.trim()).map((query) => query.trim()))];
}

/** The sources' releases of the book: MyAnonamouse (when usable), AudioBookBay and Prowlarr, asked as `titleSearchQueries` says. */
export function searchTitleAudioCandidates(book: TitleBook, deps: SeriesAudioSearchDeps): Promise<SeriesAudioCandidate[]> {
  return searchAudioCandidates(
    titleSearchQueries(book),
    { mam: (result) => releaseIsBook(book, { title: result.title, authors: result.authors }), titled: (title) => releaseIsBook(book, { title }) },
    deps,
  );
}

// ---- The book on the catalogue ----

export type TitleAudioFacts = {
  /** The work's AudiobookDB book: an ASIN in a release's title is checked against it. */
  bookId: string | null;
  /** Every release date the book's entry names lies in the future. */
  unreleased: boolean;
  /** The narrators and the length of the book's English releases. */
  expected: SeriesAudioExpectation;
  /** The language the catalogue names for the book ("en" when English is one of them); null when it names none. */
  language: string | null;
};

/**
 * What the pick needs of the work's AudiobookDB book (background priority, cached a week): whether it is out yet, the
 * narrators of its English releases and the length of the first unabridged one that names a length, and its language.
 * A work with no AudiobookDB link, or one whose entry AudiobookDB no longer has, has none of these: only a release
 * whose source names a fitting language can then be picked.
 */
export async function titleAudioFacts(workId: string): Promise<TitleAudioFacts> {
  const none: TitleAudioFacts = { bookId: null, unreleased: false, expected: { narrators: [], lengthMs: null }, language: null };
  const link = workLink(workId);
  if (link?.provider !== "audiobookdb") return none;
  try {
    const book = await audiobookDbBook(link.id, { priority: "background" });
    const language = book.languages.some(isEnglish) ? "en" : (book.languages[0] ?? null);
    const dates = await audiobookDbReleaseDates(link.id, { priority: "background" });
    if (dates.length && dates.every((date) => releasedLater(date))) return { ...none, bookId: link.id, unreleased: true, language };
    const english = (await workReleases(workId, "background")).filter(englishRelease);
    const timed = english.find((release) => release.abridged !== true && release.lengthMs !== null) ?? english.find((release) => release.lengthMs !== null);
    return {
      bookId: link.id,
      unreleased: false,
      expected: { narrators: [...new Set(english.flatMap((release) => release.narrators))], lengthMs: timed?.lengthMs ?? null },
      language,
    };
  } catch (error) {
    if (error instanceof CatalogueError && error.kind === "not_found") return { ...none, bookId: link.id };
    throw error;
  }
}

// ---- The audiobook search ----

type Acquire = (
  magnet: string,
  metadata: { title?: string; author?: string; cover?: string; workId?: string; language?: string | null; narrator?: string | null; userId?: number },
) => Promise<unknown>;

/**
 * The work's download that is on its way, whoever started it: an acquisition for the work (or a series pack that
 * serves it) in an active status; a torrent fetched for its ebook is not one.
 */
export function runningWorkDownload(workId: string): { id: string; magnet: string } | null {
  const rows = sqlite
    .prepare(
      `SELECT a.id, a.magnet, a.status FROM acquisitions a
       WHERE a.kind IS NOT 'ebook'
         AND ((a.work_id=? AND NOT EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=a.id))
           OR EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=a.id AND p.work_id=?))
       ORDER BY a.updated_at DESC, a.rowid DESC`,
    )
    .all(workId, workId) as { id: string; magnet: string; status: string }[];
  return rows.find((row) => isActiveAcquisitionStatus(row.status)) ?? null;
}

/**
 * The audiobook search of a title (spec #964 part A), for the user who added the book. A work with playable audio has
 * nothing to search; a download already on its way for the work is joined through the acquisition path
 * (its own link: no second download); a book that is not out yet is held `unreleased`. Otherwise the sources are asked
 * and the pick of the series queue's rule is downloaded; no sure pick holds the work `empty_search`. `stillSearching`
 * is asked before a download starts: a search dropped meanwhile downloads nothing.
 */
export async function runTitleAudioSearch(
  job: Pick<TitleSearchJob, "userId" | "workId">,
  run: { acquire: Acquire; audioDeps: SeriesAudioSearchDeps; stillSearching: () => boolean },
): Promise<void> {
  const { userId, workId } = job;
  if (workHasPlayableAudio(workId)) {
    trackWorkMediaState(userId, workId);
    return;
  }
  const work = sqlite.prepare("SELECT title, author FROM works WHERE id=?").get(workId) as { title: string; author: string } | undefined;
  if (!work) throw new Error("This book could not be found.");
  const cover = (sqlite.prepare("SELECT cover FROM audio_editions WHERE work_id=? ORDER BY rowid LIMIT 1").pluck().get(workId) as string | undefined) || undefined;
  const metadata = { title: work.title, author: work.author, cover, workId, userId };
  // Joined, never started twice: the running download's own link is that download again for this user.
  const join = async () => {
    const running = runningWorkDownload(workId);
    if (running) await run.acquire(running.magnet, metadata);
    return !!running;
  };
  if (await join()) return;
  const facts = await titleAudioFacts(workId);
  if (facts.unreleased) {
    setWorkMediaHold(userId, workId, "unreleased");
    return;
  }
  const link = workLink(workId);
  const book: TitleBook = { title: work.title, author: work.author, position: workSeriesPosition(workId, work.title) ?? link?.series?.sort ?? null };
  const candidates = await searchTitleAudioCandidates(book, run.audioDeps);
  if (!run.stillSearching()) return;
  await acquireAutoPick(
    userId,
    {
      ...metadata,
      expected: facts.expected,
      pickLanguage: languageCode(facts.language),
      bookId: facts.bookId,
      ownTitles: [work.title, ...(link?.series?.name ? [link.series.name] : [])],
    },
    candidates,
    // A download that started while the sources were asked (the user's own Get) is joined instead of the pick.
    async (magnet, picked) => ((await join()) ? null : run.acquire(magnet, picked)),
    run.audioDeps,
    run.stillSearching,
  );
}
