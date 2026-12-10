// Add to library's searches for a book added on its own (#965, spec #964 part A): one for its audiobook, one for its
// ebook, per user and work, in `work_search_jobs`. The series queue's loop (`server/series-acquisition.ts`) works
// through them with the series searches: one search at a time, in one order (`server/search-queue.ts`), with the
// same retries and the same pause. This file holds what is these searches' own and imports nothing of that loop:
//
// - which searches an add queues (`workSearchKinds`) and their rows;
// - when a release is the book's (`releaseIsBook`: surely, with evidence of its edition, with strong evidence, or not),
//   the facts of the book's catalogue entry that the pick needs (`workAudioFacts`), and the audiobook search itself
//   (`runWorkAudioSearch`), which downloads only a pick it is sure of (`acquireAutoPick`: the series queue's rule, and
//   this file's stricter one before it) and joins a download already running for the work;
// - what the Book page reads of them (`workSearchesByWork`): the account's own, and, for a work in its library, another
//   account's search that waits or runs (one library for every account, #968).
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
  titlePosition,
  workLink,
  workReleases,
  workSeriesPosition,
} from "./catalogue-links.ts";
import { languageCode, languageDisplayName, namesLanguage, titleLanguages } from "./release-language.ts";
import {
  acquireAutoPick,
  COMPILATION_TITLE,
  EPISODIC_TITLE,
  searchAudioCandidates,
  type AcquireRelease,
  type BookVerdict,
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
 * The searches for `workIds` as the Book page's rows read them (`LibraryWork.searches`): the user's own that wait, run
 * or failed, each waiting one with its place in the one queue. A search that is done has no line (the media state and
 * the download say the rest), nor has a failed one whose work has the file by now, by any route. `reasonFor` is what
 * the account reads of a search's stored error (`searchErrorFor` in the loop's file: the text as stored for the
 * administrator, a plain line or none for anyone else).
 *
 * For a work in the user's library, another account's search that waits or runs shows too (one library for every
 * account, #968; spec #964 part C), marked `shared`, where the user has no search of that file waiting or running
 * itself: that it runs or waits, its place in the queue and when it tries again, never its stored error. It stands
 * before the user's own failed search, whose Retry would start the same search a second time. Another account's failed
 * search, and its search for a work the user does not have, read as none.
 */
export function workSearchesByWork(userId: number, workIds: readonly string[], reasonFor: (error: string | null) => string | null, now = Date.now()) {
  const byWork = new Map<string, { audio: WorkSearch | null; ebook: WorkSearch | null }>();
  if (!workIds.length) return byWork;
  const ids = JSON.stringify(workIds);
  const rows = sqlite
    .prepare(
      `SELECT ${COLUMNS} FROM work_search_jobs
       WHERE user_id=? AND status IN ('pending','searching','failed') AND work_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, ids) as WorkSearchJob[];
  const others = sqlite
    .prepare(
      `SELECT ${COLUMNS} FROM work_search_jobs
       WHERE user_id<>? AND status IN ('pending','searching') AND work_id IN (SELECT value FROM json_each(?))
         AND EXISTS(SELECT 1 FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=? AND e.work_id=work_search_jobs.work_id)
       ORDER BY status='searching' DESC, queued_at, rowid`,
    )
    .all(userId, ids, userId) as WorkSearchJob[];
  if (!rows.length && !others.length) return byWork;
  const places = searchQueuePlaces(sqlite, now);
  const set = (row: WorkSearchJob, search: WorkSearch) => byWork.set(row.workId, { audio: null, ebook: null, ...byWork.get(row.workId), [row.kind]: search });
  const waitsToRetry = (row: WorkSearchJob) => row.status === "pending" && !!row.retryAt && row.retryAt > now;
  for (const row of rows) {
    if (row.status === "done") continue;
    if (row.status === "failed" && (row.error === "no_permission" || worksWithFile(sqlite, row.kind, [row.workId]).has(row.workId))) continue;
    const retrying = waitsToRetry(row);
    set(row, {
      status: row.status,
      place: places.get(row.id) ?? null,
      retrying,
      retryAt: retrying ? row.retryAt : null,
      reason: row.status === "failed" || retrying ? reasonFor(row.error) : null,
    });
  }
  const shown = new Set<string>();
  for (const row of others) {
    const key = `${row.workId}\n${row.kind}`;
    const own = byWork.get(row.workId)?.[row.kind];
    if (shown.has(key) || (own && own.status !== "failed")) continue;
    shown.add(key);
    const retrying = waitsToRetry(row);
    set(row, { status: row.status as "pending" | "searching", place: places.get(row.id) ?? null, retrying, retryAt: retrying ? row.retryAt : null, reason: null, shared: true });
  }
  return byWork;
}

// ---- When a release is the book's (pure) ----

/**
 * The book a search looks for: its title and author as the work stores them, its series and place in it where known,
 * and the subtitle its catalogue entry names (a work stores the main title only).
 */
export type SearchedBook = { title: string; author: string; position: number | null; series?: string | null; subtitle?: string | null };
/** A release as a source lists it: its title, and its authors where the source names them. */
export type ListedRelease = { title: string; authors?: readonly string[] | null };

const wordsOf = (text: string) => normaliseTitle(text).split(" ").filter(Boolean);
/** The author's names the work stores, without the words it is stored with when its source named none. */
function knownAuthors(author: string) {
  return authorNames(author).filter((name) => normaliseTitle(name) && normaliseTitle(name) !== "unknown author");
}
/** A name's last name: before the comma of "Corey, James S. A.", else its last word. */
function lastName(name: string) {
  const comma = name.indexOf(",");
  return (comma > 0 ? name.slice(0, comma) : name).trim().split(/\s+/).pop() ?? "";
}
/**
 * A whole name, its words in any order and its initials as one word however they are written ("S. A.", "S.A.", "SA").
 * An initial is one letter, or two or three capitals written as one word: "Al Smith" is not "A. L. Smith".
 */
function personKey(name: string) {
  const keys: string[] = [];
  let initials = "";
  for (const written of [...name.replace(/\./g, " ").split(/\s+/), ""]) {
    const letters = written.replace(/[^\p{L}]/gu, "");
    if (letters.length === 1 || (letters.length > 1 && letters.length <= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase())) {
      initials += normaliseTitle(letters);
      continue;
    }
    if (initials) keys.push(`.${initials}`);
    initials = "";
    keys.push(...wordsOf(written));
  }
  return keys.sort().join(" ");
}
/** One of `names` is one of the book's authors by the whole name; a last name alone is no one's. */
function namesAuthor(book: SearchedBook, names: readonly string[]) {
  const own = new Set(knownAuthors(book.author).map(personKey));
  return authorMatches(book.author, [...names]) || names.some((name) => own.has(personKey(name)));
}

/**
 * What says a release is not the whole book and nothing else, read from its whole title, brackets and tails included:
 * a shortened or reworked edition, an acted one, a book about the book, a part of it, or a set. A mark that is in the
 * book's own title is none ("The Companion", "The Complete Sherlock Holmes", "Henry IV, Part 1").
 */
const NOT_THE_BOOK_ALONE: readonly RegExp[] = [
  // Shortened or reworked.
  /(?<!\bun[\s-]?)\babridged\b/i,
  /\babr\b/i,
  /\babridge?ments?\b/i,
  /\bcondensed\b/i,
  /\bretold\b/i,
  /\byoung\s+readers?\b/i,
  /\badapted\s+(?:for|by|from)\b/i,
  /\badaptation\b/i,
  // Acted.
  /dramati[sz]/i,
  /\b(?:radio|audio)\s+(?:play|drama|theat(?:re|er))s?\b/i,
  /\bbbc\s+radio\b/i,
  /\bgraphic\s*audio\b/i,
  EPISODIC_TITLE,
  // A book about the book, or a taste of it.
  /\bstudy\s+guide\b/i,
  /\bsummar(?:y|ies)\b/i,
  /\banalysis\b/i,
  /\bworkbook\b/i,
  /\bcompanion\b/i,
  /\bbook\s+review\b/i,
  /\bblinkist\b/i,
  /\b(?:cliffs?|spark)\s*notes\b/i,
  /\bsampler?\b/i,
  /\bexcerpts?\b/i,
  /\bpreview\b/i,
  /\bgraphic\s+novel\b/i,
  // A part of the book.
  /\bpart\s*(?:\d+|one|two|three|four|five|six|[ivx]+)\b/i,
  /\b\d+\s*of\s*\d+\b/i,
  /\b(?:dis[ck]|cd)\s*\d+\b/i,
  /\b\d+[\s-]*parts?\b/i,
  /\bchapters?\b/i,
  // More than the book.
  /\btrilog(?:y|ie)\b/i,
  /\b(?:duology|quartet|tetralogy)\b/i,
  /\bbooks?\s*\d+\s*(?:[-–,&]|to|and)\s*\d+/i,
  /(?<![\d-])\d{1,2}[-–]\d{1,2}(?![\d-])/,
  /\b(?:19|20)\d\d\s*[-–]\s*(?:19|20)\d\d\b/,
  /\bint[eé]grale?\b/i,
  COMPILATION_TITLE,
];
export function isBookAlone(bookTitle: string, releaseTitle: string) {
  return !NOT_THE_BOOK_ALONE.some((mark) => mark.test(releaseTitle) && !mark.test(bookTitle));
}

// The notes of a release title that say nothing about which book it is.
/** A bitrate, a sample rate or a size: "64 kbps", "64k", "400 MBs", "44.1 kHz". */
const TECHNICAL = /\b\d+(?:\.\d+)?\s*(?:kbps|kbit\/s|kb\/s|kbit|kb|k|mbs?|gbs?|mib|gib|khz|hz|bit)\b/gi;
/** Words no title is made of: a note wherever they stand. */
const FORMAT_WORDS = new Set(["audiobook", "audiobooks", "abook", "unabridged", "mp3", "m4b", "m4a", "mp4", "aac", "aax", "flac", "ogg", "opus", "vbr", "cbr", "kbps"]);
/** Notes that are words of titles too, with a year and a language: a note in brackets or in a part of nothing else. */
const LOOSE_WORDS = new Set(["audible", "retail", "stereo", "mono"]);
const YEAR = /^(?:19|20)\d\d$/;
const ASIN = /^b0[0-9a-z]{8}$/;
const READ_BY = /\b(?:read|narrated|performed)\s+by\b/i;
/** A place in a series as a title writes it: "Book 2", "Bk. 2", "#2". */
const PLACE = String.raw`(?:book|bk\.?|#)\s*#?\s*(\d+(?:\.\d+)?)`;
/** Every place a title names, "Vol. 2" too: one that is not the book's is another book. */
const PLACES = /\b(?:book|bk|vol|volume)\b\.?\s*#?\s*(\d+(?:\.\d+)?)|#\s*(\d+(?:\.\d+)?)/gi;
const PLACE_NOTE = new RegExp(String.raw`^(?:(.*?)[\s,:–—-]+)?${PLACE}$`, "i");
const PLACE_IN_PART = new RegExp(String.raw`^(?:(.*?)[\s,]+)?${PLACE}(?:\s+of\s+(\S.*))?$`, "i");
const BRACKET = /[([{]([^)\]}]*)(?:[)\]}]|$)/g;
const BRACKETED = /[([{][^)\]}]*[)\]}]/g;
/** What parts a title: a dash, bar or slash with spaces around it, a colon or a semicolon. */
const PART_SEPARATOR = /\s[-–—|/]+(?=\s)|[:;](?=\s)/;
/** A subtitle that says nothing about which book it is. */
const EMPTY_SUBTITLES = new Set(["a novel", "a memoir", "a novella"]);
/** A series' name without the words it is written with or without ("The Dune Chronicles", "Dune"). */
const seriesKey = (name: string) => wordsOf(name).filter((word) => !["the", "series", "saga", "cycle", "chronicles"].includes(word)).join(" ");
/** The words a subtitle says nothing with, or names a series with: "A Novel", "A Dungeon Crawler Carl Novel", "The Expanse Series". */
const SUBTITLE_FILLERS = new Set(["a", "an", "the", "of", "novel", "novella", "memoir", "book", "story", "series", "saga", "cycle", "chronicles"]);
const withoutFillers = (text: string) => wordsOf(text).filter((word) => !SUBTITLE_FILLERS.has(word)).join(" ");
/** A place written in words, which `PLACES` does not read: "Book One", "Volume II". */
const PLACE_IN_WORDS = /\b(?:book|bk|vol|volume)\b\.?\s*(?:one|two|three|four|five|six|seven|eight|nine|ten|[ivx]+)\b/i;
/** A language by its name of four letters or more, or "eng": shorter codes are words and names too ("Dan", "it"). */
const isLanguageName = (word: string) => {
  const code = word === "eng" || word.length > 3 ? languageCode(word) : null;
  return !!code && languageDisplayName(code) !== code;
};

