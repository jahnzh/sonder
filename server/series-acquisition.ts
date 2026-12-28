import { AudioSourceRest } from "./audio-source-rest.ts";
import { isHeld, isPaused } from "./activity-pause.ts";
import type { BackgroundProcess } from "./background-runner.ts";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, sqlite } from "./db.ts";
import * as s from "./schema.ts";
import { acquire as defaultAcquire } from "./acquisitions.ts";
import {
  autoAcquireSeriesVolume,
  seriesAudioLanguage,
  defaultDeps as defaultSeriesAudioDeps,
  searchVolumeAudioCandidates,
  seriesVolumeRefs,
  type SeriesAudioCandidate,
  type SeriesAudioSearchDeps,
} from "./series-audio.ts";
import {
  candidateKey,
  readSeriesChoice,
  resultFacts,
  storedCandidate,
  writeSeriesChoice,
  type SeriesCandidateFacts,
  type StoredSeriesCandidate,
} from "./series-queue-store.ts";
import {
  SEARCH_QUEUE_ORDER,
  SEARCH_QUEUE_TABLES,
  searchQueueRows,
  seriesQueueOrder,
  type SearchJobStatus,
  type SearchKind,
  type SearchQueueName,
} from "./search-queue.ts";
import {
  dropWorkSearches,
  queueWorkSearch,
  runWorkAudioSearch,
  workSearchJob,
  workSearchKinds,
  workSearchOf,
  workSearchStillSearching,
  type WorkSearchJob,
  type WorkSearchKind,
} from "./work-search.ts";
import { fetchTopKIntoEbookSet, seriesEbookSources } from "./ebook-set.ts";
import { prowlarrConfig } from "./services.ts";
import { mamUsable } from "./sources/myanonamouse.ts";
import { zlibConfigured } from "./sources/shadow-libraries.ts";
import { packServesWork, resetPackSearches, seriesPackStep } from "./series-pack-step.ts";
import { retryWorkMediaAcquisition } from "./series-membership.ts";
import {
  clearWorkMediaHold,
  getWorkMediaState,
  setWorkMediaHold,
  trackWorkMediaState,
  workHasActiveQueuedAcquisition,
  workHasPlayableAudio,
} from "./work-media-state.ts";
import { userIsAdmin, userMayGetMedia } from "./users.ts";
import { workInLibrary } from "./work-library.ts";
import { worksWithEbook, worksWithFile } from "./work-files.ts";

export const SERIES_ACQUISITION_TICK_MS = 30_000;
export const SERIES_ACQUISITION_SEARCH_STALE_MS = 120_000;
/** A search that could not reach its source goes back in the queue by itself this many times (#717)… */
export const SERIES_SOURCE_AUTO_RETRIES = 3;
/** …each time this much later than the last (5, 10, 15 min), then through the queue's own 30 s spacing. */
export const SERIES_SOURCE_RETRY_STEP_MS = 5 * 60_000;

/**
 * A failure about reaching a source (it could not be reached, did not answer, timed out), which a later try may not
 * have. Any other failure (no release found, a volume that does not match) waits for the owner's Retry.
 */
export function isSourceReachFailure(message: string | null | undefined) {
  return !!message && /could not be reached|did not answer|timed? ?out|is unavailable|is limiting requests|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up/i.test(message);
}

/** What an account that is not the administrator reads of a search whose source could not be reached. */
export const SERIES_SOURCE_UNREACHED = "A source could not be reached.";

/**
 * A series search's stored error as the account whose search it is reads it (spec #964). The administrator's is the
 * text as stored. Another account's is a plain line, as `accountAcquisition` has none of a download's error: the text
 * is a source's or the torrent client's own words, which can name an address or a command on the server. A source
 * that limits requests is named, since the line that says when the search asks again is built from it; any other
 * source out of reach is one line; any other failure has no reason, and the line says only that the search failed.
 */
