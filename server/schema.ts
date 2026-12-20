import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, real, primaryKey, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { ACQUISITION_STATUSES, type AcquisitionStatus } from "./acquisition-vocabulary.ts";
/** Private report metadata. Audio and screenshots live on the verified media volume. */
export const feedbackReports = sqliteTable("feedback_reports", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  username: text("username").notNull(),
  source: text("source").notNull(),
  category: text("category").notNull(),
  status: text("status").notNull().default("open"),
  requestKey: text("request_key"),
  message: text("message").notNull().default(""),
  userNote: text("user_note").notNull().default(""),
  page: text("page").notNull().default(""),
  snapshot: text("snapshot").notNull().default("{}"),
  mediaKey: text("media_key"),
  audioMime: text("audio_mime"),
  screenshotMime: text("screenshot_mime"),
  audioDurationMs: integer("audio_duration_ms").notNull().default(0),
  hasScreenshot: integer("has_screenshot").notNull().default(0),
  transcript: text("transcript").notNull().default(""),
  transcriptSegments: text("transcript_segments").notNull().default("[]"),
  transcriptStatus: text("transcript_status").notNull().default(""),
  transcriptError: text("transcript_error").notNull().default(""),
  transcriptAttempts: integer("transcript_attempts").notNull().default(0),
  nextAttemptAt: integer("next_attempt_at").notNull().default(0),
  transcriptClaim: text("transcript_claim"),
  transcriptClaimedAt: integer("transcript_claimed_at"),
  audioPurgedAt: integer("audio_purged_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  readyAt: integer("ready_at"),
  triageStatus: text("triage_status").notNull().default("pending"),
  triageClaim: text("triage_claim"),
  triageClaimedAt: integer("triage_claimed_at"),
  triageDispatch: text("triage_dispatch"),
}, (t) => [
  index("feedback_transcription_queue").on(t.source, t.transcriptStatus, t.nextAttemptAt, t.id),
  index("feedback_triage_queue").on(t.status, t.triageStatus, t.readyAt, t.id),
  index("feedback_user_hour").on(t.userId, t.source, t.createdAt),
  uniqueIndex("feedback_user_request_key").on(t.userId, t.requestKey).where(sql`${t.requestKey} IS NOT NULL`),
]);
/** Trusted host reconciliation receipts contain identifiers and evidence digests, never feedback text. */
export const feedbackClaimReceipts = sqliteTable("feedback_claim_receipts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reportId: integer("report_id").notNull().references(() => feedbackReports.id, { onDelete: "cascade" }),
  reportCreatedAt: integer("report_created_at").notNull(),
  action: text("action").notNull(),
  dispatch: text("dispatch"),
  evidenceDigest: text("evidence_digest").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [uniqueIndex("feedback_claim_receipt_identity").on(t.reportId, t.reportCreatedAt, t.evidenceDigest)]);