type TitleContext = {
  book: SearchedBook;
  /** The book's authors by name. */
  names: string[];
  /** The words of the book's own title: none of them is a note. */
  ownWords: Set<string>;
  /** The book's series by name (`seriesKey`). */
  series: Set<string>;
  /** What a bracketed place may be written after: the series, and the book's own title or main title. */
  ownNames: Set<string>;
};
type TitleReading = {
  /** The title's parts outside brackets (folded), notes and author off; several where a head may be the book's series. */
  forms: string[][];
  /** The author's whole name stands as a part of its own, or after "by". */
  author: boolean;
  /** Something is left over that is no such note: bracket content, or a place the book's own cannot be checked against. */
  leftOver: boolean;
};

/**
 * A word of a release title that says nothing about which book it is. `loose` lets the notes count that are words of
 * titles too (a year, a language's name, "stereo"): beside a title they may be the title's ("Blade Runner 2049", "The
 * English Patient"). A language's code is a note only as a tag in brackets ("[EN]", "[FRA]").
 */
function isNote(word: string, context: TitleContext, where: { bracket: boolean; loose: boolean }) {
  if (context.ownWords.has(word)) return false;
  if (FORMAT_WORDS.has(word) || ASIN.test(word)) return true;
  if (where.loose && (YEAR.test(word) || LOOSE_WORDS.has(word) || isLanguageName(word))) return true;
  return where.bracket && titleLanguages(`[${word}]`, { strict: true }).length > 0;
}