export function searchErrorFor(userId: number, error: string | null): string | null {
  if (!error || userIsAdmin(userId)) return error;
  if (/^[A-Za-z' ]{1,40} is limiting requests\.?$/.test(error.trim())) return error;
  return isSourceReachFailure(error) ? SERIES_SOURCE_UNREACHED : null;
}

export type SeriesAcquisitionKind = SearchKind;
export type SeriesAcquisitionJobStatus = SearchJobStatus;

export type SeriesAcquisitionSkipReason =
  | "unreleased"
  | "has_audio"
  | "has_ebook"
  | "no_permission"
  /** The owner's Skip on the Series page (#898): no search or download for this book. */
  | "owner"
  /** The owner's Stop searching for the series (#898): the search had not started. */
  | "stopped";

export type AcquisitionStatus =
  | SeriesAcquisitionJobStatus
  | "skipped";

export type SeriesWorkAcquisitionState = {
  kind: SeriesAcquisitionKind;
  status: AcquisitionStatus;
  error: string | null;
  skipReason: SeriesAcquisitionSkipReason | null;
};

export type SeriesAcquisitionDeps = {
  acquire?: typeof defaultAcquire;
  seriesAudioDeps?: SeriesAudioSearchDeps;
  fetchEbooks?: typeof fetchTopKIntoEbookSet;
  canAcquireMedia?: (userId: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
};

let deps: SeriesAcquisitionDeps = {};
let audioRest = new AudioSourceRest();

function queueAudioDeps() {
  return audioRest.forJob(deps.seriesAudioDeps ?? defaultSeriesAudioDeps(), deps.now ?? Date.now, SERIES_SOURCE_RETRY_STEP_MS);
}

export function setSeriesAcquisitionDeps(overrides: SeriesAcquisitionDeps) {
  deps = { ...deps, ...overrides };
}

export function resetSeriesAcquisitionDeps() {
  deps = {};
  audioRest = new AudioSourceRest();
  seriesWorkAcquireInFlight.clear();
  resetPackSearches();
  // A test's own clock (`deps.now`) must not leave the next search's time behind for the next test.
  nextAcquisitionAt = 0;
}

const seriesWorkAcquireInFlight = new Set<string>();

export function seriesWorkAcquireFlightKey(userId: number, workId: string) {
  return `${userId}:${workId}`;
}

export function seriesWorkAcquireInFlightFor(userId: number, workId: string) {
  return seriesWorkAcquireInFlight.has(seriesWorkAcquireFlightKey(userId, workId));
}

/** Returns false when another acquire or manual select already holds this work. */
export function enterSeriesWorkAcquire(userId: number, workId: string) {
  const key = seriesWorkAcquireFlightKey(userId, workId);
  if (seriesWorkAcquireInFlight.has(key)) return false;
  seriesWorkAcquireInFlight.add(key);
  return true;
}

export function leaveSeriesWorkAcquire(userId: number, workId: string) {
  seriesWorkAcquireInFlight.delete(seriesWorkAcquireFlightKey(userId, workId));
}

/** Whether the series loop may start work: the environment flag and the Activity page switch both hold it. */
export function seriesAcquisitionTickerEnabled() {
  return !isHeld("series-acquisition");
}

/** The series queue follows the one rule of Get (`mayGetMedia`, spec #964): every account's own searches run. */
function canAcquireMedia(userId: number) {
  return (deps.canAcquireMedia ?? userMayGetMedia)(userId);
}

export function assertCanAcquireMedia(userId: number) {
  if (!canAcquireMedia(userId))
    throw Object.assign(
      new Error("This account cannot get a book’s files."),
      { statusCode: 403 },
    );
}

export const SERIES_ACQUISITION_CANCELLED_ERROR = "cancelled";
/** The owner skipped the book's search (#898). Stored as `failed`, as the table's four states allow; shown as skipped. */
export const SERIES_ACQUISITION_SKIPPED_ERROR = "skipped";
/** The owner stopped the series' waiting searches (#898). Stored as `failed`; shown as skipped. */
export const SERIES_ACQUISITION_STOPPED_ERROR = "stopped";
/** The outcomes the owner chose: not failures, never put back by the queue itself, and Search now undoes them. */
export const SERIES_OWNER_OUTCOMES: readonly string[] = [SERIES_ACQUISITION_SKIPPED_ERROR, SERIES_ACQUISITION_STOPPED_ERROR];

export type ManualSeriesReleaseClaim = {
  claimed: boolean;
  snapshots: {
    id: string;
    status: SeriesAcquisitionJobStatus;
    error: string | null;
  }[];
};

/** Reserve auto-acquire for this work before manual release lookup/acquire. */
export function beginManualSeriesReleaseClaim(
  userId: number,
  workId: string,
): ManualSeriesReleaseClaim {
  const snapshots = db
    .select({
      id: s.seriesAcquisitionJobs.id,
      status: s.seriesAcquisitionJobs.status,
      error: s.seriesAcquisitionJobs.error,
    })
    .from(s.seriesAcquisitionJobs)
    .where(
      and(
        eq(s.seriesAcquisitionJobs.userId, userId),
        eq(s.seriesAcquisitionJobs.workId, workId),
        eq(s.seriesAcquisitionJobs.kind, "audio"),
      ),
    )
    .all()
    .filter((row) => row.status === "pending" || row.status === "searching")
    .map((row) => ({
      id: row.id,
      status: row.status as SeriesAcquisitionJobStatus,
      error: row.error,
    }));
  if (!snapshots.length) return { claimed: false, snapshots: [] };
  const claimed = sqlite
    .prepare(
      `UPDATE series_acquisition_jobs
       SET status='failed', error=?, updated_at=?
       WHERE user_id=? AND work_id=? AND kind='audio'
         AND status IN ('pending','searching')`,
    )
    .run(
      SERIES_ACQUISITION_CANCELLED_ERROR,
      Date.now(),
      userId,
      workId,
    ).changes;
  return { claimed: claimed > 0, snapshots };
}

export function restoreManualSeriesReleaseClaim(claim: ManualSeriesReleaseClaim) {
  for (const snap of claim.snapshots) {
    db.update(s.seriesAcquisitionJobs)
      .set({
        status: snap.status,
        error: snap.error,
        updatedAt: Date.now(),
      })
      .where(eq(s.seriesAcquisitionJobs.id, snap.id))
      .run();
  }
}

export function finalizeManualSeriesReleaseClaim(
  userId: number,
  seriesId: string,
  bookId: string,
  workId: string,
) {
  setJobState(userId, seriesId, bookId, workId, "audio", "done", null);
}

/** Stop auto-acquire for this work so a manual release selection can proceed. */
export function cancelInflightSeriesAudioJobs(userId: number, workId: string) {
  return sqlite
    .prepare(
      `UPDATE series_acquisition_jobs
       SET status='failed', error=?, updated_at=?
       WHERE user_id=? AND work_id=? AND kind='audio'
         AND status IN ('pending','searching')`,
    )
    .run(SERIES_ACQUISITION_CANCELLED_ERROR, Date.now(), userId, workId).changes;
}

/** @deprecated Use beginManualSeriesReleaseClaim before lookup/acquire. */
export function claimInflightSeriesAudioJobsForManualSelect(
  userId: number,
  workId: string,
) {
  return beginManualSeriesReleaseClaim(userId, workId).claimed;
}

export function seriesAudioJobStillSearching(jobId: string) {
  const row = db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(eq(s.seriesAcquisitionJobs.id, jobId))
    .get();
  return !!row && row.status === "searching";
}

export function workHasAppropriateEbook(workId: string) {
  return worksWithEbook(sqlite, [workId]).has(workId);
}

function jobRow(
  userId: number,
  seriesId: string,
  bookId: string,
  kind: SeriesAcquisitionKind,
) {
  return db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(
      and(
        eq(s.seriesAcquisitionJobs.userId, userId),
        eq(s.seriesAcquisitionJobs.seriesId, seriesId),
        eq(s.seriesAcquisitionJobs.bookId, bookId),
        eq(s.seriesAcquisitionJobs.kind, kind),
      ),
    )
    .get();
}

function jobRowForWork(
  userId: number,
  workId: string,
  kind: SeriesAcquisitionKind,
) {
  return db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(
      and(
        eq(s.seriesAcquisitionJobs.userId, userId),
        eq(s.seriesAcquisitionJobs.workId, workId),
        eq(s.seriesAcquisitionJobs.kind, kind),
      ),
    )
    .get();
}

function upsertJob(input: {
  userId: number;
  seriesId: string;
  bookId: string;
  workId: string;
  kind: SeriesAcquisitionKind;
  status: SeriesAcquisitionJobStatus;
  error?: string | null;
}) {
  const now = Date.now();
  // Where the series' job searches for the file (it waits or runs), the file is its search's from here on (#965): the
  // search Add to library queued for it leaves the queue. A job that queues nothing (the book has the file, is not out
  // yet, was skipped, or the account may not get media) leaves the book's own search where it is.
  const takeOver = (status: string) => {
    if (status === "pending" || status === "searching") dropWorkSearches(input.userId, input.workId, input.kind);
  };
  const existing =
    jobRowForWork(input.userId, input.workId, input.kind) ??
    jobRow(input.userId, input.seriesId, input.bookId, input.kind);
  if (
    existing &&
    input.status === "pending" &&
    (existing.status === "pending" ||
      existing.status === "searching" ||
      existing.status === "done" ||
      // The owner's Skip and Stop searching (#898) hold until the owner's Search now or Resume, which set it directly.
      (existing.status === "failed" && SERIES_OWNER_OUTCOMES.includes(existing.error ?? "")))
  ) {
    takeOver(existing.status);
    return existing.id;
  }
  takeOver(input.status);
  if (existing) {
    db.update(s.seriesAcquisitionJobs)
      .set({
        seriesId: input.seriesId,
        bookId: input.bookId,
        workId: input.workId,
        status: input.status,
        error: input.error ?? null,
        updatedAt: now,
        // A search set again (a Retry, the series added again) starts with its own tries again, in the queue's order.
        autoRetries: 0,
        retryAt: null,
        frontAt: null,
        searchOnly: 0,
      })
      .where(eq(s.seriesAcquisitionJobs.id, existing.id))
      .run();
    return existing.id;
  }
  const id = randomUUID();
  db.insert(s.seriesAcquisitionJobs)
    .values({
      id,
      userId: input.userId,
      seriesId: input.seriesId,
      bookId: input.bookId,
      workId: input.workId,
      kind: input.kind,
      status: input.status,
      error: input.error ?? null,
      updatedAt: now,
      queuedAt: now,
    })
    .run();
  return id;
}

export function resetStaleSeriesAcquisitionJobs(now = Date.now()) {
  const staleBefore = now - SERIES_ACQUISITION_SEARCH_STALE_MS;
  for (const table of Object.values(SEARCH_QUEUE_TABLES))
    sqlite
      .prepare(
        `UPDATE ${table} SET status='pending', error=NULL, updated_at=?
         WHERE status='searching' AND updated_at < ?`,
      )
      .run(now, staleBefore);
}

function reviveStrandedCancelledClaims(now = Date.now()) {
  const staleBefore = now - SERIES_ACQUISITION_SEARCH_STALE_MS;
  const rows = sqlite
    .prepare(
      `SELECT id, user_id AS userId, work_id AS workId
       FROM series_acquisition_jobs
       WHERE status='failed' AND error=? AND updated_at < ?`,
    )
    .all(SERIES_ACQUISITION_CANCELLED_ERROR, staleBefore) as {
    id: string;
    userId: number;
    workId: string;
  }[];
  for (const row of rows) {
    if (seriesWorkAcquireInFlightFor(row.userId, row.workId)) continue;
    if (workHasPlayableAudio(row.workId)) continue;
    if (workHasActiveQueuedAcquisition(row.userId, row.workId)) continue;
    db.update(s.seriesAcquisitionJobs)
      .set({ status: "pending", error: null, updatedAt: now })
      .where(eq(s.seriesAcquisitionJobs.id, row.id))
      .run();
  }
}

/** Startup-only: reset stale searching rows and stranded manual-claim cancellations. */
export function resetStrandedSeriesAcquisitionClaims(now = Date.now()) {
  resetStaleSeriesAcquisitionJobs(now);
  reviveStrandedCancelledClaims(now);
}

function catalogueVolumes(seriesId: string) {
  return sqlite
    .prepare(
      `SELECT book_id AS bookId, title, position, unreleased, cover, narrators, length_ms AS lengthMs, language
       FROM series_catalogue_works WHERE series_id=? ORDER BY position IS NULL, position, book_id`,
    )
    .all(seriesId) as {
    bookId: string;
    title: string;
    position: number | null;
    unreleased: number;
    cover: string | null;
    /** The narrators and length of the book's English releases on AudiobookDB (#721), for the ranking. */
    narrators: string;
    lengthMs: number | null;
    /** The language the catalogue names for the book ("en" for an English one); null when it names none. */
    language: string | null;
  }[];
}

function parseNarrators(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value || "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
  } catch (error) {
    // A row written by hand without the list ranks as before.
    void (error as Error).message;
    return [];
  }
}

function seriesMeta(seriesId: string) {
  return sqlite
    .prepare(
      "SELECT name, author FROM series_catalogue WHERE id=? LIMIT 1",
    )
    .get(seriesId) as { name: string; author: string | null } | undefined;
}

export function enqueueSeriesAcquisition(
  userId: number,
  seriesId: string,
  works: { bookId: string; workId: string; unreleased: boolean }[],
  options: { searchAudio?: boolean; searchEbooks?: boolean },
) {
  const audio = !!options.searchAudio;
  const ebooks = !!options.searchEbooks;
  if (!audio && !ebooks) return;
  const allowed = canAcquireMedia(userId);
  for (const work of works) {
    if (audio) {
      if (!allowed) {
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "audio",
          status: "failed",
          error: "no_permission",
        });
      } else if (work.unreleased) {
        setWorkMediaHold(userId, work.workId, "unreleased");
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "audio",
          status: "done",
          error: null,
        });
      } else if (workHasPlayableAudio(work.workId)) {
        trackWorkMediaState(userId, work.workId);
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "audio",
          status: "done",
          error: "has_audio",
        });
      } else {
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "audio",
          status: "pending",
        });
      }
    }
    if (ebooks) {
      if (!allowed) {
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "ebook",
          status: "failed",
          error: "no_permission",
        });
      } else if (workHasAppropriateEbook(work.workId)) {
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "ebook",
          status: "done",
          error: "has_ebook",
        });
      } else {
        upsertJob({
          userId,
          seriesId,
          bookId: work.bookId,
          workId: work.workId,
          kind: "ebook",
          status: "pending",
        });
      }
    }
  }
  void tickSeriesAcquisition();
}

