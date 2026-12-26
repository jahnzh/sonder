/*
 * The library by work (#485, spec #480 "The library by work"): `GET /api/library` returns every work
 * in the user's library and `GET /api/works/<workId>` one work, in the library or not, both in the
 * `LibraryWork` shape of `src/types.ts`. `GET /api/books` (one entry per audio edition and
 * recording) stays as it is for older clients.
 *
 * Placeholder audio editions (`placeholder-edition.ts`) never leave this module: a recording is
 * listed only when its audio edition is in the user's library and is not a placeholder, and a
 * placeholder only lends its cover to a work without recordings.
 *
 * Each part is built by the code that builds it for its own route (#487): completion as the series
 * read (`work-completion.ts`), ebook files as `GET /api/ebooks`, reading sync in the summary form of
 * `GET /api/alignments`, media states as `GET /api/books`, the Hardcover block as `GET /api/books`.
 * Every field is the requesting user's, or one every user of the work sees through such a route;
 * what only the administrator sees elsewhere (a copy to the server, an acquisition's error) is
 * left out for anyone else.
 */
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";
import { db, sqlite } from "./db.ts";
import * as s from "./schema.ts";
import { z } from "zod";
import { currentUserId, listUserIds, requireAdmin, requireGetMedia, setUserSetting, userIsAdmin } from "./users.ts";
import { hardcoverForWorks, hiddenHardcoverPlaceholders } from "./hardcover.ts";
import { deliveredTracks, recordingMedia } from "./media-library.ts";
import { chapterOverrides } from "./recording-chapters.ts";
import { choiceKey, chosenCover, chosenRecordingId, editionCovers, fallbackCovers, idList, listedRecordings, storedChoices, workCovers } from "./work-cover.ts";
import { readerPlaces, workCompletions } from "./work-completion.ts";
import { rankDiscover } from "./discover-search.ts";
import { workOverrides, applyTitleEdits, applyWorkEdits, metadataOf, registerWorkMetadataRoutes } from "./work-metadata.ts";
import { ebookFile } from "./ebooks.ts";
import { listEbookSetMembers } from "./ebook-set.ts";
import { CONSENSUS_EBOOK_PREFIX, consensusEbookId, defaultEbookIds } from "./ebook-set-consensus.ts";
import { listServedAlignmentSummaries, type slimAlignmentJob } from "./alignment-transitions.ts";
import { getWorkMediaStates } from "./work-media-state.ts";
import { addWorkToLibrary, removeWorkFromLibrary, workVisibleByRule, savedSeriesIds, workVisibleTo } from "./work-library.ts";
import { keepOffOnEveryDevice } from "./device-keep.ts";
import { audiobookDbBook, authorMatches, titleMatches, workLink } from "./catalogue-links.ts";
import { CatalogueError } from "./catalogue-provider.ts";
import { languagesNamed } from "./release-language.ts";
import { catalogueWorkOrLook, catalogueWorkToAdd } from "./discover-catalogue.ts";
import { enqueueWorkSearches, retryWorkSearch, searchErrorFor } from "./series-acquisition.ts";
import { dropWorkSearches, workSearchesByWork } from "./work-search.ts";
import { addToWantToRead, copyHardcoverWantToRead, hardcoverCopyResult, removeFromWantToRead, wantToReadWorks } from "./want-to-read.ts";
import type {
  LibraryWork,
  Progress,
  ReadingSyncSummary,
  WorkEbook,
  WorkMediaState,
  WorkRecording,
  WorkResult,
  WorkSeries,
} from "../src/types.ts";
import { ownCover } from "../src/types.ts";

/**
 * A file's size on the server (null: not there) is remembered for `ttlMs`, keyed by its path: a
 * local track's source, a `media_copies` row's path, an ebook edition's source. The server writes
 * such a row only once its file is in place (`downloads.ts` renames the copy, then writes its row;
 * an upload or a finished torrent writes its tracks after the files; an ebook is written before
 * its edition row) and removes the file only with its row or after it (`media-library.ts` removes
 * a copy and its row together, `series-removal.ts` deletes the rows first), so a change made
 * through the server never meets a wrong answer here. A file added, removed or resized outside the
 * server shows within `ttlMs`. `now` is replaced by tests.
 */
export const filePresence = { ttlMs: 5_000, now: () => Date.now() };
const sizes = new Map<string, { size: number | null; checkedAt: number }>();
/** One file check behind a response: a path and the size seen (null: not there). */
type FileCheck = { path: string; size: number | null };

/** The file's size, or null when it is not there or cannot be read (as `existsSync`). */
function fileSize(path: string) {
  const now = filePresence.now();
  const known = sizes.get(path);
  if (known && now - known.checkedAt < filePresence.ttlMs) return known.size;
  let size: number | null = null;
  try {
    size = statSync(path, { throwIfNoEntry: false })?.size ?? null;
  } catch (error) {
    // As `existsSync`: a path that cannot be read counts as absent. An unexpected reason gets a line in the log.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES")
      console.warn(`library read: could not check a media file (${code ?? String(error)})`);
    size = null;
  }
  if (sizes.size >= 100_000) sizes.clear();
  sizes.set(path, { size, checkedAt: now });
  return size;
}

/** `fileSize`, with each check added to `files` so a later read can tell whether it still holds. */
function checkedFileSize(files: FileCheck[], path: string) {
  const size = fileSize(path);
  files.push({ path, size });
  return size;
}

/**
 * The user's recordings of `workIds` (`listedRecordings`) in the `WorkRecording` shape. Each file
 * check made is added to `files`.
 */