/**
 * The subtitle the catalogue names for the book, where it says which book it is and the work's title lacks it. One
 * that says nothing is none: "A Novel", a place in a series ("Dungeon Crawler Carl, Book 1", "Book 2 of The Expanse"),
 * or the series' name or the book's own title again ("A Dungeon Crawler Carl Novel").
 */
function ownSubtitle(book: SearchedBook) {
  const subtitle = book.subtitle?.trim();
  if (!subtitle || subtitle.match(PLACES) || PLACE_IN_WORDS.test(subtitle)) return null;
  const key = withoutFillers(subtitle);
  if (!key || key === withoutFillers(book.title) || (book.series && key === withoutFillers(book.series))) return null;
  return ` ${wordsOf(book.title).join(" ")}`.endsWith(` ${wordsOf(subtitle).join(" ")}`) ? null : subtitle;
}

/** Whether a bracket's content says nothing about which book it is. */
function bracketSaysNothing(content: string, context: TitleContext) {
  if (!normaliseTitle(content) || READ_BY.test(content) || /^\s*narrat(?:or|ed)s?\b/i.test(content)) return true;
  // The book's own series with a place (the place itself is checked for the whole title).
  const place = content.trim().match(PLACE_NOTE);
  if (place) return !normaliseTitle(place[1] ?? "") || context.ownNames.has(seriesKey(place[1]));
  return content.split(/[,;|]|\s[-–—]\s/).every((part) => {
    const words = wordsOf(part);
    return words.every((word) => isNote(word, context, { bracket: true, loose: true })) || (context.names.length > 0 && namesAuthor(context.book, authorNames(part.trim())));
  });
}