/**
 * Add to library's searches (#965, spec #964 part A): for a work that has just joined the user's library, a search for
 * its audiobook and one for its ebook wait in the queue, where the work lacks the file (`workSearchKinds`). The kind
 * the user is getting by hand (`getting`: Get on a book outside the library adds it first) queues none; the other is
 * still searched. An account that may not get media queues nothing. Answers the kinds queued. The queue starts at
 * once in the process that works through it (`kickQueue`).
 */
export function enqueueWorkSearches(userId: number, workId: string, getting?: WorkSearchKind | null): WorkSearchKind[] {
  if (!canAcquireMedia(userId)) return [];
  const kinds = workSearchKinds(userId, workId).filter((kind) => kind !== getting);
  for (const kind of kinds) queueWorkSearch(userId, workId, kind);
  if (kinds.length) kickQueue();
  return kinds;
}

/**
 * Whether this process works through the queue: true from its loop's first tick until the server closes. A process
 * that does not run the loop (the app opened without its background work, a server that is closing) only queues a
 * search at Add to library and at Retry; it starts none, and the process whose loop runs finds the search at its
 * next tick.
 */
let loopRuns = false;

/**
 * Starts the queue at once, so a search does not wait for the loop's next tick (at most 30 s away), in the process
 * that works through the queue. A paused queue starts nothing: the run reads the switch before each search or pair.
 */