function recordingsByWork(userId: number, workIds: string[], files: FileCheck[]) {
  const rows = listedRecordings(sqlite, userId, workIds);
  const byWork = new Map<string, WorkRecording[]>();
  if (!rows.length) return byWork;
  const recordingIds = rows.map((row) => row.recordingId);
  const { tracks, onServer, faultsOf } = recordingMedia(recordingIds, (path) => checkedFileSize(files, path));
  const places = new Map(
    db
      .select()
      .from(s.userProgress)
      .where(and(eq(s.userProgress.userId, userId), inArray(s.userProgress.recordingId, recordingIds)))
      .all()
      .map((place) => [place.recordingId, place]),
  );
  // The copy queue is the administrator's (Save to server), as `/api/activity` is: a copy's
  // status, progress and error (which can name server paths) are not shown to anyone else.
  const serverCopies = userIsAdmin(userId)
    ? new Map(
        db
          .select()
          .from(s.serverDownloads)
          .where(inArray(s.serverDownloads.recordingId, recordingIds))
          .all()
          .map((copy) => [copy.recordingId, copy]),
      )
    : new Map<string, typeof s.serverDownloads.$inferSelect>();
  const editedChapters = chapterOverrides(recordingIds);
  for (const row of rows) {
    const faults = faultsOf.get(row.recordingId) ?? {};
    const delivered = deliveredTracks(tracks.get(row.recordingId) ?? [], faults, onServer, editedChapters.get(row.recordingId));
    const place = places.get(row.recordingId);
    const copy = serverCopies.get(row.recordingId);
    const progress: Progress | null = place
      ? {
          recordingId: place.recordingId,
          trackId: place.trackId,
          position: place.position,
          duration: place.duration,
          updatedAt: place.updatedAt,
        }
      : null;
    const recording: WorkRecording = {
      recordingId: row.recordingId,
      editionId: row.editionId,
      narrator: row.narrator,
      language: row.language,
      releaseTitle: row.releaseTitle,
      sourceLabel: row.sourceLabel,
      // A sample book's cover stored for another edition is no cover (#763).
      cover: ownCover(row.cover, row.editionId),
      duration: delivered.tracks.reduce((total, track) => total + track.duration, 0),
      tracks: delivered.tracks,
      serverStored: delivered.serverStored,
      faults,
      progress,
      serverCopy:
        copy && copy.status !== "ready"
          ? { status: copy.status, progress: copy.progress, error: copy.error }
          : null,
    };
    byWork.set(row.workId, [...(byWork.get(row.workId) ?? []), recording]);
  }
  return byWork;
}

/**
 * The ebook editions of `workIds` (without the consensus text of an ebook set) with their files,
 * their checks against the narration and the user's places, and the shared default of each work.
 * Each file check made is added to `files`.
 */