/**
 * A title as its parts, with what says nothing about which book it is taken off: the author's whole name (a part of
 * its own, with nothing but notes beside it, or after "by"), the notes (a year, a format, bitrate or size, "audiobook", "unabridged", a language, an
 * ASIN, "read by <name>"), a subtitle such as "A Novel", and the book's own place in its series with that series' name.
 * Bracket content is read like the rest. Null when the title names a place that is not the book's.
 */
function readTitle(title: string, context: TitleContext): TitleReading | null {
  const { book } = context;
  let leftOver = false;
  let author = false;
  for (const match of title.matchAll(PLACES)) {
    if (book.position === null) leftOver = true;
    else if (Number(match[1] ?? match[2]) !== book.position) return null;
  }
  const text = title.replace(TECHNICAL, " ").replace(/\baudio[\s-]+books?\b/gi, "audiobook").replace(/\bun[\s-]abridged\b/gi, "unabridged");
  const outside = text.replace(BRACKET, (_whole, content: string) => {
    if (!bracketSaysNothing(content, context)) leftOver = true;
    return " ";
  });
  let forms: string[][] = [[]];
  const push = (...ways: (string | null)[]) => {
    forms = forms.flatMap((form) => [...new Set(ways)].map((way) => (way ? [...form, way] : form)));
  };
  for (const part of ` ${outside.replace(/\s+/g, " ")} `.split(PART_SEPARATOR)) {
    const spoken = READ_BY.test(book.title) ? part : part.replace(new RegExp(`${READ_BY.source}.*$`, "i"), " ");
    const kept = spoken.split(/\s+/).filter((word) => word && !wordsOf(word).every((key) => isNote(key, context, { bracket: false, loose: false })));
    // A part of nothing but notes ("- 2021 -", "- English -") says nothing.
    const onlyNotes = kept.every((word) => wordsOf(word).every((key) => isNote(key, context, { bracket: false, loose: true })));
    let rest = (onlyNotes ? "" : kept.join(" ")).replace(/^by\s+/i, "");
    if (!normaliseTitle(rest)) continue;
    // The author's whole name, alone or with nothing but notes beside it ("Mark Fisher, 2009").
    const name = kept.filter((word) => !wordsOf(word).every((key) => isNote(key, context, { bracket: false, loose: true }))).join(" ");
    if (context.names.length && [rest, name.replace(/^by\s+/i, "").replace(/[\s,;]+$/, "")].some((text) => namesAuthor(book, authorNames(text)))) {
      author = true;
      continue;
    }
    const by = rest.match(/^(.*\S)\s+by\s+(\S.*)$/i);
    if (by && context.names.length && namesAuthor(book, authorNames(by[2]))) {
      author = true;
      rest = by[1];
    }
    // A number alone ("01") is a place: the book's own says nothing, any other is not the book's.
    if (/^\d{1,3}(?:\.\d+)?$/.test(rest.trim()) && !context.ownWords.has(rest.trim())) {
      if (book.position === null || Number(rest) !== book.position) return null;
      continue;
    }
    const placed = rest.trim().match(PLACE_IN_PART);
    if (placed) {
      // "<Series>, Book 1" says nothing; "<Title>, Book 1" and "<Title>, Book 1 of <Series>" are the title.
      const head = normaliseTitle(placed[1] ?? "");
      if (placed[3] && !context.series.has(seriesKey(placed[3]))) leftOver = true;
      if (!head) continue;
      push(head, context.series.has(seriesKey(head)) ? null : head);
      continue;
    }
    const numbered = rest.trim().match(/^(.*\S)\s+(\d{1,3})$/);
    if (numbered && book.position !== null && Number(numbered[2]) === book.position && context.series.has(seriesKey(numbered[1]))) continue;
    const key = normaliseTitle(rest);
    if (EMPTY_SUBTITLES.has(key) && forms.some((form) => form.length)) continue;
    push(key);
  }
  return { forms, author, leftOver };
}