function kickQueue(onQueueError: (error: unknown) => void = () => {}) {
  if (loopRuns) tickSeriesAcquisition().catch(onQueueError);
}

/**
 * A failed search of a book added on its own waits in the queue again; a hold its last audiobook search left is
 * cleared, as a series Retry does. One that has not failed is refused (409), so a page older than the row cannot
 * set a running search again; so is one the account may not make.
 */
function requeueWorkSearch(job: WorkSearchJob, onQueueError?: (error: unknown) => void) {
  if (job.status !== "failed" || job.error === "no_permission")
    throw Object.assign(new Error("This search has not failed."), { statusCode: 409 });
  if (job.kind === "audio") clearWorkMediaHold(job.userId, job.workId);
  queueWorkSearch(job.userId, job.workId, job.kind);
  kickQueue(onQueueError);
}

/** Retry on the Book page's Audiobook or Ebook row (#965): the user's failed search for the work waits in the queue again. */
export function retryWorkSearch(userId: number, workId: string, kind: WorkSearchKind) {
  assertCanAcquireMedia(userId);
  const job = workSearchOf(userId, workId, kind);
  if (!job) throw Object.assign(new Error("This search could not be found."), { statusCode: 404 });
  requeueWorkSearch(job);
}

function presentationForJob(
  kind: SeriesAcquisitionKind,
  row: typeof s.seriesAcquisitionJobs.$inferSelect | undefined,
  workUnreleased: boolean,
): SeriesWorkAcquisitionState | null {
  if (!row) return null;
  // A failed search whose work has the file by now, by any route, is skipped as if the work had it then (#717).
  if (
    row.status === "failed" &&
    row.error !== "no_permission" &&
    row.error !== SERIES_ACQUISITION_CANCELLED_ERROR &&
    !SERIES_OWNER_OUTCOMES.includes(row.error ?? "") &&
    worksWithFile(sqlite, kind, [row.workId]).has(row.workId)
  ) {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: kind === "audio" ? "has_audio" : "has_ebook",
    };
  }
  if (row.status === "failed" && row.error === "no_permission") {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: "no_permission",
    };
  }
  if (row.status === "failed" && (row.error === SERIES_ACQUISITION_SKIPPED_ERROR || row.error === SERIES_ACQUISITION_STOPPED_ERROR)) {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: row.error === SERIES_ACQUISITION_SKIPPED_ERROR ? "owner" : "stopped",
    };
  }
  if (row.status === "failed" && row.error === SERIES_ACQUISITION_CANCELLED_ERROR) {
    return {
      kind,
      status: "done",
      error: null,
      skipReason: null,
    };
  }
  if (row.status === "done" && row.error === "has_audio") {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: "has_audio",
    };
  }
  if (row.status === "done" && row.error === "has_ebook") {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: "has_ebook",
    };
  }
  if (row.status === "done" && kind === "audio" && workUnreleased) {
    return {
      kind,
      status: "skipped",
      error: null,
      skipReason: "unreleased",
    };
  }
  return {
    kind,
    status: row.status as SeriesAcquisitionJobStatus,
    error: searchErrorFor(row.userId, row.error),
    skipReason: null,
  };
}

