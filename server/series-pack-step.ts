// Choosing a series pack (ADR 0027, #899): the series queue's pack step before a book's own search, and the Get
// audiobook sheet's pack rows (which rows are packs, which books they hold, and the owner's choice of a pack's files
// for a book the split was not certain of). The records and the import are `acquisition-packs.ts`.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sqlite } from "./db.ts";
import { languagesNamed } from "./release-language.ts";
import type { acquire as acquireFn } from "./acquisitions.ts";
import { choosePackFiles, joinPack, packChoicesForWork, packCovering, packLanguages, packWorks, PackEditionConflict, type PackBook, type PackRequest } from "./acquisition-packs.ts";
import {
  packCandidateMagnet,
  packCoverage,
  pickSeriesPack,
  searchSeriesPackCandidates,
  seriesAudioLanguage,
  type SeriesAudioCandidate,
  type SeriesAudioSearchDeps,
} from "./series-audio.ts";
import { currentUserId, requireGetMedia } from "./users.ts";
import { requireVisibleWork } from "./work-library.ts";
import { getWorkMediaState, trackWorkMediaState, workHasPlayableAudio } from "./work-media-state.ts";

/** A series' pack search runs once per user in this time, whatever the number of its books in the queue. */
export const PACK_SEARCH_EVERY_MS = 6 * 3600_000;
const packSearchedAt = new Map<string, number>();

/** Forget when each series' packs were last searched (tests). */
export function resetPackSearches() {
  packSearchedAt.clear();
}

type CatalogueVolume = { bookId: string; title: string; position: number; unreleased: number; cover: string | null; language: string | null };

function seriesVolumes(seriesId: string) {
  return sqlite
    .prepare(
      `SELECT book_id AS bookId, title, position, unreleased, cover, language FROM series_catalogue_works
        WHERE series_id = ? AND position IS NOT NULL ORDER BY position`,
    )
    .all(seriesId) as CatalogueVolume[];
}

/** A pack can be split by number only when that number identifies one compatible edition. */
function packEditions<T extends { position: number; language: string | null }>(volumes: T[], language: string): T[] {
  const compatible = volumes.filter((volume) => {
    const codes = languagesNamed(volume.language);
    return !codes.length || codes.includes(language);
  });
  const counts = new Map<number, number>();
  for (const volume of compatible) counts.set(volume.position, (counts.get(volume.position) ?? 0) + 1);
  return compatible.filter((volume) => counts.get(volume.position) === 1);
}

/**
 * The user's books of the series that wait for audio: their audio search is pending or running, they are out and
 * have no playable audio.
 */
function waitingBooks(userId: number, seriesId: string) {
  const rows = sqlite
    .prepare(
      `SELECT j.id AS jobId, j.work_id AS workId, c.book_id AS bookId, c.position, c.title, c.cover FROM series_acquisition_jobs j
         JOIN series_catalogue_works c ON c.series_id = j.series_id AND c.book_id = j.book_id
        WHERE j.user_id = ? AND j.series_id = ? AND j.kind = 'audio' AND j.status IN ('pending','searching')
          AND c.position IS NOT NULL AND c.unreleased = 0`,
    )
    .all(userId, seriesId) as { jobId: string; workId: string; bookId: string; position: number; title: string; cover: string | null }[];
  return rows.filter((row) => !workHasPlayableAudio(row.workId));
}

export type SeriesPackStepInput = {
  userId: number;
  seriesId: string;
  seriesName: string;
  author: string;
  /** The queue's job for this book, and the book. */
  jobId: string;
  bookId: string;
  workId: string;
  position: number;
  title: string;
  cover?: string | null;
  /**
   * The pack search's candidates and the pack whose download was asked for, with the queue jobs of the books it now
   * serves, this one's included when it is: the series queue keeps them as those books' search (#898).
   */
  onPackChosen?: (candidates: SeriesAudioCandidate[], chosen: SeriesAudioCandidate, jobIds: string[]) => void;
};