/**
 * Whether a release is the book's by its title and its author (spec #964 part A, decision 5: a search downloads only a
 * pick it is sure of, so a release in doubt is rather left than taken), and what the pick then asks of it besides
 * (`mayBePicked` in `server/series-audio.ts`). A wrong rejection only leaves the book "Not added".
 *
 * Never, whatever else agrees:
 * - a release that is not the whole book alone (`isBookAlone`, read from the whole title, brackets and tails included):
 *   a part ("Part 2", "2 of 2", "Disc 1", "6-Part"), a set ("Trilogy", "Books 1-3", "1-3", "Collection", "Complete"),
 *   a shortened or reworked edition ("Abridged", "Abr.", "Condensed", "Retold", "Young Readers", "Adapted for"), an
 *   acted one ("Dramatized", "Radio Theatre", "BBC Radio", "GraphicAudio", "Full Cast") or a book about the book
 *   ("Summary", "Study Guide"). A mark that is in the book's own title is none;
 * - another title: two different subtitles, or a subtitle of the release's own that the book lacks, unless it says
 *   nothing ("A Novel", "A Memoir", "A Novella"). "The Hunger Games: Catching Fire" and "The Hunger Games: Special
 *   Edition" are never "The Hunger Games", "Dune: House Atreides" never "Dune";
 * - a place in a series that is not the book's ("Book 2", "#2", "Vol. 2", a number alone);
 * - an author the release names who is not the book's by the whole name. A last name alone is no one's.
 *
 * The title is sure when the whole titles agree and nothing is left over: with the author's whole name, the notes
 * that say nothing about which book it is (a year, a format, bitrate or size, "audiobook", "unabridged", a language,
 * an ASIN, "read by <name>") and the book's own series with the book's own place taken off, what remains is exactly
 * the book's title, or that title with the subtitle its catalogue entry names (#976: a work stores the main title
 * only), however the release parts the two ("Capitalist Realism: Is There No Alternative?", "We Have Been Harmonized
 * Life in China's Surveillance State"). A catalogue subtitle that says nothing about which book it is adds nothing
 * (`ownSubtitle`: "A Novel", "Dungeon Crawler Carl, Book 1"), and any other subtitle stays another title. Bracket
 * content is read like any other text, never dropped: one that is no such note leaves the title in doubt ("(Jim
 * Dale)", "(Catching Fire)", "(Movie Tie-in)", "(New Edition)"), and so does a place the book's own is not known to
 * compare with. The title is also in doubt when the release is the main title of a work's title without that
 * title's subtitle ("Sapiens" for "Sapiens: A Brief History of Humankind", "Mistborn" for "Mistborn: The Well of
 * Ascension").
 *
 * The author is sure when the source names the book's author (MyAnonamouse's, the one AudioBookBay's "Title - Author"
 * names), or the title does as a part of its own ("Frank Herbert - Dune", "Dune - Frank Herbert", with nothing but
 * notes beside the name: "Dune - Frank Herbert, 2019") or after "by", by the whole name. Otherwise it is weak: a
 * release that names none, or names it in brackets only, and every release for a work with no author. A last name
 * alone counts for nothing, wherever it stands.
 *
 * - Title sure, author sure: "sure", the pick asks nothing more.
 * - Title sure, author weak: "evidence" of the book's edition (its narrator, length or own ASIN).
 * - Title in doubt, author sure: "strong" evidence, the length within the tolerance or the book's own ASIN.
 * - Title in doubt, author weak: not the book's.
 */