export function seriesWorkAcquisitions(
  userId: number,
  seriesId: string,
  bookId: string,
  workId: string | null,
  unreleased: boolean,
): { audio: SeriesWorkAcquisitionState | null; ebook: SeriesWorkAcquisitionState | null } {
  if (!workId) return { audio: null, ebook: null };
  const audioRow =
    jobRowForWork(userId, workId, "audio") ??
    jobRow(userId, seriesId, bookId, "audio");
  const ebookRow =
    jobRowForWork(userId, workId, "ebook") ??
    jobRow(userId, seriesId, bookId, "ebook");
  return {
    audio: presentationForJob("audio", audioRow, unreleased),
    ebook: presentationForJob("ebook", ebookRow, unreleased),
  };
}

/**
 * The queue's order (ADR 0010): a job the owner moved to the front first, then the
 * oldest row first (`seriesQueueOrder`); a job put back by itself after a source could not be reached waits until its
 * `retry_at`. Activity's places in line read the same order.
 */
export const SERIES_QUEUE_ORDER = seriesQueueOrder();

type SeriesJob = typeof s.seriesAcquisitionJobs.$inferSelect;
/** A job of the search queue (#965): a saved series' search, or one Add to library queued for a book on its own. */
type QueueJob = { queue: "series"; job: SeriesJob } | { queue: "work"; job: WorkSearchJob };

/** Only adjacent, eligible Add to library searches of the same account and book may start together (#1050). */
function nextPendingJobs(now: number): QueueJob[] {
  const [first, second] = sqlite
    .prepare(
      `SELECT queue, id FROM (${searchQueueRows()})
       WHERE status='pending' AND (retry_at IS NULL OR retry_at <= ?)
       ORDER BY ${SEARCH_QUEUE_ORDER} LIMIT 2`,
    )
    .all(now) as { queue: SearchQueueName; id: string }[];
  if (!first) return [];
  if (first.queue === "series") {
    const job = db.select().from(s.seriesAcquisitionJobs).where(eq(s.seriesAcquisitionJobs.id, first.id)).get();
    return job ? [{ queue: "series", job }] : [];
  }
  const job = workSearchJob(first.id);
  if (!job) return [];
  const jobs: QueueJob[] = [{ queue: "work", job }];
  const other = second?.queue === "work" && workSearchJob(second.id);
  if (other && other.userId === job.userId && other.workId === job.workId && other.kind !== job.kind)
    jobs.push({ queue: "work", job: other });
  return jobs;
}

let tickQueue: Promise<void> | null = null;
let nextAcquisitionAt = 0;

/**
 * When the queue starts its next search (#898): while it works through its jobs, not before the 30 s after the last
 * one; `running` is false when no run is going (the next starts at the loop's next tick, at most 30 s away).
 */
export function seriesQueueTiming() {
  return { running: !!tickQueue, nextAt: nextAcquisitionAt };
}

export async function tickSeriesAcquisition(
  acquire: typeof defaultAcquire = deps.acquire ?? defaultAcquire,
) {
  if (tickQueue) return tickQueue;
  const run = async () => {
    resetStaleSeriesAcquisitionJobs();
    // Pause leaves the search or pair in progress to finish, whoever started the run (#965).
    const paused = () => isPaused("series-acquisition");
    while (!paused()) {
      const now = deps.now ?? Date.now;
      let pending = nextPendingJobs(now());
      if (!pending.length) break;
      const delay = Math.max(0, nextAcquisitionAt - now());
      if (delay) {
        await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delay);
        // Pause, Search now, Skip or Stop may have changed what comes next meanwhile (#898).
        if (paused()) break;
        pending = nextPendingJobs(now());
        if (!pending.length) break;
      }
      // Each job claims and settles its own row. Pace the next turn from the last completion, even on failure.
      await Promise.allSettled(pending.map((job) => processJob(job, acquire)));
      nextAcquisitionAt = now() + (deps.intervalMs ?? (process.env.NODE_ENV === "test" ? 0 : SERIES_ACQUISITION_TICK_MS));
    }
  };
  tickQueue = run().finally(() => { tickQueue = null; });
  await tickQueue;
}

/**
 * The series acquisition loop (ADR 0010). At start it frees the claims a previous process left behind; then it
 * works through the pending jobs every 30 s: the saved series' searches and those Add to library queued for a book
 * on its own (#965), in one order. Its switch and `SONDER_SKIP_SERIES_ACQUISITION` hold it.
 */
export const seriesAcquisitionLoop: BackgroundProcess = {
  id: "series-acquisition",
  intervalMs: SERIES_ACQUISITION_TICK_MS,
  runAtStart: true,
  pausedBy: "series-acquisition",
  start: resetStrandedSeriesAcquisitionClaims,
  tick: () => {
    loopRuns = true;
    return tickSeriesAcquisition();
  },
  stop: () => {
    loopRuns = false;
  },
};

function seriesJobStillActive(jobId: string) {
  return !!db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(eq(s.seriesAcquisitionJobs.id, jobId))
    .get();
}

/** The job's row as it is now; undefined once it is gone (a series removed, a book's own search dropped). */
function queueJobNow(queue: SearchQueueName, jobId: string) {
  return sqlite.prepare(`SELECT status FROM ${SEARCH_QUEUE_TABLES[queue]} WHERE id=?`).get(jobId) as { status: string } | undefined;
}

