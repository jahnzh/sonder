// Add to library's searches for a book added on its own (#965, spec #964 part A): one for its audiobook, one for its
// ebook, per user and work, in `work_search_jobs`. The series queue's loop (`server/series-acquisition.ts`) works
// through them with the series searches: one search at a time, in one order (`server/search-queue.ts`), with the
// same retries and the same pause. This file holds what is these searches' own and imports nothing of that loop:
//
// - which searches an add queues (`workSearchKinds`) and their rows;
// - when a release is the book's (`releaseIsBook`: surely, only with evidence of its edition, or not), the facts of the
//   book's catalogue entry that the pick needs (`workAudioFacts`), and the audiobook search itself
//   (`runWorkAudioSearch`), which downloads only a pick it is sure of (`acquireAutoPick`: the series queue's rule, and
//   this file's stricter one before it) and joins a download already running for the work;
// - what the Book page reads of them (`workSearchesByWork`).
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
  titleAgreement,
  titlePosition,
  workLink,
  workReleases,
  workSeriesPosition,
} from "./catalogue-links.ts";
import { languageCode, namesLanguage } from "./release-language.ts";
import {
  acquireAutoPick,
  searchAudioCandidates,
  type AcquireRelease,
  type IsBook,
  type SeriesAudioCandidate,
  type SeriesAudioExpectation,
  type SeriesAudioSearchDeps,
} from "./series-audio.ts";
import { searchQueuePlaces, type SearchJobStatus, type SearchKind } from "./search-queue.ts";
import { setWorkMediaHold, trackWorkMediaState, workHasPlayableAudio } from "./work-media-state.ts";
import { worksWithEbook, worksWithFile } from "./work-files.ts";
import type { WorkSearch } from "../src/types.ts";

export type WorkSearchKind = SearchKind;
export type WorkSearchJob = {
  id: string;
  userId: number;
  workId: string;
  kind: WorkSearchKind;
  status: SearchJobStatus;
  error: string | null;
  autoRetries: number;
  retryAt: number | null;
};

const COLUMNS = "id, user_id AS userId, work_id AS workId, kind, status, error, auto_retries AS autoRetries, retry_at AS retryAt";

// ---- The rows ----

export function workSearchJob(id: string) {
  return sqlite.prepare(`SELECT ${COLUMNS} FROM work_search_jobs WHERE id=?`).get(id) as WorkSearchJob | undefined;
}

export function workSearchOf(userId: number, workId: string, kind: WorkSearchKind) {
  return sqlite.prepare(`SELECT ${COLUMNS} FROM work_search_jobs WHERE user_id=? AND work_id=? AND kind=?`).get(userId, workId, kind) as
    | WorkSearchJob
    | undefined;
}

/**
 * The searches an add queues for the work (spec #964 part A), read from what the server holds, without a provider
 * call: the audiobook's unless the work has playable audio or is linked to Open Library only (a book with no audiobook
 * yet), the ebook's unless the work has an ebook the reader opens. A file a search of one of the user's saved series
 * looks for now (one that waits or runs) is left to that search.
 */