export function releaseIsBook(book: SearchedBook, release: ListedRelease): BookVerdict | false {
  if (!isBookAlone(book.title, [release.title, ...(release.authors ?? [])].join(" "))) return false;
  const names = knownAuthors(book.author);
  const named = (release.authors ?? []).flatMap((name) => knownAuthors(name.replace(BRACKETED, " ")));
  if (named.length && names.length && !namesAuthor(book, named)) return false;
  const place = titlePosition(release.title);
  if (place !== null && book.position !== null && place !== book.position) return false;

  const context: TitleContext = { book, names, ownWords: new Set(wordsOf(book.title)), series: new Set(book.series ? [seriesKey(book.series)] : []), ownNames: new Set() };
  context.series.delete("");
  // The book's own title is read as a release's is: its author in front, its notes and its own place say nothing.
  const own = readTitle(book.title, context)?.forms.filter((form) => form.length) ?? [];
  if (!own.length) own.push([normaliseTitle(book.title)]);
  context.ownNames = new Set([...context.series, ...own.flatMap((form) => [seriesKey(form.join(" ")), seriesKey(form[0])])]);
  // The title with the catalogue's subtitle is the book's whole title too, read as a release's is.
  const subtitle = ownSubtitle(book);
  const subtitled = subtitle ? (readTitle(`${book.title}: ${subtitle}`, context)?.forms ?? []) : [];
  const wholeTitles = new Set([...own, ...subtitled].map((form) => form.join(" ")).filter(Boolean));
  const reading = readTitle(release.title, context);
  if (!reading) return false;
  const titles = reading.forms.map((form) => form.join(" ")).filter(Boolean);
  const whole = titles.some((title) => wholeTitles.has(title));
  const main = titles.some((title) => own.some((form) => form.length > 1 && form[0] === title));
  if (!whole && !main) return false;
  const sureTitle = whole && !reading.leftOver;
  const sureAuthor = names.length > 0 && (named.length > 0 || reading.author);
  if (sureTitle) return sureAuthor ? "sure" : "evidence";
  return sureAuthor ? "strong" : false;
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
  /** The book's (first) series and its place in it, as its entry names them. */
  series: { name: string; position: number | null } | null;
  /** The subtitle its entry names: a work stores the main title only. */
  subtitle: string | null;
};