async function processJob(
  { queue, job }: QueueJob,
  acquire: typeof defaultAcquire,
) {
  const table = SEARCH_QUEUE_TABLES[queue];
  // What only a series job has: its turn at the front and its search without a download (#898).
  const settled = queue === "series" ? ", front_at=NULL, search_only=0" : "";
  const claimed = sqlite
    .prepare(
      `UPDATE ${table} SET status='searching', error=NULL, retry_at=NULL, updated_at=?
       WHERE id=? AND status='pending'`,
    )
    .run(Date.now(), job.id);
  if (!claimed.changes) return;
  let partialError: string | null = null;
  try {
    // A book that left the user's library since, by any route, is searched for no more (#965).
    if (queue === "work" && !workInLibrary(job.userId, job.workId)) {
      dropWorkSearches(job.userId, job.workId);
      return;
    }
    if (job.kind !== "audio") partialError = await runEbookJob(queue, job);
    else if (queue === "work") await runWorkAudioJob(job, acquire);
    else await runAudioJob(job, acquire);
    if (queueJobNow(queue, job.id)?.status !== "searching") return;
    sqlite
      .prepare(`UPDATE ${table} SET status='done', error=?, updated_at=?, auto_retries=0${settled} WHERE id=? AND status='searching'`)
      .run(partialError, Date.now(), job.id);
  } catch (error) {
    if (!queueJobNow(queue, job.id)) return;
    const message = (error as Error).message;
    const now = (deps.now ?? Date.now)();
    // A source that could not be reached is tried again by itself, a bounded number of times (#717). The job waits
    // in the queue with the reason, and the owner's Retry is not needed for it.
    const tries = job.autoRetries ?? 0;
    if (isSourceReachFailure(message) && tries < SERIES_SOURCE_AUTO_RETRIES) {
      // A source that named when to try again (Library Genesis resting, #901) is not asked before then.
      const retryAt = Math.max(now + (tries + 1) * SERIES_SOURCE_RETRY_STEP_MS, Number((error as { retryAt?: unknown }).retryAt) || 0);
      sqlite
        .prepare(`UPDATE ${table} SET status='pending', error=?, updated_at=?, auto_retries=?, retry_at=? WHERE id=? AND status='searching'`)
        .run(message, Date.now(), tries + 1, retryAt, job.id);
    } else
      sqlite
        .prepare(`UPDATE ${table} SET status='failed', error=?, updated_at=?${settled} WHERE id=? AND status='searching'`)
        .run(message, Date.now(), job.id);
  }
}

/**
 * The audiobook search of a book added on its own (#965, `runWorkAudioSearch`), with the queue's sources and its
 * acquisition path, for the user who added the book.
 */
async function runWorkAudioJob(job: WorkSearchJob, acquire: typeof defaultAcquire) {
  if (!canAcquireMedia(job.userId)) throw new Error("no_permission");
  if (seriesWorkAcquireInFlightFor(job.userId, job.workId)) return;
  await runWorkAudioSearch(job, {
    audioDeps: queueAudioDeps(),
    stillSearching: () => workSearchStillSearching(job.id),
    acquire: async (magnet, metadata) => {
      if (!enterSeriesWorkAcquire(job.userId, job.workId)) throw new Error("cancelled");
      try {
        return await acquire(magnet, metadata);
      } finally {
        leaveSeriesWorkAcquire(job.userId, job.workId);
      }
    },
  });
}