function ebooksByWork(userId: number, workIds: string[], files: FileCheck[]) {
  const rows = (
    sqlite
      .prepare(
        `SELECT work_id AS workId,id,format,source FROM ebook_editions
         WHERE work_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
      )
      .all(idList(workIds)) as { workId: string; id: string; format: string; source: string }[]
  ).filter((row) => row.id !== consensusEbookId(row.workId));
  const byWork = new Map<string, WorkEbook[]>();
  const chosen = new Map<string, string>();
  if (!rows.length) return { byWork, chosen };
  const places = readerPlaces(userId, workIds);
  const checks = new Map<string, WorkEbook["check"]>();
  for (const workId of new Set(rows.map((row) => row.workId)))
    for (const member of listEbookSetMembers(workId))
      checks.set(member.ebookId, { status: member.status, holdReason: member.holdReason });
  for (const row of rows) {
    const place = places.get(row.id);
    const ebook: WorkEbook = {
      id: row.id,
      format: row.format,
      ...ebookFile(row.source, (path) => checkedFileSize(files, path)),
      check: checks.get(row.id) ?? null,
      place: place ? { progression: place.progression, origin: place.origin, updatedAt: place.updatedAt } : null,
    };
    byWork.set(row.workId, [...(byWork.get(row.workId) ?? []), ebook]);
  }
  for (const [workId, ebookId] of defaultEbookIds([...byWork.keys()]))
    if (byWork.get(workId)?.some((ebook) => ebook.id === ebookId)) chosen.set(workId, ebookId);
  return { byWork, chosen };
}

/** The alignment list's summary form without steps, workers and stage times: those stay on the alignment routes. */
function readingSyncSummary(job: ReturnType<typeof slimAlignmentJob>): ReadingSyncSummary {
  const {
    anchoring: _anchoring,
    pairings: _pairings,
    sectionsDone: _sectionsDone,
    pool: _pool,
    poolErrors: _poolErrors,
    bookJob: _bookJob,
    runConfig: _runConfig,
    ctcDevice: _ctcDevice,
    ctcPrecision: _ctcPrecision,
    gpuUtilization: _gpuUtilization,
    gpuUtilizationSamples: _gpuUtilizationSamples,
    stageTimings: _stageTimings,
    elapsedSeconds: _elapsedSeconds,
    ...summary
  } = job;
  if (!summary.rebuild) return summary;
  // The new job's steps, run and workers (#538) are for the Reading sync page: the work lists its state only.
  const {
    generation: _generation,
    bookJob: _rebuildBookJob,
    poolErrors: _rebuildPoolErrors,
    coverage: _coverage,
    elapsedSeconds: _rebuildElapsedSeconds,
    createdAt: _createdAt,
    ...rebuild
  } = summary.rebuild;
  return { ...summary, rebuild };
}

/**
 * For each work, one reading sync entry per pair of one of its listed recordings and one of its
 * listed ebook editions that has a job (`alignment_jobs` holds one per pair), ordered by recording,
 * then edition.
 */
function readingSyncByWork(recordings: Map<string, WorkRecording[]>, ebooks: Map<string, WorkEbook[]>) {
  const byWork = new Map<string, ReadingSyncSummary[]>();
  const recordingIds = [...recordings.entries()].flatMap(([workId, list]) =>
    ebooks.has(workId) ? list.map((recording) => recording.recordingId) : [],
  );
  if (!recordingIds.length) return byWork;
  const jobs = new Map(listServedAlignmentSummaries(recordingIds).map((job) => [`${job.recordingId}\n${job.ebookId}`, job]));
  for (const [workId, list] of recordings)
    for (const recording of list)
      for (const ebook of ebooks.get(workId) ?? []) {
        const job = jobs.get(`${recording.recordingId}\n${ebook.id}`);
        if (job) byWork.set(workId, [...(byWork.get(workId) ?? []), readingSyncSummary(job)]);
      }
  return byWork;
}

/**
 * The series of each work on AudiobookDB (#721 part b): the series whose stored catalogue lists the work (for anyone,
 * or as this user added it) and the series its catalogue link names; the user's saved series first, then by name.
 */
function workSeriesByWork(userId: number, workIds: string[]): Map<string, WorkSeries[]> {
  const rows = sqlite
    .prepare(
      `SELECT c.work_id AS workId,c.series_id AS id,s.name,c.position,c.position_label AS positionLabel FROM series_catalogue_works c JOIN series_catalogue s ON s.id=c.series_id
         WHERE c.work_id IN (SELECT value FROM json_each(?))
       UNION SELECT u.work_id,c.series_id,s.name,c.position,c.position_label FROM user_saved_series_works u
         JOIN series_catalogue_works c ON c.series_id=u.series_id AND c.book_id=u.book_id JOIN series_catalogue s ON s.id=c.series_id
         WHERE u.user_id=? AND u.work_id IN (SELECT value FROM json_each(?))
       UNION SELECT work_id,series_id,series_name,series_sort,series_position FROM work_catalogue_links
         WHERE provider='audiobookdb' AND series_name IS NOT NULL AND work_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idList(workIds), userId, idList(workIds), idList(workIds)) as { workId: string; id: string | null; name: string; position: number | null; positionLabel: string | null }[];
  const saved = savedSeriesIds(userId);
  const byWork = new Map<string, WorkSeries[]>();
  for (const row of rows) {
    const list = byWork.get(row.workId) ?? [];
    if (list.some((entry) => (row.id ? entry.id === row.id : entry.name === row.name))) continue;
    list.push({ id: row.id, name: row.name, position: row.position, positionLabel: row.positionLabel, saved: !!row.id && saved.has(row.id) });
    byWork.set(row.workId, list);
  }
  for (const [workId, list] of byWork)
    byWork.set(workId, list.sort((a, b) => Number(b.saved) - Number(a.saved) || a.name.localeCompare(b.name)));
  return byWork;
}

/**
 * The media states of `workIds` for the user (ADR 0011, `getWorkMediaStates`) with their
 * acquisitions. The acquisition behind a state is the user's own (`user_acquisitions`), or for a
 * queued work in their library the download another account started (`shared: true`, #968), so
 * every account gets its status and progress (spec #964). Its error is the administrator's,
 * as `accountAcquisition` leaves it out: the torrent client's words can name server paths.
 */
function mediaStates(userId: number, workIds: string[]) {
  const states = getWorkMediaStates(userId, workIds);
  const acquisitionIds = [...states.values()].flatMap((state) => (state.acquisitionId ? [state.acquisitionId] : []));
  const admin = userIsAdmin(userId);
  const acquisitions = new Map(
    acquisitionIds.length
      ? (
          sqlite
            .prepare(
              `SELECT id,status,progress,error,
                 EXISTS(SELECT 1 FROM user_acquisitions u WHERE u.acquisition_id=acquisitions.id AND u.user_id=?) AS own
               FROM acquisitions WHERE id IN (SELECT value FROM json_each(?))`,
            )
            .all(userId, idList(acquisitionIds)) as { id: string; status: string; progress: number; error: string | null; own: 0 | 1 }[]
        ).map((row) => [row.id, row])
      : [],
  );
  const byWork = new Map<string, WorkMediaState>();
  for (const [workId, state] of states) {
    const job = state.acquisitionId ? acquisitions.get(state.acquisitionId) : undefined;
    byWork.set(workId, {
      state: state.state,
      holdReason: state.holdReason,
      acquisition: state.acquisitionId
        ? {
            id: state.acquisitionId,
            status: job?.status ?? null,
            progress: job?.progress ?? null,
            error: admin ? (job?.error ?? null) : null,
            // Another account's download of a book in the library (#968); left out for the user's own.
            ...(job && !job.own ? { shared: true } : {}),
          }
        : null,
    });
  }
  return byWork;
}

/**
 * Only the account's own history, even for an administrator. Rank before filtering out completed downloads,
 * so a successful or cancelled ebook transfer clears an earlier failure. Audio itself comes from mediaStates.
 */
function fileActivity(userId: number, added: ReadonlyMap<string, number>) {
  const latest = new Map<string, number>();
  const downloads = new Map<string, NonNullable<LibraryWork["ebookDownload"]>>();
  const audio = new Map<string, NonNullable<LibraryWork["additionalAudio"]>>();
  const rows = sqlite.prepare(`
    WITH transfers AS (
      SELECT a.work_id AS workId, a.kind, a.status, a.progress, a.updated_at AS updatedAt,
             ROW_NUMBER() OVER (PARTITION BY a.work_id, a.kind ORDER BY a.updated_at DESC, a.rowid DESC) AS n
      FROM user_acquisitions u JOIN acquisitions a ON a.id=u.acquisition_id
      WHERE u.user_id=@userId AND a.work_id IN (SELECT value FROM json_each(@ids))
    )
    SELECT workId, kind, status, progress, updatedAt FROM transfers WHERE n=1
    UNION ALL
    SELECT work_id, 'search', NULL, NULL, MAX(updated_at) FROM work_search_jobs
    WHERE user_id=@userId AND work_id IN (SELECT value FROM json_each(@ids)) GROUP BY work_id
  `).all({ userId, ids: idList([...added.keys()]) }) as {
    workId: string;
    kind: string | null;
    status: NonNullable<LibraryWork["ebookDownload"]>["status"] | "ready" | "cancelled" | null;
    progress: number;
    updatedAt: number;
  }[];
  for (const { workId, kind, status, progress, updatedAt } of rows) {
    // A later add should not revive an earlier failure after Remove from library.
    if (status === "error" && updatedAt < added.get(workId)!) continue;
    latest.set(workId, Math.max(latest.get(workId) ?? 0, updatedAt));
    if (status && status !== "ready" && status !== "cancelled") {
      const transfers = kind === "ebook" ? downloads : audio;
      transfers.set(workId, { status, progress });
    }
  }
  return { latest, downloads, audio };
}

/** The user's earliest library row per work, for the works in their library. */
function libraryRows(userId: number, workIds?: string[]) {
  const rows = sqlite
    .prepare(
      `SELECT e.work_id AS workId,MIN(u.added_at) AS addedAt
       FROM user_library u JOIN audio_editions e ON e.id=u.book_id
       WHERE u.user_id=? ${workIds ? "AND e.work_id IN (SELECT value FROM json_each(?))" : ""}
       GROUP BY e.work_id
       ORDER BY addedAt,e.work_id`,
    )
    .all(...(workIds ? [userId, idList(workIds)] : [userId])) as { workId: string; addedAt: number }[];
  return new Map(rows.map((row) => [row.workId, row.addedAt]));
}

/**
 * `workIds` in the `LibraryWork` shape for `userId`, in the order given; unknown ids are left out.
 * Each file check made is added to `files`.
 */
function buildWorks(userId: number, workIds: string[], hidden: Set<string>, files: FileCheck[] = [], { edits = true } = {}): LibraryWork[] {
  if (!workIds.length) return [];
  const built = buildStoredWorks(userId, workIds, hidden, files);
  // The fields the administrator edited by hand (#719) win over the stored and catalogue values, for every reader.
  return edits ? applyWorkEdits(built, savedSeriesIds(userId)) : built;
}

/** `workIds` from the stored values only, before the edits made by hand. */
function buildStoredWorks(userId: number, workIds: string[], hidden: Set<string>, files: FileCheck[]): LibraryWork[] {
  const works = new Map(
    db
      .select()
      .from(s.works)
      .where(inArray(s.works.id, workIds))
      .all()
      .map((work) => [work.id, work]),
  );
  const added = libraryRows(userId, workIds);
  const recordings = recordingsByWork(userId, workIds, files);
  const choices = storedChoices(sqlite, userId, workIds);
  const covers = fallbackCovers(sqlite, userId, workIds, hidden);
  const ownCovers = editionCovers(sqlite, userId, workIds);
  const completions = workCompletions(userId, workIds);
  const ebooks = ebooksByWork(userId, workIds, files);
  const readingSync = readingSyncByWork(recordings, ebooks.byWork);
  const states = mediaStates(userId, workIds);
  const activity = fileActivity(userId, added);
  const series = workSeriesByWork(userId, workIds);
  const hardcoverBlocks = hardcoverForWorks(userId, workIds);
  const wanted = wantToReadWorks(userId, workIds);
  const searches = workSearchesByWork(userId, workIds, (error) => searchErrorFor(userId, error));
  return workIds.flatMap((workId) => {
    const work = works.get(workId);
    if (!work) return [];
    const listed = recordings.get(workId) ?? [];
    const chosen = chosenRecordingId(
      listed.map((recording) => ({ recordingId: recording.recordingId, progress: recording.progress, faulty: !!recording.faults.recording })),
      { stored: choices.get(workId) ?? null },
    );
    const hardcover = hardcoverBlocks.get(workId) ?? null;
    const completion = completions.get(workId);
    const acquisitionUpdatedAt = activity.latest.get(workId);
    const ebookDownload = activity.downloads.get(workId);
    // An available media state deliberately omits any pending second recording (ADR 0011).
    const additionalAudio = listed.length ? activity.audio.get(workId) : undefined;
    return [
      {
        workId,
        title: work.title,
        author: work.author,
        description: work.description,
        genre: work.genre,
        year: work.year,
        // The one cover choice (#763): the chosen recording's own, else the work's, else none.
        cover: chosenCover(listed.find((recording) => recording.recordingId === chosen) ?? covers.get(workId), ownCovers.get(workId)),
        inLibrary: added.has(workId),
        addedAt: added.get(workId) ?? null,
        finished: completion?.finished ?? false,
        completionOverride: completion?.completionOverride ?? null,
        chosenRecordingId: chosen,
        recordings: listed,
        chosenEbookId: ebooks.chosen.get(workId) ?? null,
        ebooks: ebooks.byWork.get(workId) ?? [],
        readingSync: readingSync.get(workId) ?? [],
        series: series.get(workId) ?? [],
        mediaState: states.get(workId) ?? null,
        ...(acquisitionUpdatedAt != null ? { acquisitionUpdatedAt } : {}),
        ...(ebookDownload ? { ebookDownload } : {}),
        ...(additionalAudio ? { additionalAudio } : {}),
        hardcover,
        wantToRead: wanted.has(workId),
        // The searches Add to library queued for the user (#965), and another account's that waits or runs for a work in
        // the library (#968); the field is left out when there is none.
        ...(searches.has(workId) ? { searches: searches.get(workId) } : {}),
      },
    ];
  });
}

/** Every work in the user's library, the earliest added first. */
function libraryWorks(userId: number, files: FileCheck[]): LibraryWork[] {
  return buildWorks(userId, [...libraryRows(userId).keys()], hiddenHardcoverPlaceholders(userId), files);
}

/**
 * One work for `userId`, in the library or not; null when it does not exist or when the user may
 * not see it (`workVisibleTo`: every audio edition it has is a placeholder hidden from them and it
 * has no ebook edition).
 */
function libraryWork(userId: number, workId: string): LibraryWork | null {
  const hidden = hiddenHardcoverPlaceholders(userId);
  if (!workVisibleTo(userId, workId, hidden)) return null;
  return buildWorks(userId, [workId], hidden)[0] ?? null;
}

/**
 * The work an older build's address `work-hc-<n>` names (ADR 0022, kept for those addresses since Hardcover's removal,
 * #721): the work the stored `hardcover_links` match to Hardcover book `n` that the user may see, one in their library
 * first, else the work `work-hc-<n>` itself; null when there is none they may see. Hardcover is never asked.
 */
function storedHardcoverWork(userId: number, workId: string): string | null {
  const match = /^work-hc-([1-9][0-9]{0,14})$/.exec(workId);
  if (!match) return null;
  const hidden = hiddenHardcoverPlaceholders(userId);
  const linked = sqlite
    .prepare(
      `SELECT l.work_id FROM hardcover_links l JOIN works w ON w.id=l.work_id WHERE l.book_id=?
       ORDER BY EXISTS(SELECT 1 FROM audio_editions e JOIN user_library u ON u.book_id=e.id
         WHERE e.work_id=l.work_id AND u.user_id=?) DESC,w.rowid`,
    )
    .pluck()
    .all(Number(match[1]), userId) as string[];
  return [...linked, workId].find((candidate) => workVisibleTo(userId, candidate, hidden)) ?? null;
}

/**
 * The work the one-work read answers for `workId` (ADR 0022): the work itself when the user may
 * see it; for a catalogue id (`work-abdb-<id>`, `work-ol-<id>`), the work linked to that book, else the
 * provider's answer; for an older build's `work-hc-<n>`, the work stored as matched to it (`storedHardcoverWork`;
 * Hardcover itself is no longer asked, #721); otherwise null.
 */
async function workOrLook(userId: number, workId: string) {
  const work = libraryWork(userId, workId);
  if (work) return work;
  // A catalogue book (#721): the work linked to it, else the provider's answer.
  const catalogue = await catalogueWorkOrLook(userId, workId);
  if (catalogue) return "look" in catalogue ? catalogue.look : libraryWork(userId, catalogue.workId);
  const stored = storedHardcoverWork(userId, workId);
  return stored ? libraryWork(userId, stored) : null;
}

/**
 * The work Add to library adds for `workId` (ADR 0022): the work itself when the user may see it;
 * for a catalogue id, the work linked to that book or the one Add makes (`catalogueWorkToAdd`); null
 * when there is none.
 */
async function workToAdd(userId: number, workId: string): Promise<string | null> {
  if (workVisibleTo(userId, workId)) return workId;
  return (await catalogueWorkToAdd(userId, workId)) ?? storedHardcoverWork(userId, workId);
}

/** At most this many works answer `GET /api/works`. */
export const WORK_RESULTS_LIMIT = 30;

/** What `GET /api/works` reads of each work on the server, for one user. */
type CatalogueRow = {
  seq: number;
  id: string;
  title: string;
  author: string;
  year: number;
  editions: string;
  hasAudiobook: 0 | 1;
  hasEbook: 0 | 1;
  inLibrary: 0 | 1;
  hardcoverId: number | null;
};

/** Every work on the server with what `GET /api/works` needs of it for `userId`. */
function catalogue(userId: number) {
  return sqlite
    .prepare(
      `SELECT w.rowid AS seq,w.id,w.title,w.author,w.year,
         (SELECT json_group_array(e.id) FROM audio_editions e WHERE e.work_id=w.id) AS editions,
         EXISTS(SELECT 1 FROM audio_editions e JOIN recordings r ON r.edition_id=e.id
           JOIN tracks t ON t.recording_id=r.id WHERE e.work_id=w.id) AS hasAudiobook,
         EXISTS(SELECT 1 FROM ebook_editions b WHERE b.work_id=w.id AND substr(b.id,1,length(@consensus))<>@consensus) AS hasEbook,
         EXISTS(SELECT 1 FROM audio_editions e JOIN user_library u ON u.book_id=e.id
           WHERE e.work_id=w.id AND u.user_id=@userId) AS inLibrary,
         (SELECT l.book_id FROM hardcover_links l WHERE l.work_id=w.id) AS hardcoverId
       FROM works w`,
    )
    .all({ userId, consensus: CONSENSUS_EBOOK_PREFIX }) as CatalogueRow[];
}

const titleOrder = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/**
 * Discover's read of the server's works (#573; spec #572, "What the server answers and accepts").
 * With `query`: visible matches by relevance, then library membership and title. Without: the works the user may see that are not in their library and that have a
 * file (a recording with a track, or an ebook edition), the newest work on the server first. A book
 * with a file that an account has is in every account's library unless the account removed it
 * (`one-library.ts`, #968), so these are the books no account has and the ones the user removed; adding
 * one puts it in the user's library, and in every other account's that has not removed it. At most
 * `WORK_RESULTS_LIMIT`.
 */
export function serverWorks(userId: number, query: string | null): WorkResult[] {
  const hidden = hiddenHardcoverPlaceholders(userId);
  const visible = applyTitleEdits(catalogue(userId)).filter((row) =>
    workVisibleByRule(JSON.parse(row.editions) as string[], hidden, row.hasEbook === 1),
  );
  let chosen: CatalogueRow[];
  if (query) {
    const ids = visible.map((row) => row.id);
    const series = workSeriesByWork(userId, ids);
    const overrides = workOverrides(ids);
    const languages = new Map<string, string[]>();
    for (const edition of sqlite.prepare("SELECT id,work_id,language FROM audio_editions WHERE language IS NOT NULL").all() as { id: string; work_id: string; language: string }[]) {
      if (!hidden.has(edition.id)) languages.set(edition.work_id, [...(languages.get(edition.work_id) ?? []), edition.language]);
    }
    chosen = rankDiscover(query, visible, (row) => {
      const edited = overrides.get(row.id)?.series;
      const entries = Array.isArray(edited) ? edited : series.get(row.id) ?? [];
      return { names: [row.title, row.author, ...entries.map((entry) => entry.name)], languages: languages.get(row.id) ?? [] };
    }, {
      tieBreak: (a, b) => b.inLibrary - a.inLibrary || titleOrder.compare(a.title, b.title) || a.seq - b.seq,
    });
  } else
    chosen = visible
      .filter((row) => !row.inLibrary && (row.hasAudiobook || row.hasEbook))
      .sort((a, b) => b.seq - a.seq);
  chosen = chosen.slice(0, WORK_RESULTS_LIMIT);
  const covers = workCovers(sqlite, userId, chosen.map((row) => row.id), hidden);
  const wanted = wantToReadWorks(userId, chosen.map((row) => row.id));
  return chosen.map((row) => ({
    workId: row.id,
    title: row.title,
    author: row.author,
    year: row.year,
    cover: covers.get(row.id)?.cover ?? "",
    inLibrary: row.inLibrary === 1,
    hasAudiobook: row.hasAudiobook === 1,
    hasEbook: row.hasEbook === 1,
    hardcoverId: row.hardcoverId,
    wantToRead: wanted.has(row.id),
  }));
}

/**
 * The library reads user_settings (recording choices), never global settings. Sessions authenticate
 * the request before we look up the account's body. Count writes to those two unrelated tables on
 * this connection only. All other tables, including new ones, invalidate by default.
 */
function watchLibraryChanges() {
  sqlite.transaction(() => {
    sqlite.exec("CREATE TEMP TABLE library_ignored_writes(n INTEGER NOT NULL); INSERT INTO library_ignored_writes VALUES(0)");
    for (const table of ["settings", "sessions"]) {
      for (const action of ["INSERT", "UPDATE", "DELETE"]) {
        // REPLACE's implicit delete isn't in total_changes(). If recursive triggers are enabled
        // it fires DELETE anyway, so conservatively count all deletes as changes in that mode.
        const guard = action === "DELETE" ? "WHEN NOT (SELECT recursive_triggers FROM pragma_recursive_triggers)" : "";
        sqlite.exec(`CREATE TEMP TRIGGER library_ignore_${table}_${action} AFTER ${action} ON main.${table}
          ${guard} BEGIN UPDATE library_ignored_writes SET n=n+1; END`);
      }
    }
  })();
  // Each ignored row and its counter update contribute one change apiece. On rollback SQLite
  // restores the counter but total_changes() stays higher, so the next read safely rebuilds.
  return sqlite.prepare<[], number>("SELECT total_changes() - 2*n FROM temp.library_ignored_writes").pluck();
}

let libraryChanges: ReturnType<typeof watchLibraryChanges> | undefined;
function databaseVersion() {
  // Never cache an uncommitted snapshot. Writes on other connections always invalidate via data_version.
  if (sqlite.inTransaction) return null;
  libraryChanges ??= watchLibraryChanges();
  return `${sqlite.pragma("data_version", { simple: true })}:${libraryChanges.get()}`;
}

/** The last library read per user: its body and tag hold while no relevant row or file changed. */
type LibraryRead = { database: string; files: FileCheck[]; body: string; tag: string };
const libraryReads = new Map<number, LibraryRead>();
/** Process totals for profiling cache misses without logging accounts, titles or file paths. */
export const libraryReadCounts = { cold: 0, database: 0, file: 0, hit: 0 };

/**
 * The user's library as a response body and entity tag. A poll of an unchanged library costs a
 * look at the database's change counters and the remembered file checks (`filePresence`); a relevant
 * change rebuilds the body, and the tag is the body's, so it changes exactly when the body does.
 */
function libraryRead(userId: number) {
  const database = databaseVersion();
  const last = database === null ? undefined : libraryReads.get(userId);
  if (!last) libraryReadCounts.cold++;
  else if (last.database !== database) libraryReadCounts.database++;
  else if (last.files.every((file) => fileSize(file.path) === file.size)) {
    libraryReadCounts.hit++;
    return last;
  } else libraryReadCounts.file++;
  const files: FileCheck[] = [];
  const body = JSON.stringify(libraryWorks(userId, files));
  const read = { files, body, tag: entityTag(userId, body) };
  if (database !== null) libraryReads.set(userId, { ...read, database });
  return read;
}

/** Per user: two users with the same library get different tags. */
function entityTag(userId: number, body: string) {
  return `"${createHash("sha256").update(`${userId}\n${body}`).digest("hex").slice(0, 32)}"`;
}

/**
 * Whether `If-None-Match` names `tag`. Compared weakly (RFC 9110), and a tag the reverse proxy's
 * compression marked with its encoding (`"<tag>-gzip"`) still counts.
 */
function matchesTag(header: string | string[] | undefined, tag: string) {
  if (!header) return false;
  const bare = tag.slice(1, -1);
  const names = [bare, `${bare}-gzip`, `${bare}-zstd`, `${bare}-br`];
  return String(header)
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "*" || names.includes(part.replace(/^W\//, "").replace(/^"|"$/g, "")));
}

/**
 * The Edit page's answer (#719) for the administrator: each field's value, the source's and the edited ones; null when
 * the work does not exist or they may not see it.
 */
export function workMetadata(userId: number, workId: string) {
  const hidden = hiddenHardcoverPlaceholders(userId);
  if (!workVisibleTo(userId, workId, hidden)) return null;
  const raw = buildWorks(userId, [workId], hidden, [], { edits: false })[0];
  return raw ? metadataOf(raw, savedSeriesIds(userId)) : null;
}

// Series imports can have a link but no description. Only the opened book needs a live detail
// (catalogue_cache deliberately strips descriptions). Recheck edits, membership and the link after I/O.
function descriptionTarget(userId: number, workId: string) {
  // Check the current role again after the provider answers, even if the request began as admin.
  if (!userIsAdmin(userId)) return null;
  const work = libraryWork(userId, workId);
  if (!work?.inLibrary || work.description.trim() || work.details?.edited.includes("description")) return null;
  const link = workLink(workId);
  if (link?.provider !== "audiobookdb") return null;
  const evidence = sqlite.prepare(
    `SELECT language FROM series_catalogue_works WHERE provider='audiobookdb' AND book_id=? AND work_id=?
     UNION SELECT language FROM audio_editions WHERE work_id=?
     UNION SELECT l.language FROM recording_release_links l
       JOIN recordings r ON r.id=l.recording_id JOIN audio_editions e ON e.id=r.edition_id WHERE e.work_id=?`,
  ).pluck().all(link.id, workId, workId, workId) as (string | null)[];
  const languages = new Set([work.details?.language, ...evidence].flatMap(languagesNamed));
  if (languages.size !== 1) return null;
  return { work, bookId: link.id, language: [...languages][0] };
}

async function fillDescription(userId: number, workId: string, bookId: string) {
  try {
    const book = await audiobookDbBook(bookId, { fresh: true, priority: "background" });
    if (book.id !== bookId || !book.description?.trim()) return false;
    const target = descriptionTarget(userId, workId);
    if (!target || target.bookId !== bookId || !titleMatches(target.work.title, book.title, book.authors) ||
        !authorMatches(target.work.author, book.authors)) return false;
    // The synopsis is book-wide. Do not guess between translations or across conflicting editions.
    const languages = new Set(book.languages.flatMap(languagesNamed));
    if (languages.size !== 1 || !languages.has(target.language)) return false;
    // Match the exact blank checked with JS trim above, including tabs, newlines and non-breaking spaces.
    return sqlite.prepare(`UPDATE works SET description=? WHERE id=? AND description=?
      AND NOT EXISTS (SELECT 1 FROM work_metadata_overrides WHERE work_id=works.id AND field='description')`)
      .run(book.description, workId, target.work.description).changes > 0;
  } catch (error) {
    if (error instanceof CatalogueError) return false;
    throw error;
  }
}

export function registerLibraryWorks(app: FastifyInstance) {
  const lookups = new Map<string, { until: number; result: Promise<boolean> }>();
  app.post("/api/works/:workId/description", async (req) => {
    requireAdmin(req);
    const { workId } = req.params as { workId: string };
    const userId = currentUserId(req);
    const target = descriptionTarget(userId, workId);
    if (!target) return { filled: false };
    // Share simultaneous opens and bound retries when a provider has no usable description.
    const now = Date.now();
    for (const [key, lookup] of lookups) if (lookup.until <= now) lookups.delete(key);
    const key = JSON.stringify([workId, target.bookId]);
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = { until: now + 60 * 60 * 1000, result: fillDescription(userId, workId, target.bookId) };
      lookups.set(key, lookup);
    }
    return { filled: await lookup.result };
  });
  registerWorkMetadataRoutes(app, workMetadata);
  /**
   * Discover's works (#573, `serverWorks`): `{ works: WorkResult[] }`. `q` is 2 to 150 characters
   * once trimmed; an empty or absent `q` answers the works before a search.
   */
  app.get("/api/works", async (req) => {
    const { q } = z
      .object({ q: z.string().trim().max(150).refine((text) => text.length !== 1, "Type at least two characters.").optional() })
      .parse(req.query ?? {});
    return { works: serverWorks(currentUserId(req), q || null) };
  });
  app.get("/api/library", async (req, reply) => {
    const { body, tag } = libraryRead(currentUserId(req));
    reply.header("ETag", tag).header("Cache-Control", "private, no-cache");
    if (matchesTag(req.headers["if-none-match"], tag)) return reply.code(304).send();
    return reply.type("application/json; charset=utf-8").send(body);
  });
  /**
   * One work (#485), in the library or not. A catalogue id with no work the user may see is answered
   * from the provider (ADR 0022, `workOrLook`), or as the work linked to it.
   */
  app.get("/api/works/:workId", async (req, reply) => {
    const { workId } = req.params as { workId: string };
    const work = await workOrLook(currentUserId(req), workId);
    if (!work) return reply.code(404).send({ error: "This book could not be found." });
    return work;
  });
  /**
   * The user's chosen recording of a work (#488), the same on all their devices. Only one of the
   * user's recordings of that work (`listedRecordings`) can be chosen. Answers the work as the
   * one-work read does.
   */
  app.put("/api/works/:workId/recording", async (req, reply) => {
    const userId = currentUserId(req);
    const { workId } = req.params as { workId: string };
    const { recordingId } = z.object({ recordingId: z.string().min(1).max(300) }).parse(req.body ?? {});
    if (!db.select({ id: s.works.id }).from(s.works).where(eq(s.works.id, workId)).get())
      return reply.code(404).send({ error: "This book could not be found." });
    if (!listedRecordings(sqlite, userId, [workId]).some((row) => row.recordingId === recordingId))
      return reply.code(400).send({ error: "Choose one of the recordings of this book in your library." });
    setUserSetting(userId, choiceKey(workId), recordingId);
    return libraryWork(userId, workId);
  });
  /**
   * Add to library and Remove from library by work (#527, `work-library.ts`). Both take no body
   * (an empty JSON body is accepted too) and answer `{ ok: true }`; a work the user may not see
   * answers 404 as `GET /api/works/<workId>` does. A work with no audio edition joins the library
   * through the placeholder `PUT` makes for it (#555). `PUT` answers `workId` too, the work that was
   * added: for a catalogue id of a book not on the server, the work Add made or linked for it first
   * (ADR 0022, `workToAdd`), which differs when the administrator's add linked the book to an existing
   * work with the same title and author.
   *
   * A work that joins the library by this `PUT`, for an account that may get media, has its searches queued
   * (#965, `enqueueWorkSearches`): the audiobook's when it has no playable audio, the ebook's when it has no ebook
   * the reader opens. A work already in the library queues nothing, and neither does Want to read. Get on a book
   * outside the library adds it first with `{ "getting": "audio" | "ebook" }`, the file the user is choosing by hand:
   * that kind queues no search, the other is still searched. A body without it, or none (an older build), queues
   * both. `DELETE` drops the user's waiting searches for the work.
   */
  app.put("/api/works/:workId/library", async (req, reply) => {
    const userId = currentUserId(req);
    const { workId } = req.params as { workId: string };
    const added = await workToAdd(userId, workId);
    if (!added) return reply.code(404).send({ error: "This book could not be found." });
    const getting = z.object({ getting: z.enum(["audio", "ebook"]) }).safeParse(req.body ?? {});
    if (addWorkToLibrary(userId, added)) enqueueWorkSearches(userId, added, getting.success ? getting.data.getting : null);
    return { ok: true, workId: added };
  });
  app.delete("/api/works/:workId/library", async (req, reply) => {
    const userId = currentUserId(req);
    const { workId } = req.params as { workId: string };
    if (!workVisibleTo(userId, workId)) return reply.code(404).send({ error: "This book could not be found." });
    removeWorkFromLibrary(userId, workId);
    dropWorkSearches(userId, workId);
    // Keep on this device goes off for the work on every device of the user (#549).
    keepOffOnEveryDevice(userId, workId);
    return { ok: true };
  });
  /**
   * Retry on the Book page's Audiobook or Ebook row (#965): the caller's own failed search for the work waits in the
   * queue again (`retryWorkSearch`), for every account that may get media (spec #964). No body is needed; a search
   * that has not failed answers 409, and another account's search reads as none (404).
   */
  app.post("/api/works/:workId/searches/:kind/retry", async (req) => {
    requireGetMedia(req);
    const { workId, kind } = z.object({ workId: z.string().min(1), kind: z.enum(["audio", "ebook"]) }).parse(req.params);
    retryWorkSearch(currentUserId(req), workId, kind);
    return { ok: true };
  });
  /**
   * Want to read (#721 part c1, `want-to-read.ts`), the user's own. `PUT` puts the work on it and,
   * when it is not in the library, adds it first as `PUT /api/works/<workId>/library` does (a book
   * not on the server through the work Add to library makes for it; a book without media through its
   * placeholder); it answers `workId`, the work that was put on it. `DELETE` takes it off and leaves
   * it in the library. Neither needs a body (an empty JSON body is accepted); a work the user may not
   * see answers 404.
   */
  app.put("/api/works/:workId/want-to-read", async (req, reply) => {
    const userId = currentUserId(req);
    const { workId } = req.params as { workId: string };
    const added = await workToAdd(userId, workId);
    if (!added) return reply.code(404).send({ error: "This book could not be found." });
    addToWantToRead(userId, added);
    return { ok: true, workId: added };
  });
  app.delete("/api/works/:workId/want-to-read", async (req, reply) => {
    const userId = currentUserId(req);
    const { workId } = req.params as { workId: string };
    if (!workVisibleTo(userId, workId)) return reply.code(404).send({ error: "This book could not be found." });
    removeFromWantToRead(userId, workId);
    return { ok: true };
  });
  /** The user's own result of the one-time copy of Hardcover's Want to read shelf; `copy` is null before it ran. */
  app.get("/api/want-to-read/hardcover-copy", async (req) => ({ copy: hardcoverCopyResult(currentUserId(req)) }));
  /**
   * The administrator's action: the one-time copy of Hardcover's Want to read shelf
   * (`copyHardcoverWantToRead`) for one user (`userId`) or, with no body, for every user. Each user's
   * copy runs once. Only the administrator's own entry names works and unmatched books; another
   * user's says only whether it ran, so the answer tells him nothing of their books.
   */
  app.post("/api/want-to-read/hardcover-copy", async (req, reply) => {
    requireAdmin(req);
    const self = currentUserId(req);
    const { userId } = z.object({ userId: z.number().int().positive().optional() }).parse(req.body ?? {});
    const users = userId === undefined ? listUserIds() : listUserIds().filter((id) => id === userId);
    if (userId !== undefined && !users.length) return reply.code(404).send({ error: "This user could not be found." });
    return {
      results: users.map((id) => {
        const copy = copyHardcoverWantToRead(id);
        return id === self ? { userId: id, ...copy } : { userId: id, ran: copy.ran };
      }),
    };
  });
}