/** The one language of several the catalogue names: English when it is one of them, else the first. */
const bookLanguage = (languages: readonly (string | null)[]) => {
  const named = languages.filter((language): language is string => !!language);
  return named.some(isEnglish) ? "en" : (named[0] ?? null);
};

/**
 * What the pick needs of the work's AudiobookDB book (background priority, cached a week): whether it is out yet, its
 * language (the book's own, else its releases'), the narrators of its releases in that language with the length of
 * the first unabridged one that names a length, its series with its place, and its subtitle. A work with no
 * AudiobookDB link, or one whose entry AudiobookDB no longer has, has none of these: only a release whose source names English can then be picked, and one whose title
 * and author leave no doubt.
 */
export async function workAudioFacts(workId: string): Promise<WorkAudioFacts> {
  const none: WorkAudioFacts = { bookId: null, unreleased: false, expected: { narrators: [], lengthMs: null }, language: null, series: null, subtitle: null };
  const link = workLink(workId);
  if (link?.provider !== "audiobookdb") return none;
  try {
    const book = await audiobookDbBook(link.id, { priority: "background" });
    const dates = await audiobookDbReleaseDates(link.id, { priority: "background" });
    const series = book.series[0] ? { name: book.series[0].name, position: book.series[0].sort } : null;
    const subtitle = book.subtitle ?? null;
    if (dates.length && dates.every((date) => releasedLater(date))) return { ...none, bookId: link.id, unreleased: true, language: bookLanguage(book.languages), series, subtitle };
    const releases = await workReleases(workId, "background");
    const language = bookLanguage(book.languages.length ? book.languages : releases.map((release) => release.language));
    const own = releases.filter((release) => (!language || language === "en" ? englishRelease(release) : namesLanguage(release.language, languageCode(language))));
    const timed = own.find((release) => release.abridged !== true && release.lengthMs !== null) ?? own.find((release) => release.lengthMs !== null);
    return {
      bookId: link.id,
      unreleased: false,
      expected: { narrators: [...new Set(own.flatMap((release) => release.narrators))], lengthMs: timed?.lengthMs ?? null },
      language,
      series,
      subtitle,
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
  // The book's series and its place: as the work's link or a saved series has them, else as its catalogue entry names them.
  const series = link?.series?.name ?? facts.series?.name ?? null;
  const book: SearchedBook = {
    title: work.title,
    author: work.author,
    position: workSeriesPosition(workId, work.title) ?? link?.series?.sort ?? facts.series?.position ?? null,
    series,
    subtitle: facts.subtitle,
  };
  const candidates = await searchWorkAudioCandidates(book, run.audioDeps);
  if (!run.stillSearching()) return;
  await acquireAutoPick(
    userId,
    {
      ...metadata,
      expected: facts.expected,
      pickLanguage: languageCode(facts.language),
      bookId: facts.bookId,
      ownTitles: [work.title, ...(series ? [series] : [])],
    },
    candidates,
    // A download that started while the sources were asked (the user's own Get) is joined instead of the pick.
    async (magnet, picked) => ((await join()) ? null : run.acquire(magnet, picked)),
    run.audioDeps,
    run.stillSearching,
  );
}