async function runAudioJob(
  job: typeof s.seriesAcquisitionJobs.$inferSelect,
  acquire: typeof defaultAcquire,
) {
  if (!seriesJobStillActive(job.id)) return;
  const active = db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(eq(s.seriesAcquisitionJobs.id, job.id))
    .get();
  if (!active || active.status !== "searching") return;
  if (seriesWorkAcquireInFlightFor(job.userId, job.workId)) return;
  if (!canAcquireMedia(job.userId)) throw new Error("no_permission");
  const catalogue = catalogueVolumes(job.seriesId);
  const volume = catalogue.find((row) => row.bookId === job.bookId);
  if (!volume) throw new Error("This series work could not be found.");
  if (volume.unreleased) {
    setWorkMediaHold(job.userId, job.workId, "unreleased");
    return;
  }
  // A search asked again for a book with its audiobook (or one on its way) finds, and downloads nothing (#898).
  const searchOnly = !!active.searchOnly;
  // The user's download for the book is on its way (their own Get, or the pick of the book's own search, which this
  // job took over, #965): no second one is started, and the job ends here.
  if (!searchOnly && workHasActiveQueuedAcquisition(job.userId, job.workId)) return;
  if (!searchOnly && workHasPlayableAudio(job.workId)) {
    db.update(s.seriesAcquisitionJobs)
      .set({ error: "has_audio", updatedAt: Date.now() })
      .where(eq(s.seriesAcquisitionJobs.id, job.id))
      .run();
    trackWorkMediaState(job.userId, job.workId);
    return;
  }
  const meta = seriesMeta(job.seriesId);
  if (!meta) throw new Error("This series could not be found.");
  const author =
    db.select().from(s.works).where(eq(s.works.id, job.workId)).get()
      ?.author ||
    meta.author ||
    "Unknown author";
  const refs = seriesVolumeRefs(
    catalogue
      .filter((row) => row.position != null)
      .map((row) => ({ bookId: row.bookId, position: row.position as number, title: row.title, language: row.language })),
    meta.name,
  );
  const ref = refs.find((entry) => entry.bookId === job.bookId);
  if (!ref) throw new Error("This volume could not be matched in the series.");
  const edition = db
    .select()
    .from(s.editions)
    .where(eq(s.editions.workId, job.workId))
    .all()[0];
  if (!seriesJobStillActive(job.id)) return;
  const expected = { narrators: parseNarrators(volume.narrators), lengthMs: volume.lengthMs };
  // What the search found and chose, kept with the job for the Series page (#898): the sources' own facts of each
  // result (its page, language, seeders) are read as the search goes.
  const facts = new Map<string, SeriesCandidateFacts>();
  const searchDeps = factsRecordingDeps(queueAudioDeps(), facts);
  const keep = (candidates: SeriesAudioCandidate[], chosen: string | null, by: "queue" | "owner" = "queue", kept: StoredSeriesCandidate[] = []) => {
    try {
      writeSeriesChoice(job.id, {
        at: Date.now(),
        chosen,
        by,
        candidates: [...kept, ...candidates.map((candidate) => storedCandidate(candidate, facts.get(`${candidate.source}:${candidate.id}`), expected))],
      });
    } catch (error) {
      // What was found is only shown: a failure to keep it never stops the search.
      console.warn(`series queue: could not keep the candidates of ${job.id}: ${(error as Error).message}`);
    }
  };
  if (searchOnly) {
    const candidates = await searchVolumeAudioCandidates(ref, meta.name, author, refs, searchDeps);
    if (!seriesAudioJobStillSearching(job.id)) return;
    if (!candidates.length) searchDeps.checkEmptySearch?.();
    // The release downloaded for the book stays the chosen one, by whoever chose it.
    const previous = readSeriesChoice(job.id);
    const still = !!previous?.chosen && candidates.some((candidate) => candidateKey(candidate) === previous.chosen);
    // A pack that serves the book (ADR 0027) is no find of the book's own search: it stays chosen while it serves it.
    const pack = !still && previous?.chosen ? previous.candidates.find((candidate) => candidate.key === previous.chosen && candidate.kind === "compilation") : undefined;
    if (pack && packServesWork(job.workId, pack.key)) keep(candidates, pack.key, previous!.by, [pack]);
    else keep(candidates, still ? previous!.chosen : null, still ? previous!.by : "queue");
    return;
  }
  let picked: string | null = null;
  let sent = false;
  const wrappedAcquire = async (
    magnet: string,
    metadata: Parameters<typeof acquire>[1],
  ) => {
    if (!enterSeriesWorkAcquire(job.userId, job.workId))
      throw new Error("cancelled");
    // Pack choices are recorded by the pack step. A refused individual release is no choice either.
    sent = !metadata?.pack;
    try {
      return await acquire(magnet, metadata);
    } catch (error) {
      if ((error as { statusCode?: number } | undefined)?.statusCode === 409) sent = false;
      throw error;
    } finally {
      leaveSeriesWorkAcquire(job.userId, job.workId);
    }
  };
  // A pack of the series that holds this book, or one found for two or more waiting books, comes first (ADR 0027).
  const packed = await seriesPackStep(
    {
      userId: job.userId,
      seriesId: job.seriesId,
      seriesName: meta.name,
      author,
      jobId: job.id,
      workId: job.workId,
      bookId: job.bookId,
      position: ref.position,
      title: volume.title,
      cover: volume.cover ?? edition?.cover,
      // The pack is the search of every book it serves (#898): what the pack search found, and the pack chosen.
      onPackChosen: (candidates, chosen, jobIds) => {
        for (const jobId of jobIds) {
          try {
            writeSeriesChoice(jobId, {
              at: Date.now(),
              chosen: candidateKey(chosen),
              by: "queue",
              candidates: candidates.map((candidate) => storedCandidate(candidate, facts.get(`${candidate.source}:${candidate.id}`))),
            });
          } catch (error) {
            console.warn(`series queue: could not keep the pack chosen for ${jobId}: ${(error as Error).message}`);
          }
        }
      },
    },
    wrappedAcquire,
    searchDeps,
    deps.now,
    () => seriesAudioJobStillSearching(job.id),
  );
  if (packed || !seriesAudioJobStillSearching(job.id)) return;
  let found: SeriesAudioCandidate[] = [];
  let searched = false;
  try {
    await autoAcquireSeriesVolume(
    job.userId,
    {
      seriesName: meta.name,
      author,
      workId: job.workId,
      volume: ref,
      allVolumes: refs,
      title: volume.title,
      cover: volume.cover ?? edition?.cover,
      expected,
      seriesLanguage: seriesAudioLanguage(job.userId, job.seriesId, volume.language),
      bookId: volume.bookId,
      onCandidates: (candidates, chosen) => {
        searched = true;
        found = candidates;
        picked = chosen ? candidateKey(chosen) : null;
      },
    },
    wrappedAcquire,
    searchDeps,
    () => seriesAudioJobStillSearching(job.id),
  );
  } finally {
    // The pick counts as chosen once its download was asked for; one whose magnet could not be read was not.
    // What an ended search found, nothing included, replaces what an earlier one did.
    if (searched) keep(found, sent ? picked : null);
  }
  if (!seriesAudioJobStillSearching(job.id)) return;
}

/** The search's sources, wrapped to note each result's own facts by `<source>:<id>` as they answer (#898). */
function factsRecordingDeps(base: SeriesAudioSearchDeps, facts: Map<string, SeriesCandidateFacts>): SeriesAudioSearchDeps {
  const note = (source: "abb" | "prowlarr" | "mam", results: { id: string }[]) => {
    for (const result of results) {
      // A MAM candidate is named by its torrent id (`mam-<id>` in the search's rows).
      const id = source === "mam" ? result.id.replace(/^mam-/, "") : result.id;
      if (!facts.has(`${source}:${id}`)) facts.set(`${source}:${id}`, resultFacts(result));
    }
  };
  const mamSearch = base.mamSearch;
  return {
    ...base,
    ...(mamSearch
      ? {
          mamSearch: async (query: string) => {
            const response = await mamSearch(query);
            note("mam", response.results);
            return response;
          },
        }
      : {}),
    abbSearch: async (query, page) => {
      const response = await base.abbSearch(query, page);
      note("abb", response.results);
      return response;
    },
    prowlarrSearch: async (query) => {
      const response = await base.prowlarrSearch(query);
      note("prowlarr", response.results);
      return response;
    },
  };
}