/**
 * The series queue's pack step (ADR 0027), before a book's own search. A pack of the series that holds the book,
 * on its way or done, takes it: no second download. Otherwise, at most once per series in `PACK_SEARCH_EVERY_MS`
 * and only while two or more books of the series wait for audio, the packs are searched; the one `pickSeriesPack`
 * takes is acquired for every waiting book it covers, and their own searches are marked done. Returns whether this
 * book is now served by a pack (its own search is then not run).
 */
export async function seriesPackStep(
  input: SeriesPackStepInput,
  acquire: typeof acquireFn,
  deps?: SeriesAudioSearchDeps,
  now: () => number = Date.now,
  /** False once the book's search was taken over (a manual release choice): nothing is acquired then. */
  mayAcquire: () => boolean = () => true,
) {
  const book: PackBook = { workId: input.workId, position: input.position, title: input.title, cover: input.cover };
  const catalogue = seriesVolumes(input.seriesId);
  const selected = catalogue.find((volume) => volume.bookId === input.bookId);
  if (!selected || selected.position !== input.position || selected.title !== input.title) return false;
  const language = seriesAudioLanguage(input.userId, input.seriesId, selected.language);
  const volumes = packEditions(catalogue, language);
  if (!volumes.some((volume) => volume.bookId === input.bookId)) return false;
  const unique = catalogue.filter((volume) => volume.position === selected.position).length === 1;
  const shared = packCovering(input.seriesId, { ...selected, language }, unique);
  if (shared) {
    try {
      await joinPack(shared.id, input.userId, book);
      return true;
    } catch (error) {
      if (error instanceof PackEditionConflict) return false;
      throw error;
    }
  }
  const eligible = new Set(volumes.map((volume) => volume.bookId));
  const waiting = waitingBooks(input.userId, input.seriesId).filter((row) => eligible.has(row.bookId));
  if (waiting.length < 2) return false;
  const key = `${input.userId}:${input.seriesId}`;
  const last = packSearchedAt.get(key);
  if (last !== undefined && now() - last < PACK_SEARCH_EVERY_MS) return false;
  packSearchedAt.set(key, now());
  const candidates = await searchSeriesPackCandidates(input.seriesName, input.author, volumes, deps);
  const ownTitles = [input.seriesName, ...volumes.map((volume) => volume.title)];
  const safe = candidates.filter((candidate) => {
    const covered = packCoverage(candidate.title, catalogue, input.seriesName);
    if (!covered || covered.some((position) => !volumes.some((volume) => volume.position === position))) return false;
    const included = catalogue.filter((volume) => covered.includes(volume.position));
    const ambiguous = included.length > covered.length || included.some((volume) => languagesNamed(volume.language).length > 1);
    const named = packLanguages(candidate, ownTitles);
    return named.length ? named.length === 1 && named[0] === language : language === "en" && !ambiguous;
  });
  const choice = pickSeriesPack(safe, volumes, input.seriesName, new Set(waiting.map((row) => row.position)), language);
  if (!choice) return false;
  const magnet = await packCandidateMagnet(choice.candidate, deps);
  if (!magnet) return false;
  const books = waiting.filter((row) => choice.wanted.includes(row.position));
  const primary = books.find((row) => row.workId === input.workId) ?? books[0];
  const [sourceLanguage] = packLanguages(choice.candidate, ownTitles);
  const pack: PackRequest = {
    seriesId: input.seriesId,
    seriesName: input.seriesName,
    releaseTitle: choice.candidate.title,
    volumes: volumes.filter((volume) => choice.covered.includes(volume.position)).map(({ position, title, bookId }) => ({ position, title, bookId, language: sourceLanguage })),
    works: books.map((row) => ({ workId: row.workId, position: row.position, title: row.title, cover: row.cover })),
  };
  if (!mayAcquire()) throw new Error("cancelled");
  let job: { id: string } | null = null;
  try {
    job = (await acquire(magnet, {
      title: choice.candidate.title,
      language: choice.candidate.language,
      author: input.author,
      cover: primary.cover ?? undefined,
      workId: primary.workId,
      narrator: choice.candidate.narrator,
      userId: input.userId,
      pack,
    })) as { id: string } | null;
  } catch (error) {
    // A rediscovered hash can prove incompatible before any write. Leave the job and choice untouched.
    if (error instanceof PackEditionConflict) return false;
    // As a book's own pick: an acquire that failed leaves its acquisition failed for the books (their Retry), and one
    // that failed before recording any still tracks the book. The other books keep their own searches.
    (deps?.log ?? console.warn)(`pack acquire: ${(error as Error).message}`);
    trackWorkMediaState(input.userId, input.workId);
    const mine = books.some((row) => row.workId === input.workId);
    // Its download was asked for this book, as a book's own pick that failed is still its chosen one.
    if (mine) input.onPackChosen?.(candidates, choice.candidate, [input.jobId]);
    return mine;
  }
  // The books the pack now serves need no search of their own. A torrent imported whole before, as one book's, did
  // not become a pack: its books keep their own searches.
  const served = new Set(job?.id ? packWorks(job.id).map((row) => row.workId) : []);
  const others = books.filter((row) => row.workId !== input.workId && served.has(row.workId)).map((row) => row.jobId);
  if (others.length)
    sqlite
      .prepare(
        `UPDATE series_acquisition_jobs SET status = 'done', error = NULL, updated_at = ?
          WHERE id IN (SELECT value FROM json_each(?)) AND status = 'pending'`,
      )
      .run(Date.now(), JSON.stringify(others));
  const mine = served.has(input.workId);
  const jobIds = [...(mine ? [input.jobId] : []), ...others];
  if (jobIds.length) input.onPackChosen?.(candidates, choice.candidate, jobIds);
  return mine;
}