export const works = sqliteTable("works", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull(),
  description: text("description").notNull(),
  genre: text("genre").notNull(),
  year: integer("year").notNull(),
});
export const editions = sqliteTable("audio_editions", {
  language: text("language"),
  releaseTitle: text("release_title"),
  id: text("id").primaryKey(),
  workId: text("work_id")
    .notNull()
    .references(() => works.id),
  cover: text("cover").notNull(),
  narrator: text("narrator").notNull(),
  rating: real("rating").notNull(),
  sourceLabel: text("source_label").notNull(),
}, (t) => [index("audio_editions_work").on(t.workId)]);
export const recordings = sqliteTable("recordings", {
  id: text("id").primaryKey(),
  editionId: text("edition_id")
    .notNull()
    .references(() => editions.id),
}, (t) => [index("recordings_edition").on(t.editionId)]);
export const alignmentJobs = sqliteTable("alignment_jobs", {
  id: text("id").primaryKey(),
  ebookId: text("ebook_id").notNull().references(() => ebookEditions.id),
  recordingId: text("recording_id").notNull().references(() => recordings.id),
  data: text("data").notNull(),
  updatedAt: integer("updated_at").notNull(),
  engine: text("engine").notNull().default("aeneas-1.7.3"),
  outcome: text("outcome"),
  stageTimings: text("stage_timings", { mode: "json" }).$type<Record<string, number>>(),
  claimOwner: text("claim_owner"),
  claimGeneration: text("claim_generation"),
  claimedAt: integer("claimed_at"),
  publishedMap: text("published_map"),
  projectedFrom: text("projected_from"),
}, (t) => [index("alignment_listing").on(t.id, t.updatedAt, t.ebookId, t.recordingId, t.engine)]);
export const alignmentWorking = sqliteTable("alignment_working", {
  id: text("id").primaryKey().references(() => alignmentJobs.id, { onDelete: "cascade" }),
  metadata: text("metadata"),
}, (t) => [index("alignment_working_status").on(sql`json_extract(${t.metadata},'$.status')`, t.id)]);
/** Staged pool folder names retired before their removal was sent (#421): staging never uses one again. */
export const alignmentPoolRetired = sqliteTable("alignment_pool_retired", {
  name: text("name").primaryKey(),
  jobId: text("job_id").notNull(),
  recordingId: text("recording_id").notNull(),
  retiredAt: integer("retired_at").notNull(),
});
/** Where a deleted alignment job had staged its tracks (#421). */
export const alignmentPoolOrphans = sqliteTable("alignment_pool_orphans", {
  hostId: text("host_id").notNull(),
  folder: text("folder").notNull(),
  jobId: text("job_id").notNull(),
  recordingId: text("recording_id").notNull(),
  deletedAt: integer("deleted_at").notNull(),
}, (table) => [primaryKey({ columns: [table.hostId, table.folder] })]);
/** Cloud GPU fallback run ledger (#1001): atomic budget reservation and orphan sandbox recovery. */
export const alignmentModalRuns = sqliteTable("alignment_modal_runs", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull(),
  workerJobId: text("worker_job_id").notNull(),
  sandboxId: text("sandbox_id"),
  billingMonth: text("billing_month").notNull(),
  workspace: text("workspace").notNull(),
  gpu: text("gpu").notNull(),
  status: text("status").notNull(),
  reservedUsd: real("reserved_usd").notNull(),
  estimatedUsd: real("estimated_usd").notNull().default(0),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  error: text("error"),
  holdUntil: integer("hold_until"),
}, (t) => [
  index("alignment_modal_runs_month").on(t.billingMonth, t.status),
  index("alignment_modal_runs_job").on(t.jobId, t.status),
]);
export const tracks = sqliteTable("tracks", {
  chapters: text("chapters", { mode: "json" })
    .$type<{ title: string; start: number; end?: number }[]>()
    .notNull()
    .default([]),
  id: text("id").primaryKey(),
  recordingId: text("recording_id")
    .notNull()
    .references(() => recordings.id),
  title: text("title").notNull(),
  index: integer("track_index").notNull(),
  duration: real("duration").notNull().default(0),
  source: text("source").notNull(),
  sourceType: text("source_type").notNull(),
}, (t) => [index("tracks_recording").on(t.recordingId)]);
export const library = sqliteTable("library", {
  bookId: text("book_id")
    .primaryKey()
    .references(() => editions.id),
  status: text("status").notNull().default("unread"),
  addedAt: integer("added_at").notNull(),
});
export const hiddenLibrary = sqliteTable("hidden_library", {
  bookId: text("book_id")
    .primaryKey()
    .references(() => editions.id),
});
export const progress = sqliteTable("progress", {
  recordingId: text("recording_id")
    .primaryKey()
    .references(() => recordings.id),
  trackId: text("track_id")
    .notNull()
    .references(() => tracks.id),
  position: real("position").notNull(),
  duration: real("duration").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
export const sessions = sqliteTable("sessions", {
  token: text("token").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
  userId: integer("user_id").notNull().default(1),
});
// Independent ebook editions and CFI progress reserve the identity boundary for future alignment.
export const ebookEditions = sqliteTable("ebook_editions", {
  id: text("id").primaryKey(),
  workId: text("work_id")
    .notNull()
    .references(() => works.id),
  format: text("format").notNull(),
  source: text("source").notNull(),
}, (t) => [index("ebook_editions_work").on(t.workId, t.id)]);
export const ebookProgress = sqliteTable("ebook_progress", {
  editionId: text("edition_id")
    .primaryKey()
    .references(() => ebookEditions.id),
  cfi: text("cfi").notNull(),
  chapter: integer("chapter").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
/**
 * The statuses a download (acquisition) row can hold, as `server/acquisitions.ts`, `server/app.ts` and
 * `server/series-removal.ts` write them. The table has no CHECK constraint; the column type checks the writers
 * that go through Drizzle, and the Activity source maps each value (#392). TypeScript only: no SQL changes.
 */
export { ACQUISITION_STATUSES };
export type AcquisitionJobStatus = AcquisitionStatus;
/** The statuses a copy to the server (`server_downloads`) can hold, as `server/downloads.ts` writes them. */
export const SERVER_COPY_STATUSES = ["queued", "downloading", "paused", "ready", "error"] as const;
export type ServerCopyStatus = (typeof SERVER_COPY_STATUSES)[number];
/** The statuses of a daily database backup run (`backup_runs`), as `server/backups.ts` writes them (#361). */
export const BACKUP_RUN_STATUSES = ["running", "done", "failed"] as const;
export type BackupRunStatus = (typeof BACKUP_RUN_STATUSES)[number];
/** The result of the retention after a successful backup run (`backup_runs.cleanup`). */
export const BACKUP_CLEANUP_STATUSES = ["done", "failed"] as const;
export type BackupCleanupStatus = (typeof BACKUP_CLEANUP_STATUSES)[number];
export const acquisitions = sqliteTable("acquisitions", {
  workId: text("work_id"),
  /** "ebook" for a torrent fetched for its EPUB or PDF (#901); null for an audiobook. */
  kind: text("kind"),
  /**
   * A MyAnonamouse torrent (#911): its torrent id there. Such a torrent goes to the local client only, from MAM's own
   * `.torrent`, and Sonder never stops or removes it; null for every other download.
   */
  mamTorrentId: text("mam_torrent_id"),
  /** A MyAnonamouse torrent's root in the download folder (#911): its files are never deleted while it seeds. */
  seedPath: text("seed_path"),
  language: text("language"),
  narrator: text("narrator"),
  id: text("id").primaryKey(),
  hash: text("hash").notNull().unique(),
  magnet: text("magnet").notNull(),
  backend: text("backend").notNull(),
  remoteId: text("remote_id"),
  title: text("title").notNull(),
  author: text("author").notNull(),
  cover: text("cover").notNull(),
  status: text("status", { enum: ACQUISITION_STATUSES }).notNull(),
  progress: real("progress").notNull().default(0),
  error: text("error"),
  bookId: text("book_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [index("acquisitions_status").on(t.status)]);
/** A series pack (ADR 0027): the acquisition, its series, the volumes it covers and, once known, its audio files. */
export const acquisitionPacks = sqliteTable("acquisition_packs", {
  acquisitionId: text("acquisition_id")
    .primaryKey()
    .references(() => acquisitions.id),
  seriesId: text("series_id").notNull(),
  seriesName: text("series_name").notNull(),
  /** JSON `[{ position, title }]`. */
  volumes: text("volumes").notNull().default("[]"),
  /** JSON `[{ key, name, path }]`, null until the pack is imported. */
  files: text("files"),
  createdAt: integer("created_at").notNull(),
});
export const PACK_WORK_STATUSES = ["waiting", "ready", "choose"] as const;
export type PackWorkStatus = (typeof PACK_WORK_STATUSES)[number];
/** A book a pack serves (ADR 0027): its files in the pack and the audio edition made from them. */
export const acquisitionWorks = sqliteTable(
  "acquisition_works",
  {
    acquisitionId: text("acquisition_id")
      .notNull()
      .references(() => acquisitions.id),
    workId: text("work_id")
      .notNull()
      .references(() => works.id),
    position: real("position"),
    title: text("title").notNull(),
    /** The book's own cover for its edition, as the series catalogue has it. */
    cover: text("cover"),
    status: text("status", { enum: PACK_WORK_STATUSES }).notNull().default("waiting"),
    /** JSON list of the pack's file keys. */
    files: text("files"),
    bookId: text("book_id"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.acquisitionId, t.workId] }), index("acquisition_works_work").on(t.workId)],
);
export const mediaCopies = sqliteTable("media_copies", {
  trackId: text("track_id")
    .primaryKey()
    .references(() => tracks.id),
  path: text("path").notNull(),
  size: integer("size").notNull(),
  mime: text("mime").notNull(),
});
export const serverDownloads = sqliteTable("server_downloads", {
  recordingId: text("recording_id")
    .primaryKey()
    .references(() => recordings.id),
  bookId: text("book_id").notNull(),
  status: text("status", { enum: SERVER_COPY_STATUSES }).notNull(),
  progress: real("progress").notNull(),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
export const backupRuns = sqliteTable("backup_runs", {
  /** The scheduled UTC day, YYYY-MM-DD. */
  day: text("day").primaryKey(),
  /** The file name in the backups folder, daily-<day>.db. */
  file: text("file").notNull(),
  status: text("status", { enum: BACKUP_RUN_STATUSES }).notNull(),
  bytes: integer("bytes"),
  error: text("error"),
  attempts: integer("attempts").notNull().default(1),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  /** When the run last renewed its claim (each stage, and every minute while it works); a running row not renewed for 30 minutes is stale. */
  updatedAt: integer("updated_at").notNull(),
  /** SHA-256 (hex) of the verified copy, stored before it is published; with `bytes`, what retention checks before it deletes, and what a retry checks before it adopts a published file. */
  sha256: text("sha256"),
  /** The token of the run that holds the day; only that run may record its result. */
  claim: text("claim"),
  /** Set when the file at `file` is no longer the one this run published: retention leaves it alone for good. */
  disownedAt: integer("disowned_at"),
  /** The retention after this `done` run: `done`, or `failed` with `cleanupError`; null before it ran. */
  cleanup: text("cleanup", { enum: BACKUP_CLEANUP_STATUSES }),
  cleanupError: text("cleanup_error"),
});
export const hardcoverLinks = sqliteTable("hardcover_links", {
  workId: text("work_id")
    .primaryKey()
    .references(() => works.id),
  bookId: integer("book_id").notNull(),
  slug: text("slug"),
  series: text("series", { mode: "json" })
    .$type<{ id?: number; name: string; position: number | null }[]>()
    .notNull()
    .default([]),
  userBookId: integer("user_book_id"),
  statusId: integer("status_id"),
  remoteUpdatedAt: integer("remote_updated_at").notNull().default(0),
  syncedAt: integer("synced_at").notNull().default(0),
});
export const hardcoverOutbox = sqliteTable("hardcover_outbox", {
  bookId: integer("book_id").primaryKey(),
  accountId: integer("account_id").notNull(),
  statusId: integer("status_id").notNull(),
  intent: text("intent").notNull().default("status"),
  updatedAt: integer("updated_at").notNull(),
  error: text("error"),
});
export const hardcoverLists = sqliteTable("hardcover_lists", {
  id: integer("id").primaryKey(),
  accountId: integer("account_id").notNull(),
  name: text("name").notNull(),
  slug: text("slug"),
  members: text("members", { mode: "json" })
    .$type<{ id: number; bookId: number }[]>()
    .notNull()
    .default([]),
  syncedAt: integer("synced_at").notNull(),
});
export const hardcoverProgress = sqliteTable("hardcover_progress", {
  bookId: integer("book_id").primaryKey(),
  accountId: integer("account_id").notNull(),
  recordingId: text("recording_id")
    .notNull()
    .references(() => recordings.id),
  position: real("position").notNull(),
  duration: real("duration").notNull(),
  updatedAt: integer("updated_at").notNull(),
  error: text("error"),
});
export const hardcoverReads = sqliteTable("hardcover_reads", {
  bookId: integer("book_id").primaryKey(),
  accountId: integer("account_id").notNull(),
  snapshot: text("snapshot").notNull(),
  fraction: real("fraction"),
  syncedAt: integer("synced_at").notNull(),
});
export const hardcoverRecordingEditions = sqliteTable(
  "hardcover_recording_editions",
  {
    recordingId: text("recording_id")
      .primaryKey()
      .references(() => recordings.id),
    editionId: integer("edition_id").notNull(),
  },
);

export const users = sqliteTable("users", { id: integer("id").primaryKey(), username: text("username").notNull().unique(), passwordHash: text("password_hash"), role: text("role").notNull(), createdAt: integer("created_at").notNull() });
export const userSettings = sqliteTable("user_settings", { userId: integer("user_id").notNull(), key: text("key").notNull(), value: text("value").notNull() }, t => [primaryKey({ columns: [t.userId, t.key] })]);
export const userLibrary = sqliteTable("user_library", { userId: integer("user_id").notNull(), bookId: text("book_id").notNull(), status: text("status").notNull().default("unread"), addedAt: integer("added_at").notNull(), shared: integer("shared").notNull().default(0) }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHiddenLibrary = sqliteTable("user_hidden_library", { userId: integer("user_id").notNull(), bookId: text("book_id").notNull() }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userProgress = sqliteTable("user_progress", { userId: integer("user_id").notNull(), recordingId: text("recording_id").notNull(), trackId: text("track_id").notNull(), position: real("position").notNull(), duration: real("duration").notNull(), updatedAt: integer("updated_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.recordingId] })]);
export const userEbookProgress = sqliteTable("user_ebook_progress", { userId: integer("user_id").notNull(), editionId: text("edition_id").notNull(), cfi: text("cfi").notNull(), chapter: integer("chapter").notNull(), updatedAt: integer("updated_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.editionId] })]);
export const userReaderCheckpoints = sqliteTable("user_reader_checkpoints", { userId: integer("user_id").notNull(), editionId: text("edition_id").notNull(), data: text("data").notNull() }, t => [primaryKey({ columns: [t.userId, t.editionId] })]);
export const userGuideState = sqliteTable("user_guide_state", {
  userId: integer("user_id").notNull(),
  ebookEditionId: text("ebook_edition_id").notNull().references(() => ebookEditions.id, { onDelete: "cascade" }),
  mode: text("mode").notNull().default("spoiler_free"),
  cutoffOrdinal: integer("cutoff_ordinal"),
  cutoffSentenceId: text("cutoff_sentence_id"),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.ebookEditionId] })]);
export const userReaderBookmarks = sqliteTable("user_reader_bookmarks", { userId: integer("user_id").notNull(), id: text("id").notNull(), editionId: text("edition_id").notNull(), label: text("label").notNull(), locator: text("locator").notNull(), createdAt: integer("created_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.id] })]);
export const userReaderEvents = sqliteTable("user_reader_events", { userId: integer("user_id").notNull(), eventId: text("event_id").notNull(), editionId: text("edition_id").notNull() }, t => [primaryKey({ columns: [t.userId, t.eventId] })]);
// The series on AudiobookDB's text ids (#721 part b; the Hardcover tables they replace are `hardcover_<name>`, unused).
export const seriesCatalogue = sqliteTable("series_catalogue", { id: text("id").primaryKey(), name: text("name").notNull(), author: text("author"), bookCount: integer("book_count") });
/** A book of a series: an AudiobookDB book, or (`provider` openlibrary, `book_id` `openlibrary:<work>`) one with no audiobook yet. */
export const seriesCatalogueWorks = sqliteTable("series_catalogue_works", { seriesId: text("series_id").notNull(), bookId: text("book_id").notNull(), workId: text("work_id"), title: text("title").notNull(), position: real("position"), cover: text("cover"), unreleased: integer("unreleased").notNull().default(0), positionLabel: text("position_label"), author: text("author"), provider: text("provider", { enum: ["audiobookdb", "openlibrary"] }).notNull().default("audiobookdb"), language: text("language"), narrators: text("narrators").notNull().default("[]"), lengthMs: integer("length_ms"), releaseDate: text("release_date") }, t => [primaryKey({ columns: [t.seriesId, t.bookId] })]);
export const userSavedSeries = sqliteTable("user_saved_series", { userId: integer("user_id").notNull(), seriesId: text("series_id").notNull(), savedAt: integer("saved_at").notNull(), refreshedAt: integer("refreshed_at"), language: text("language") }, t => [primaryKey({ columns: [t.userId, t.seriesId] })]);
export const userSavedSeriesWorks = sqliteTable("user_saved_series_works", { userId: integer("user_id").notNull(), seriesId: text("series_id").notNull(), bookId: text("book_id").notNull(), workId: text("work_id").notNull(), introduced: integer("introduced").notNull() }, t => [primaryKey({ columns: [t.userId, t.seriesId, t.bookId] })]);
export const userSeriesSeenWorks = sqliteTable("user_series_seen_works", { userId: integer("user_id").notNull(), seriesId: text("series_id").notNull(), bookId: text("book_id").notNull(), acknowledgedAt: integer("acknowledged_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.seriesId, t.bookId] })]);
/** A saved series of the Hardcover tables, to be saved again by its name on AudiobookDB (`server/series-resave.ts`). */
export const seriesResave = sqliteTable("series_resave", { userId: integer("user_id").notNull(), hardcoverSeriesId: integer("hardcover_series_id").notNull(), name: text("name").notNull(), author: text("author"), workIds: text("work_ids").notNull().default("[]"), status: text("status", { enum: ["pending", "saved", "missing", "failed"] }).notNull(), seriesId: text("series_id"), reason: text("reason"), attempts: integer("attempts").notNull().default(0), updatedAt: integer("updated_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.hardcoverSeriesId] })]);
export const seriesAcquisitionJobs = sqliteTable("series_acquisition_jobs", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull(),
  seriesId: text("series_id").notNull(),
  bookId: text("book_id").notNull(),
  workId: text("work_id").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  error: text("error"),
  updatedAt: integer("updated_at").notNull(),
  /** Times a search that could not reach its source was put back in the queue by itself (#717). */
  autoRetries: integer("auto_retries").notNull().default(0),
  /** A search put back by itself waits until then; null for one that may run now. */
  retryAt: integer("retry_at"),
  /** What the audio search found and which one was chosen, as JSON (`server/series-queue.ts`, #898). */
  candidates: text("candidates"),
  /** When the owner moved the job to the front of the queue (Search now, #898); null for the queue's own order. */
  frontAt: integer("front_at"),
  /** 1: a search asked again for a book with its audiobook (or one on its way): it finds, and downloads nothing. */
  searchOnly: integer("search_only").notNull().default(0),
  /** When the row was made (#965): its age in the one order of the search queue. Null on a row from before. */
  queuedAt: integer("queued_at"),
});
/**
 * The searches Add to library queues for a book added on its own (#965, `server/work-search.ts`): the series queue's
 * loop works through them with `series_acquisition_jobs`, oldest `queued_at` first.
 */
export const workSearchJobs = sqliteTable("work_search_jobs", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull(),
  workId: text("work_id").notNull(),
  kind: text("kind", { enum: ["audio", "ebook"] }).notNull(),
  status: text("status", { enum: ["pending", "searching", "done", "failed"] }).notNull(),
  error: text("error"),
  queuedAt: integer("queued_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  autoRetries: integer("auto_retries").notNull().default(0),
  retryAt: integer("retry_at"),
}, t => [uniqueIndex("work_search_jobs_user_work_kind").on(t.userId, t.workId, t.kind)]);
export const userWorkCompletion = sqliteTable("user_work_completion", { userId: integer("user_id").notNull(), workId: text("work_id").notNull(), status: text("status").notNull() }, t => [primaryKey({ columns: [t.userId, t.workId] })]);
export const userWorkLibraryOrigin = sqliteTable(
  "user_work_library_origin",
  {
    userId: integer("user_id").notNull(),
    workId: text("work_id").notNull(),
    source: text("source").notNull(),
    /** The Hardcover series of an older row; unused since #721. */
    seriesId: integer("series_id"),
    addedAt: integer("added_at").notNull(),
    /** The AudiobookDB series that brought the work into the library (#721). */
    catalogueSeriesId: text("catalogue_series_id"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.workId] })],
);
/** Sonder's own Want to read (#721 part c1), per user and work: "manual" from a Book page or Discover, "hardcover" from the one-time copy of Hardcover's shelf. */
export const userWantToRead = sqliteTable(
  "user_want_to_read",
  {
    userId: integer("user_id").notNull(),
    workId: text("work_id").notNull(),
    source: text("source").notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.workId] })],
);
export const accountRequests = sqliteTable("account_requests", { id: integer("id").primaryKey(), email: text("email").notNull(), username: text("username").notNull(), note: text("note"), status: text("status").notNull().default("pending"), createdAt: integer("created_at").notNull(), reviewedAt: integer("reviewed_at"), inviteId: integer("invite_id") });
export const accountInvites = sqliteTable("account_invites", { id: integer("id").primaryKey(), token: text("token").notNull().unique(), email: text("email").notNull(), username: text("username").notNull(), accountRequestId: integer("account_request_id").notNull(), createdAt: integer("created_at").notNull(), expiresAt: integer("expires_at").notNull(), claimedAt: integer("claimed_at") });

export const userAcquisitions = sqliteTable("user_acquisitions", { userId: integer("user_id").notNull(), acquisitionId: text("acquisition_id").notNull() }, t => [primaryKey({ columns: [t.userId, t.acquisitionId] }), index("user_acquisitions_acquisition").on(t.acquisitionId)]);

export const workMediaStates = sqliteTable(
  "work_media_states",
  {
    userId: integer("user_id").notNull(),
    workId: text("work_id")
      .notNull()
      .references(() => works.id),
    state: text("state").notNull().default("missing"),
    holdReason: text("hold_reason"),
    acquisitionId: text("acquisition_id"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.workId] })],
);

export const workEbookSet = sqliteTable("work_ebook_set", {
  workId: text("work_id")
    .primaryKey()
    .references(() => works.id),
  consensusFingerprint: text("consensus_fingerprint"),
  consensusSentences: text("consensus_sentences").notNull().default("[]"),
  projections: text("projections").notNull().default("{}"),
  recordingId: text("recording_id"),
  consensusJobId: text("consensus_job_id"),
  defaultEbookId: text("default_ebook_id"),
  defaultEbookOverride: text("default_ebook_override"),
  updatedAt: integer("updated_at").notNull(),
});

export const workEbookSetMembers = sqliteTable(
  "work_ebook_set_members",
  {
    workId: text("work_id")
      .notNull()
      .references(() => works.id),
    ebookId: text("ebook_id")
      .notNull()
      .references(() => ebookEditions.id),
    status: text("status").notNull(),
    holdReason: text("hold_reason"),
    sourceTitle: text("source_title"),
    sourceAuthor: text("source_author"),
    language: text("language"),
    byteSize: integer("byte_size"),
    evidence: text("evidence").notNull().default("{}"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workId, t.ebookId] })],
);

// Per-user Hardcover account state (#15). The work → Hardcover book match in hardcover_links stays shared.
export const userHardcoverLinks = sqliteTable("user_hardcover_links", { userId: integer("user_id").notNull(), bookId: integer("book_id").notNull(), userBookId: integer("user_book_id"), statusId: integer("status_id"), remoteUpdatedAt: integer("remote_updated_at").notNull().default(0), syncedAt: integer("synced_at").notNull().default(0) }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHardcoverOutbox = sqliteTable("user_hardcover_outbox", { userId: integer("user_id").notNull(), bookId: integer("book_id").notNull(), accountId: integer("account_id").notNull(), statusId: integer("status_id").notNull(), intent: text("intent").notNull().default("status"), updatedAt: integer("updated_at").notNull(), error: text("error") }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHardcoverReadingOutbox = sqliteTable("user_hardcover_reading_outbox", { userId: integer("user_id").notNull(), bookId: integer("book_id").notNull(), accountId: integer("account_id").notNull(), workId: text("work_id").notNull(), fraction: real("fraction").notNull(), updatedAt: integer("updated_at").notNull(), error: text("error") }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHardcoverProgress = sqliteTable("user_hardcover_progress", { userId: integer("user_id").notNull(), bookId: integer("book_id").notNull(), accountId: integer("account_id").notNull(), recordingId: text("recording_id").notNull(), position: real("position").notNull(), duration: real("duration").notNull(), updatedAt: integer("updated_at").notNull(), error: text("error") }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHardcoverLists = sqliteTable("user_hardcover_lists", { userId: integer("user_id").notNull(), id: integer("id").notNull(), accountId: integer("account_id").notNull(), name: text("name").notNull(), slug: text("slug"), members: text("members", { mode: "json" }).$type<{ id: number; bookId: number }[]>().notNull().default([]), syncedAt: integer("synced_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.id] })]);
export const userHardcoverReads = sqliteTable("user_hardcover_reads", { userId: integer("user_id").notNull(), bookId: integer("book_id").notNull(), accountId: integer("account_id").notNull(), snapshot: text("snapshot").notNull(), fraction: real("fraction"), syncedAt: integer("synced_at").notNull() }, t => [primaryKey({ columns: [t.userId, t.bookId] })]);
export const userHardcoverRecordingEditions = sqliteTable("user_hardcover_recording_editions", { userId: integer("user_id").notNull(), recordingId: text("recording_id").notNull(), editionId: integer("edition_id").notNull() }, t => [primaryKey({ columns: [t.userId, t.recordingId] })]);
// The catalogue (#721; server/catalogue-cache.ts, server/catalogue-links.ts).
export const catalogueCache = sqliteTable("catalogue_cache", { provider: text("provider").notNull(), kind: text("kind").notNull(), key: text("key").notNull(), data: text("data").notNull(), fetchedAt: integer("fetched_at").notNull(), expiresAt: integer("expires_at").notNull() }, t => [primaryKey({ columns: [t.provider, t.kind, t.key] })]);
export const catalogueUsage = sqliteTable("catalogue_usage", { provider: text("provider").notNull(), day: text("day").notNull(), units: integer("units").notNull().default(0) }, t => [primaryKey({ columns: [t.provider, t.day] })]);
export const workCatalogueLinks = sqliteTable("work_catalogue_links", { workId: text("work_id").primaryKey(), provider: text("provider", { enum: ["audiobookdb", "openlibrary"] }).notNull(), externalId: text("external_id").notNull(), title: text("title").notNull(), author: text("author").notNull(), seriesId: text("series_id"), seriesName: text("series_name"), seriesPosition: text("series_position"), seriesSort: real("series_sort"), matchedBy: text("matched_by", { enum: ["title", "asin", "manual"] }).notNull(), linkedAt: integer("linked_at").notNull() });
export const recordingReleaseLinks = sqliteTable("recording_release_links", { recordingId: text("recording_id").primaryKey(), bookId: text("book_id").notNull(), releaseId: text("release_id").notNull(), narrator: text("narrator"), lengthMs: integer("length_ms"), asin: text("asin"), language: text("language"), chapters: text("chapters").notNull().default("[]"), matchedBy: text("matched_by", { enum: ["asin", "length", "manual"] }).notNull(), linkedAt: integer("linked_at").notNull() });
export const workCatalogueMatch = sqliteTable("work_catalogue_match", { workId: text("work_id").primaryKey(), outcome: text("outcome", { enum: ["matched", "ambiguous", "missing", "failed"] }).notNull(), reason: text("reason"), candidates: integer("candidates").notNull().default(0), checkedAt: integer("checked_at").notNull() });
// Part e: a work's Google Books and iTunes links, beside its main link.
export const workProviderLinks = sqliteTable("work_provider_links", { workId: text("work_id").notNull(), provider: text("provider", { enum: ["googlebooks", "itunes"] }).notNull(), externalId: text("external_id").notNull(), title: text("title").notNull(), author: text("author").notNull(), matchedBy: text("matched_by", { enum: ["manual"] }).notNull().default("manual"), linkedAt: integer("linked_at").notNull() }, t => [primaryKey({ columns: [t.workId, t.provider] })]);
// The book's Edit page (#719 part a): fields edited by hand (JSON values) and the series made by hand.
export const workMetadataOverrides = sqliteTable("work_metadata_overrides", { workId: text("work_id").notNull(), field: text("field").notNull(), value: text("value").notNull(), editedAt: integer("edited_at").notNull(), source: text("source") }, t => [primaryKey({ columns: [t.workId, t.field] })]);
export const recordingMetadataOverrides = sqliteTable("recording_metadata_overrides", { recordingId: text("recording_id").notNull(), field: text("field").notNull(), value: text("value").notNull(), editedAt: integer("edited_at").notNull(), source: text("source") }, t => [primaryKey({ columns: [t.recordingId, t.field] })]);
export const localSeries = sqliteTable("local_series", { id: text("id").primaryKey(), name: text("name").notNull(), createdAt: integer("created_at").notNull() });
// #719 part b: a series' 'Match automatically', one row per work (Activity lists it, with the reason and Retry).
export const metadataMatchJobs = sqliteTable("metadata_match_jobs", { workId: text("work_id").primaryKey(), seriesId: text("series_id").notNull(), userId: integer("user_id").notNull(), status: text("status", { enum: ["pending", "running", "done", "unsure", "failed"] }).notNull(), provider: text("provider"), fields: text("fields").notNull().default("[]"), reason: text("reason"), updatedAt: integer("updated_at").notNull() });
// #754: the other AudiobookDB entries of the same work as the main link, with their release counts.
export const workCatalogueDuplicates = sqliteTable("work_catalogue_duplicates", { workId: text("work_id").notNull(), provider: text("provider", { enum: ["audiobookdb"] }).notNull().default("audiobookdb"), externalId: text("external_id").notNull(), title: text("title").notNull(), author: text("author").notNull(), releases: integer("releases").notNull().default(0), linkedAt: integer("linked_at").notNull() }, t => [primaryKey({ columns: [t.workId, t.provider, t.externalId] })]);
// #889: a preview of a release cached on TorBox (server/torbox-preview.ts). `added`: the best-known fact whether this
// preview put the release on the account; not reliable yet, and nothing acts on it (removal is a later ticket).
export const torboxPreviews = sqliteTable("torbox_previews", { id: text("id").primaryKey(), userId: integer("user_id").notNull(), hash: text("hash").notNull(), torrentId: integer("torrent_id").notNull(), fileId: integer("file_id"), fileName: text("file_name"), added: integer("added", { mode: "boolean" }).notNull(), createdAt: integer("created_at").notNull(), endedAt: integer("ended_at") }, (t) => [index("torbox_previews_hash").on(t.hash)]);
// The Guide (#934, ADR 0008 and 0009): preparations of an EPUB edition and what each found, and the spend ledger.
export const GUIDE_JOB_STATUSES = ["queued", "preparing", "ready", "stopped", "failed", "cancelled"] as const;
export type GuideJobStatus = (typeof GUIDE_JOB_STATUSES)[number];
export const guideJobs = sqliteTable("guide_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** One preparation of the edition; Prepare again makes a new one. */
  buildId: text("build_id").notNull().unique(),
  ebookEditionId: text("ebook_edition_id").notNull().references(() => ebookEditions.id, { onDelete: "cascade" }),
  /** The build readers see: the first one from its start, a later one only once it is ready. */
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(false),
  status: text("status", { enum: GUIDE_JOB_STATUSES }).notNull(),
  totalChunks: integer("total_chunks").notNull().default(0),
  completedChunks: integer("completed_chunks").notNull().default(0),
  /** The end ordinal of the latest committed chunk; -1 before the first. */
  completedEndOrdinal: integer("completed_end_ordinal").notNull().default(-1),
  modelId: text("model_id"),
  promptVersion: text("prompt_version").notNull(),
  /** The EPUB's fingerprint when the build started: a changed file is not resumed. */
  fingerprint: text("fingerprint"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [index("guide_jobs_edition").on(t.ebookEditionId, t.isActive)]);
export const GUIDE_ENTRY_KINDS = ["person", "place", "group", "concept", "term", "event", "object", "other"] as const;
export const guideEntries = sqliteTable("guide_entries", {
  id: text("id").primaryKey(),
  buildId: text("build_id").notNull().references(() => guideJobs.buildId, { onDelete: "cascade" }),
  ebookEditionId: text("ebook_edition_id").notNull().references(() => ebookEditions.id, { onDelete: "cascade" }),
  canonicalName: text("canonical_name").notNull(),
  kind: text("kind").notNull(),
  firstOrdinal: integer("first_ordinal").notNull(),
  firstSentenceId: text("first_sentence_id").notNull(),
  firstSection: integer("first_section").notNull(),
}, (t) => [index("guide_entries_build").on(t.buildId, t.firstOrdinal)]);
export const guideAliases = sqliteTable("guide_aliases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  entryId: text("entry_id").notNull().references(() => guideEntries.id, { onDelete: "cascade" }),
  buildId: text("build_id").notNull().references(() => guideJobs.buildId, { onDelete: "cascade" }),
  surface: text("surface").notNull(),
  normalizedSurface: text("normalized_surface").notNull(),
  firstOrdinal: integer("first_ordinal").notNull(),
  /** False for a generic single word or a singular of a plural name: a local mention, never a match string. */
  isGlobalMatch: integer("is_global_match", { mode: "boolean" }).notNull().default(true),
  source: text("source", { enum: ["model", "acronym_linker"] }).notNull(),
}, (t) => [index("guide_aliases_build").on(t.buildId, t.entryId)]);
export const guideSnapshots = sqliteTable("guide_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  entryId: text("entry_id").notNull().references(() => guideEntries.id, { onDelete: "cascade" }),
  buildId: text("build_id").notNull().references(() => guideJobs.buildId, { onDelete: "cascade" }),
  chunkIndex: integer("chunk_index").notNull(),
  startOrdinal: integer("start_ordinal").notNull(),
  endOrdinal: integer("end_ordinal").notNull(),
  endSentenceId: text("end_sentence_id").notNull(),
  sectionIndex: integer("section_index").notNull(),
  coreIdentity: text("core_identity").notNull(),
  recentContext: text("recent_context").notNull(),
  dontConfuseWithJson: text("dont_confuse_with_json").notNull().default("[]"),
  salienceScore: real("salience_score").notNull().default(1),
}, (t) => [index("guide_snapshots_build").on(t.buildId, t.entryId, t.endOrdinal)]);
export const guideMentions = sqliteTable("guide_mentions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  entryId: text("entry_id").notNull().references(() => guideEntries.id, { onDelete: "cascade" }),
  buildId: text("build_id").notNull().references(() => guideJobs.buildId, { onDelete: "cascade" }),
  sentenceId: text("sentence_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  sectionIndex: integer("section_index").notNull(),
  charStart: integer("char_start").notNull(),
  charEnd: integer("char_end").notNull(),
  surface: text("surface").notNull(),
  isFirstInSection: integer("is_first_in_section", { mode: "boolean" }).notNull(),
  /** Body sections since the entry's mention before this one; null for its first. */
  sectionsSincePrior: integer("sections_since_prior"),
  salienceScore: real("salience_score").notNull().default(1),
}, (t) => [index("guide_mentions_build").on(t.buildId, t.entryId, t.ordinal)]);
export const guideSpendLog = sqliteTable("guide_spend_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["prepare", "live_ai", "jev"] }).notNull(),
  ebookEditionId: text("ebook_edition_id").references(() => ebookEditions.id, { onDelete: "set null" }),
  modelId: text("model_id"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("guide_spend_log_created").on(t.createdAt)]);
export const guideLiveCache = sqliteTable("guide_live_cache", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ebookEditionId: text("ebook_edition_id").notNull().references(() => ebookEditions.id, { onDelete: "cascade" }),
  buildId: text("build_id").references(() => guideJobs.buildId, { onDelete: "set null" }),
  normalizedQuery: text("normalized_query").notNull(),
  mode: text("mode").notNull(),
  cutoffOrdinal: integer("cutoff_ordinal").notNull(),
  answer: text("answer").notNull(),
  modelId: text("model_id"),
  mentionCount: integer("mention_count").notNull().default(0),
  createdAt: integer("created_at").notNull(),
}, (t) => [uniqueIndex("guide_live_cache_key").on(t.ebookEditionId, t.normalizedQuery, t.mode, t.cutoffOrdinal)]);
export const guideSectionTriage = sqliteTable("guide_section_triage", {
  buildId: text("build_id").notNull().references(() => guideJobs.buildId, { onDelete: "cascade" }),
  sectionIndex: integer("section_index").notNull(),
  isBody: integer("is_body", { mode: "boolean" }).notNull(),
}, (t) => [primaryKey({ columns: [t.buildId, t.sectionIndex] })]);