/** The ebook search of a book: a saved series', and the same for a book added on its own (#965). */
async function runEbookJob(
  queue: SearchQueueName,
  job: Pick<SeriesJob, "id" | "userId" | "workId">,
): Promise<string | null> {
  if (!queueJobNow(queue, job.id)) return null;
  if (!canAcquireMedia(job.userId)) throw new Error("no_permission");
  // The work has its ebook by now: nothing to search, and the job ends done.
  if (workHasAppropriateEbook(job.workId)) return null;
  const fetch = deps.fetchEbooks ?? fetchTopKIntoEbookSet;
  const work = db.select({ year: s.works.year }).from(s.works).where(eq(s.works.id, job.workId)).get();
  // Library Genesis, Prowlarr, then the public-domain sources for an old book (#901).
  const result = await fetch(job.workId, "libgen", {
    sources: seriesEbookSources({ year: work?.year ?? null }, { zlib: zlibConfigured(), prowlarr: !!prowlarrConfig(), mam: mamUsable() }),
    userId: job.userId,
    // Removal drops this row. A later add, even by the same account, gets a different id.
    assertSearching: () => {
      if (queueJobNow(queue, job.id)?.status !== "searching") throw new Error("cancelled");
    },
  });
  const failures = "failures" in result ? result.failures ?? [] : [];
  // A Prowlarr download was started: its EPUB joins the book when it is complete.
  if (result.started) return null;
  // No edition was found while a source could not be asked (one limiting requests, or out of reach): the job goes back
  // in the queue for later, not before the sources' rests end (#901).
  const unreached = failures.find(isSourceReachFailure);
  if (unreached && !result.downloaded.some((member) => member.status !== "rejected"))
    throw Object.assign(new Error(unreached), { retryAt: "retryAt" in result ? result.retryAt : null });
  if (!result.downloaded.length && failures.length)
    throw new Error(failures[0]);
  if (failures.length) return failures.join("; ");
  return null;
}

export function setJobState(
  userId: number,
  seriesId: string,
  bookId: string,
  workId: string,
  kind: SeriesAcquisitionKind,
  status: SeriesAcquisitionJobStatus,
  error: string | null = null,
) {
  upsertJob({ userId, seriesId, bookId, workId, kind, status, error });
}

export async function retrySeriesWorkAcquisition(
  userId: number,
  seriesId: string,
  bookId: string,
  kind: SeriesAcquisitionKind,
  acquire: typeof defaultAcquire = deps.acquire ?? defaultAcquire,
) {
  const saved = sqlite
    .prepare(
      `SELECT work_id AS workId FROM user_saved_series_works
       WHERE user_id=? AND series_id=? AND book_id=?`,
    )
    .get(userId, seriesId, bookId) as { workId: string } | undefined;
  if (!saved) throw new Error("This series work could not be found.");
  const workId = saved.workId;
  if (!canAcquireMedia(userId)) {
    setJobState(userId, seriesId, bookId, workId, kind, "failed", "no_permission");
    const acquisition = seriesWorkAcquisitions(
      userId,
      seriesId,
      bookId,
      workId,
      false,
    );
    if (kind === "audio") {
      return {
        mediaState: getWorkMediaState(userId, workId),
        acquisition,
      };
    }
    return acquisition;
  }
  if (kind === "audio") {
    const media = getWorkMediaState(userId, workId);
    if (media?.state === "failed" && media.acquisitionId) {
      setJobState(userId, seriesId, bookId, workId, "audio", "searching");
      try {
        await retryWorkMediaAcquisition(userId, workId, acquire);
        setJobState(userId, seriesId, bookId, workId, "audio", "done");
      } catch (error) {
        setJobState(
          userId,
          seriesId,
          bookId,
          workId,
          "audio",
          "failed",
          (error as Error).message,
        );
      }
      return {
        mediaState: getWorkMediaState(userId, workId),
        acquisition: seriesWorkAcquisitions(
          userId,
          seriesId,
          bookId,
          workId,
          false,
        ),
      };
    }
    clearWorkMediaHold(userId, workId);
    setJobState(userId, seriesId, bookId, workId, "audio", "pending");
    await tickSeriesAcquisition(acquire);
    return {
      mediaState: getWorkMediaState(userId, workId),
      acquisition: seriesWorkAcquisitions(
        userId,
        seriesId,
        bookId,
        workId,
        false,
      ),
    };
  }
  setJobState(userId, seriesId, bookId, workId, "ebook", "pending");
  await tickSeriesAcquisition(acquire);
  return seriesWorkAcquisitions(userId, seriesId, bookId, workId, false);
}

/**
 * Activity's Retry on a failed search of the queue (#717, #965): a series' job goes back in the queue, as the Series
 * page's Retry does (`retrySeriesWorkAcquisition`), and so does the search of a book added on its own, whichever
 * user's it is; the administrator asks. The answer does not
 * wait for the queue, which spaces searches or pairs 30 s apart. A job that has not failed is refused (409), so an
 * Activity page older than the row cannot set a running search again.
 */
export function retrySearchJob(jobId: string, onQueueError: (error: unknown) => void) {
  const job = db
    .select()
    .from(s.seriesAcquisitionJobs)
    .where(eq(s.seriesAcquisitionJobs.id, jobId))
    .get();
  // A search Add to library queued (#965) is retried the same way.
  const own = job ? undefined : workSearchJob(jobId);
  if (own) {
    requeueWorkSearch(own, onQueueError);
    return { id: own.id, status: "pending" as const };
  }
  if (!job)
    throw Object.assign(new Error("This series search could not be found."), { statusCode: 404 });
  if (
    job.status !== "failed" ||
    job.error === "no_permission" ||
    job.error === SERIES_ACQUISITION_CANCELLED_ERROR
  )
    throw Object.assign(new Error("This series search has not failed."), { statusCode: 409 });
  const kind = job.kind as SeriesAcquisitionKind;
  if (kind === "audio") clearWorkMediaHold(job.userId, job.workId);
  setJobState(job.userId, job.seriesId, job.bookId, job.workId, kind, "pending");
  tickSeriesAcquisition().catch(onQueueError);
  return { id: job.id, status: "pending" as const };
}