export function workSearchKinds(userId: number, workId: string): WorkSearchKind[] {
  const provider = sqlite.prepare("SELECT provider FROM work_catalogue_links WHERE work_id=?").pluck().get(workId) as string | undefined;
  const kinds: WorkSearchKind[] = [];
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
export function queueWorkSearch(userId: number, workId: string, kind: WorkSearchKind, now = Date.now()) {
  const existing = workSearchOf(userId, workId, kind);
  if (existing?.status === "pending" || existing?.status === "searching") return existing.id;
  if (existing) {
    sqlite
      .prepare("UPDATE work_search_jobs SET status='pending', error=NULL, auto_retries=0, retry_at=NULL, updated_at=? WHERE id=?")
      .run(now, existing.id);
    return existing.id;
  }
  const id = randomUUID();
  sqlite
    .prepare("INSERT INTO work_search_jobs(id,user_id,work_id,kind,status,error,queued_at,updated_at) VALUES(?,?,?,?,'pending',NULL,?,?)")
    .run(id, userId, workId, kind, now, now);
  return id;
}

/**
 * The user's searches for the work leave the queue (all kinds without one): at Remove from library, and when a search
 * of a saved series takes the file over. One that runs now ends without a download: its row is gone when it asks.
 */
export function dropWorkSearches(userId: number, workId: string, kind?: WorkSearchKind) {
  return sqlite
    .prepare(`DELETE FROM work_search_jobs WHERE user_id=? AND work_id=?${kind ? " AND kind=?" : ""}`)
    .run(...(kind ? [userId, workId, kind] : [userId, workId])).changes;
}

export function workSearchStillSearching(id: string) {
  return workSearchJob(id)?.status === "searching";
}

/**
 * The user's searches for `workIds` as the Book page's rows read them (`LibraryWork.searches`): the ones that wait,
 * run or failed, each waiting one with its place in the one queue. A search that is done has no line (the media state
 * and the download say the rest), nor has a failed one whose work has the file by now, by any route.
 */
export function workSearchesByWork(userId: number, workIds: readonly string[], now = Date.now()) {
  const byWork = new Map<string, { audio: WorkSearch | null; ebook: WorkSearch | null }>();
  if (!workIds.length) return byWork;
  const rows = sqlite
    .prepare(
      `SELECT ${COLUMNS} FROM work_search_jobs
       WHERE user_id=? AND status IN ('pending','searching','failed') AND work_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, JSON.stringify(workIds)) as WorkSearchJob[];
  if (!rows.length) return byWork;
  const places = searchQueuePlaces(sqlite, now);
  for (const row of rows) {
    if (row.status === "done") continue;
    if (row.status === "failed" && (row.error === "no_permission" || worksWithFile(sqlite, row.kind, [row.workId]).has(row.workId))) continue;
    const retrying = row.status === "pending" && !!row.retryAt && row.retryAt > now;
    const search: WorkSearch = {
      status: row.status,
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

/** The book a search looks for: its title and author as the work stores them, and its place in a series where known. */
export type SearchedBook = { title: string; author: string; position: number | null };
/** A release as a source lists it: its title, and its authors where the source names them. */
export type ListedRelease = { title: string; authors?: readonly string[] | null };

/** The author's names the work stores, without the words it is stored with when its source named none. */
function knownAuthors(author: string) {
  return authorNames(author).filter((name) => normaliseTitle(name) && normaliseTitle(name) !== "unknown author");
}
/** A name's last name: before the comma of "Corey, James S. A.", else its last word. */
function lastName(name: string) {
  const comma = name.indexOf(",");
  return (comma > 0 ? name.slice(0, comma) : name).trim().split(/\s+/).pop() ?? "";
}
/** A whole name, its words in any order and its initials as one word however they are written ("S. A.", "S.A.", "SA"). */
function personKey(name: string) {
  const words: string[] = [];
  let initials = "";
  for (const word of [...normaliseTitle(name.replace(/\./g, " ")).split(" "), ""]) {
    if (word.length === 1) initials += word;
    else {
      if (initials) words.push(initials);
      initials = "";
      if (word) words.push(word);
    }
  }
  return words.sort().join(" ");
}
/** One of `names` is one of the book's authors by the whole name; a last name alone is no one's. */
function namesAuthor(book: SearchedBook, names: readonly string[]) {
  const own = new Set(knownAuthors(book.author).map(personKey));
  return authorMatches(book.author, [...names]) || names.some((name) => own.has(personKey(name)));
}
const BRACKETED = /[([{][^)\]}]*[)\]}]/g;
/** "<Title> - <Author>" and "<Title> by <Author>", as a source that names no authors writes them into the title. */
const AUTHOR_TAIL = /^(.*\S)\s+(?:[-–—]|by)\s+(\S.*)$/i;

/**
 * What says a release is not a plain reading of the whole book (spec #964 decision 5), read from its whole title with
 * its brackets: a shortened or acted one, or a book about the book. A mark that is in the book's own title is none
 * ("The Companion", "Summary of a Life").
 */
const NOT_A_PLAIN_READING: readonly RegExp[] = [
  /(?<!\bun[\s-]?)\babridged\b/i,
  /dramati[sz]/i,
  /\b(?:radio|audio)\s+(?:play|drama)s?\b/i,
  /\bstudy\s+guide\b/i,
  /\bsummar(?:y|ies)\b/i,
  /\banalysis\b/i,
  /\bworkbook\b/i,
  /\bcompanion\b/i,
  /\bsampler?\b/i,
  /\bexcerpts?\b/i,
  /\bgraphic\s+novel\b/i,
];
export function isPlainReading(bookTitle: string, releaseTitle: string) {
  return !NOT_A_PLAIN_READING.some((mark) => mark.test(releaseTitle) && !mark.test(bookTitle));
}

/**
 * Whether a release is the book's (spec #964 part A, decision 5: a search downloads only a pick it is sure of, so a
 * release in doubt is rather left than taken). True: its title and its author say so. "evidence": one of the two is in
 * doubt, and the release is the book's only with evidence of the book's edition (the narrator, length or ASIN of its
 * catalogue release, `hasEditionEvidence`). False: not the book's.
 *
 * - A release that is not a plain reading (`isPlainReading`) is never the book's.
 * - The title: the book's when both whole titles agree (an author's name, a series prefix or a note off, as the
 *   catalogue matcher reads them). In doubt when one of the two has a subtitle the other lacks ("Sapiens" for "Sapiens:
 *   A Brief History of Humankind", "Dune: House Atreides" for "Dune"). Two different subtitles are another book's.
 * - A release that names a place in a series ("Book 2", "#2") is at the book's place; where the book's place is not
 *   known, the title after that series prefix is the book's ("Dune - Book 2 - Dune Messiah" is not "Dune").
 * - The author: where the release names authors (MyAnonamouse's, the one AudioBookBay's "Title - Author" names), one of
 *   them is the book's by the whole name, never by the last name alone. Where it names none, the title carries the
 *   author's last name as a word, else the author is in doubt; so is the author of a work that has none.
 * - A release with both in doubt is not the book's, and a last name in the title says nothing beside a title in doubt
 *   ("Dune: House Atreides - Brian Herbert" carries Frank Herbert's).
 */
export function releaseIsBook(book: SearchedBook, release: ListedRelease): IsBook {
  const written = [release.title, ...(release.authors ?? [])].join(" ");
  if (!isPlainReading(book.title, written)) return false;
  const names = knownAuthors(book.author);
  const named = (release.authors ?? []).flatMap((name) => knownAuthors(name.replace(BRACKETED, " ")));
  // A source that names no authors may write one behind the title: that tail is the author, not a subtitle.
  const tail = named.length ? null : release.title.match(AUTHOR_TAIL);
  const title = tail && names.length && namesAuthor(book, authorNames(tail[2].replace(BRACKETED, " "))) ? tail[1] : release.title;
  const agreement = titleAgreement(book.title, title, names);
  if (!agreement) return false;
  const own = new Set([normaliseTitle(book.title), normaliseTitle(book.title.replace(BRACKETED, " ")), normaliseTitle(searchTitle(book.title, names))]);
  const place = titlePosition(release.title);
  if (place !== null && (book.position !== null ? place !== book.position : !own.has(normaliseTitle(searchTitle(title, names))))) return false;
  if (named.length && names.length && !namesAuthor(book, named)) return false;
  const words = normaliseTitle(release.title).split(" ");
  // By the whole name: a source's own author, or the tail taken off above. By the last name: a word of the title.
  const byName = names.length > 0 && (named.length > 0 || title !== release.title);
  const byLastName = names.some((name) => words.includes(normaliseTitle(lastName(name))));
  if (agreement === "whole") return byName || byLastName ? true : "evidence";
  return byName ? "evidence" : false;
}

/** The search's queries: the title (without a series prefix, subtitle or note), and with the author's last name. */
export function workSearchQueries(book: Pick<SearchedBook, "title" | "author">): string[] {
  const names = knownAuthors(book.author);
  const title = searchTitle(book.title, names);
  const last = names.length ? lastName(names[0]) : "";
  return [...new Set([title, last ? `${title} ${last}` : null].filter((query): query is string => !!query?.trim()).map((query) => query.trim()))];
}

/** The sources' releases of the book: MyAnonamouse (when usable), AudioBookBay and Prowlarr, asked as `workSearchQueries` says. */
export function searchWorkAudioCandidates(book: SearchedBook, deps: SeriesAudioSearchDeps): Promise<SeriesAudioCandidate[]> {
  return searchAudioCandidates(
    workSearchQueries(book),
    {
      mam: (result) => releaseIsBook(book, { title: result.title, authors: result.authors }),
      titled: (release) => releaseIsBook(book, { title: release.title, authors: release.author ? [release.author] : null }),
    },
    deps,
  );
}

// ---- The book on the catalogue ----

export type WorkAudioFacts = {
  /** The work's AudiobookDB book: an ASIN in a release's title is checked against it. */
  bookId: string | null;
  /** Every release date the book's entry names lies in the future. */
  unreleased: boolean;
  /** The narrators and the length of the book's releases in its language. */
  expected: SeriesAudioExpectation;
  /** The language the catalogue names for the book ("en" when English is one of them); null when it names none. */
  language: string | null;
};

/** The one language of several the catalogue names: English when it is one of them, else the first. */
const bookLanguage = (languages: readonly (string | null)[]) => {
  const named = languages.filter((language): language is string => !!language);
  return named.some(isEnglish) ? "en" : (named[0] ?? null);
};

/**
 * What the pick needs of the work's AudiobookDB book (background priority, cached a week): whether it is out yet, its
 * language (the book's own, else its releases'), and the narrators of its releases in that language with the length
 * of the first unabridged one that names a length. A work with no AudiobookDB link, or one whose entry AudiobookDB no
 * longer has, has none of these: only a release whose source names English can then be picked, and one whose title
 * and author leave no doubt.
 */
export async function workAudioFacts(workId: string): Promise<WorkAudioFacts> {
  const none: WorkAudioFacts = { bookId: null, unreleased: false, expected: { narrators: [], lengthMs: null }, language: null };
  const link = workLink(workId);
  if (link?.provider !== "audiobookdb") return none;
  try {
    const book = await audiobookDbBook(link.id, { priority: "background" });
    const dates = await audiobookDbReleaseDates(link.id, { priority: "background" });
    if (dates.length && dates.every((date) => releasedLater(date))) return { ...none, bookId: link.id, unreleased: true, language: bookLanguage(book.languages) };
    const releases = await workReleases(workId, "background");
    const language = bookLanguage(book.languages.length ? book.languages : releases.map((release) => release.language));
    const own = releases.filter((release) => (!language || language === "en" ? englishRelease(release) : namesLanguage(release.language, languageCode(language))));
    const timed = own.find((release) => release.abridged !== true && release.lengthMs !== null) ?? own.find((release) => release.lengthMs !== null);
    return {
      bookId: link.id,
      unreleased: false,
      expected: { narrators: [...new Set(own.flatMap((release) => release.narrators))], lengthMs: timed?.lengthMs ?? null },
      language,
    };
  } catch (error) {
    if (error instanceof CatalogueError && error.kind === "not_found") return { ...none, bookId: link.id };
    throw error;
  }
}

// ---- The audiobook search ----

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
 * The audiobook search of a book added on its own (spec #964 part A), for the user who added the book. A work with playable audio has
 * nothing to search; a download already on its way for the work is joined through the acquisition path
 * (its own link: no second download); a book that is not out yet is held `unreleased`. Otherwise the sources are asked
 * and the pick the rule is sure of is downloaded; no sure pick holds the work `empty_search`. `stillSearching`
 * is asked before a download starts: a search dropped meanwhile downloads nothing.
 */
export async function runWorkAudioSearch(
  job: Pick<WorkSearchJob, "userId" | "workId">,
  run: { acquire: AcquireRelease; audioDeps: SeriesAudioSearchDeps; stillSearching: () => boolean },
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
  const facts = await workAudioFacts(workId);
  if (facts.unreleased) {
    setWorkMediaHold(userId, workId, "unreleased");
    return;
  }
  const link = workLink(workId);
  const book: SearchedBook = { title: work.title, author: work.author, position: workSeriesPosition(workId, work.title) ?? link?.series?.sort ?? null };
  const candidates = await searchWorkAudioCandidates(book, run.audioDeps);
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