/**
 * Whether the pack with this info hash (or, for a MyAnonamouse pack, the key `mam:<torrent id>`, #911), on its way or
 * done, serves the work (ADR 0027).
 */
export function packServesWork(workId: string, hash: string) {
  const mamId = /^mam:(\d+)$/.exec(hash)?.[1];
  return !!sqlite
    .prepare(
      `SELECT 1 FROM acquisition_works w JOIN acquisitions a ON a.id = w.acquisition_id
        WHERE w.work_id = ? AND ${mamId ? "a.mam_torrent_id = ?" : "lower(a.hash) = lower(?)"} AND a.status NOT IN ('error','cancelled')`,
    )
    .get(workId, mamId ?? hash);
}

/** A book of a pack as the Get sheet names it. */
export type PackBookView = { position: number; title: string; workId: string | null; hasAudio: boolean; gets: boolean };
export type PackView = { seriesId: string; seriesName: string; from: number; to: number; books: PackBookView[] };

/** The user's saved series the work is in, with their volumes and the user's works of them. */
function workSeries(userId: number, workId: string) {
  const series = sqlite
    .prepare(
      `SELECT DISTINCT u.series_id AS id, c.name FROM user_saved_series_works u JOIN series_catalogue c ON c.id = u.series_id
        WHERE u.user_id = ? AND u.work_id = ?`,
    )
    .all(userId, workId) as { id: string; name: string }[];
  return series.map((entry) => ({
    ...entry,
    volumes: sqlite
      .prepare(
        `SELECT c.book_id AS bookId, c.language, c.title, c.position, c.unreleased, c.cover, u.work_id AS workId FROM series_catalogue_works c
           LEFT JOIN user_saved_series_works u ON u.user_id = ? AND u.series_id = c.series_id AND u.book_id = c.book_id
          WHERE c.series_id = ? AND c.position IS NOT NULL ORDER BY c.position`,
      )
      .all(userId, entry.id) as (CatalogueVolume & { workId: string | null })[],
  }));
}

/** The work's series as `describePack` reads them, each volume with whether its work has playable audio: read once. */
export function packSeriesOf(userId: number, workId: string) {
  return workSeries(userId, workId).map((series) => ({
    ...series,
    volumes: series.volumes.map((volume) => ({ ...volume, hasAudio: !!volume.workId && workHasPlayableAudio(volume.workId) })),
  }));
}

/**
 * Whether a release is a pack of a series the work is in that holds the work (ADR 0027): the books it holds, and
 * which of them it gets (the work itself, and the user's other books of the series in it without audio that are
 * out). Null for any other release.
 */
export function describePack(userId: number, workId: string, title: string, seriesList = packSeriesOf(userId, workId), sourceLanguage?: string | null) {
  for (const series of seriesList) {
    const covered = packCoverage(title, series.volumes, series.name);
    const own = series.volumes.find((volume) => volume.workId === workId);
    if (!covered || !own || !covered.includes(own.position)) continue;
    const language = seriesAudioLanguage(userId, series.id, own.language);
    const editions = packEditions(series.volumes, language);
    const named = packLanguages({ title, language: sourceLanguage }, [series.name, ...series.volumes.map((volume) => volume.title)]);
    if (!editions.includes(own) || named.length > 1 || (named.length && named[0] !== language)) continue;
    const books = editions
      .filter((volume) => covered.includes(volume.position))
      .map((volume) => {
        const hasAudio = volume.hasAudio;
        return {
          view: {
            position: volume.position,
            title: volume.title,
            workId: volume.workId,
            hasAudio,
            gets: volume.workId === workId || (!!volume.workId && !hasAudio && !volume.unreleased),
          } satisfies PackBookView,
          cover: volume.cover,
          bookId: volume.bookId,
        };
      });
    if (books.length !== covered.length) continue;
    const view: PackView = { seriesId: series.id, seriesName: series.name, from: covered[0], to: covered[covered.length - 1], books: books.map((entry) => entry.view) };
    const request: PackRequest = {
      seriesId: series.id,
      seriesName: series.name,
      releaseTitle: title,
      volumes: books.map(({ view, bookId }) => ({ position: view.position, title: view.title, bookId, language: named[0] })),
      works: books
        .filter(({ view }) => view.gets && view.workId)
        .map(({ view, cover }) => ({ workId: view.workId!, position: view.position, title: view.title, cover })),
    };
    return { view, request };
  }
  return null;
}

/** Refuse a mismatched Get instead of silently importing the pack as one book. */
export function packRequestFor(userId: number, workId: string | undefined, title: string, sourceLanguage?: string | null) {
  const series = workId ? packSeriesOf(userId, workId) : [];
  const request = workId && describePack(userId, workId, title, series, sourceLanguage)?.request;
  const catalogue = series.find((entry) => request && entry.id === request.seriesId);
  if (!request || !catalogue || request.volumes.some((volume) => !volume.language &&
    catalogue.volumes.filter((entry) => entry.position === volume.position).length > 1))
    throw Object.assign(new Error("This pack does not match the selected editions."), { statusCode: 409 });
  return request;
}

const workParams = z.object({ id: z.string().min(1).max(100) });

export function registerPackRoutes(app: FastifyInstance) {
  // Which of the Get sheet's rows are packs of the book's series (ADR 0027), keyed by the release's title.
  // The Get sheet's (spec #964): every account that may get media, for a book it sees and its own saved series.
  app.post("/api/works/:id/packs/describe", async (req) => {
    requireGetMedia(req);
    const { id } = workParams.parse(req.params);
    const { titles } = z.object({ titles: z.array(z.string().max(500)).max(200).default([]) }).parse(req.body ?? {});
    const userId = currentUserId(req);
    requireVisibleWork(userId, id);
    const packs: Record<string, PackView> = {};
    const series = packSeriesOf(userId, id);
    for (const title of new Set(titles)) {
      const described = describePack(userId, id, title, series);
      if (described) packs[title] = described.view;
    }
    return { packs };
  });
  // The packs that hold the book but could not tell which of their files it is.
  app.get("/api/works/:id/pack", async (req) => {
    const { id } = workParams.parse(req.params);
    return { choices: packChoicesForWork(currentUserId(req), id) };
  });
  // The choice of a pack's files for the book, by an account the pack is a download of (`choosePackFiles`).
  app.post("/api/works/:id/pack", async (req) => {
    requireGetMedia(req);
    const { id } = workParams.parse(req.params);
    const body = z.object({ acquisitionId: z.string().min(1).max(100), units: z.array(z.string().min(1).max(2000)).min(1).max(500) }).parse(req.body ?? {});
    const userId = currentUserId(req);
    const bookId = await choosePackFiles(userId, id, body.acquisitionId, body.units);
    return { bookId, mediaState: getWorkMediaState(userId, id) };
  });
}
