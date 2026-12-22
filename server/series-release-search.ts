import { sqlite } from "./db.ts";
import {
  acquire as defaultAcquire,
  activeWorkAcquisition,
  joinWorkDownload,
  replacePreviousAcquisition,
  type ReplacePreviousResult,
} from "./acquisitions.ts";
import { accountRemovedWork } from "./one-library.ts";
import { addWorkToLibrary } from "./work-library.ts";
import {
  abbMagnet,
  abbRelease,
  abbReleaseSearch,
  getSecret,
  prowlarrMagnet,
  prowlarrRelease,
  prowlarrReleaseSearch,
} from "./services.ts";
import {
  getWorkMediaState,
  workHasPlayableAudio,
  type WorkMediaState,
} from "./work-media-state.ts";
import {
  assertCanAcquireMedia,
  beginManualSeriesReleaseClaim,
  enterSeriesWorkAcquire,
  finalizeManualSeriesReleaseClaim,
  leaveSeriesWorkAcquire,
  restoreManualSeriesReleaseClaim,
  seriesWorkAcquisitions,
} from "./series-acquisition.ts";
import { mam, mamAudiobookRelease, mamConfigured, mamLink } from "./sources/myanonamouse.ts";

export type SeriesReleaseSourceError = {
  source: "abb" | "prowlarr" | "mam";
  label: string;
  error: string;
};

export type SeriesReleaseSearchDeps = {
  abbReleaseSearch?: typeof abbReleaseSearch;
  prowlarrReleaseSearch?: typeof prowlarrReleaseSearch;
  abbRelease?: typeof abbRelease;
  abbMagnet?: typeof abbMagnet;
  prowlarrRelease?: typeof prowlarrRelease;
  prowlarrMagnet?: typeof prowlarrMagnet;
  /** MyAnonamouse's audiobooks for the words (#911); absent: the saved session's, when one is saved. */
  mamReleaseSearch?: (q: string) => Promise<ReturnType<typeof mamAudiobookRelease>[]>;
  acquire?: typeof defaultAcquire;
  replacePreviousAcquisition?: typeof replacePreviousAcquisition;
};

let deps: SeriesReleaseSearchDeps = {};

// Slugs must come from a recent server-side search (same pattern as prowlarrLinks).
const ABB_SEARCH_CACHE_MS = 6 * 3600_000;
const abbSearchSlugs = new Map<string, number>();

export function rememberAbbSlugs(results: { id: string }[]) {
  const expires = Date.now() + ABB_SEARCH_CACHE_MS;
  for (const release of results) abbSearchSlugs.set(release.id, expires);
  for (const [slug, expiry] of abbSearchSlugs)
    if (expiry <= Date.now() || abbSearchSlugs.size > 5000) abbSearchSlugs.delete(slug);
}

function requireAbbSlugFromSearch(slug: string) {
  const expires = abbSearchSlugs.get(slug);
  if (!expires || expires <= Date.now())
    throw new Error(
      "This search result has expired. Search again and choose the release.",
    );
}

/** What a recent MAM search said of its rows (narrator, language), for the Get of one (`mam-<id>` and its torrent id). */
const mamRows = new Map<string, { narrator: string | null; language: string | null; expires: number }>();
function rememberMamRows(rows: { id: string; narrator: string | null; language: string | null }[]) {
  const expires = Date.now() + ABB_SEARCH_CACHE_MS;
  for (const row of rows) mamRows.set(row.id.replace(/^mam-/, ""), { narrator: row.narrator, language: row.language, expires });
  for (const [id, row] of mamRows) if (row.expires <= Date.now() || mamRows.size > 5000) mamRows.delete(id);
}

const mamSearchDefault = async (q: string) => (await mam().search(q, "audio")).results.map(mamAudiobookRelease);

export function setSeriesReleaseSearchDeps(overrides: SeriesReleaseSearchDeps) {
  deps = { ...deps, ...overrides };
}

export function resetSeriesReleaseSearchDeps() {
  deps = {};
  abbSearchSlugs.clear();
  mamRows.clear();
}

export function savedSeriesWork(
  userId: number,
  seriesId: string,
  bookId: string,
) {
  const row = sqlite
    .prepare(
      `SELECT w.work_id AS workId, w.title, c.author
       FROM user_saved_series_works u
       JOIN series_catalogue_works w ON w.series_id=u.series_id AND w.book_id=u.book_id
       JOIN series_catalogue c ON c.id=u.series_id
       WHERE u.user_id=? AND u.series_id=? AND u.book_id=?`,
    )
    .get(userId, seriesId, bookId) as
    | { workId: string; title: string; author: string | null }
    | undefined;
  if (!row) throw new Error("This series work could not be found.");
  return row;
}

export function defaultReleaseSearchQuery(
  title: string,
  author: string | null,
) {
  const parts = [title.trim(), author?.trim()].filter(Boolean);
  return parts.join(" ");
}

export async function searchSeriesWorkReleases(
  userId: number,
  seriesId: string,
  bookId: string,
  query: string,
  page = 1,
) {
  assertCanAcquireMedia(userId);
  savedSeriesWork(userId, seriesId, bookId);
  const q = query.trim();
  if (q.length < 2) throw new Error("Enter at least two characters to search.");
  const abbSearch = deps.abbReleaseSearch ?? abbReleaseSearch;
  const prowlarrSearchFn = deps.prowlarrReleaseSearch ?? prowlarrReleaseSearch;
  const sourceErrors: SeriesReleaseSourceError[] = [];
  let results: Awaited<ReturnType<typeof abbReleaseSearch>>["results"] = [];
  let nextPage: number | null = null;
  try {
    const abb = await abbSearch(q, page);
    results = abb.results.map((release) => ({
      ...release,
      source: "abb" as const,
    }));
    rememberAbbSlugs(abb.results);
    nextPage = abb.nextPage;
  } catch (error) {
    sourceErrors.push({
      source: "abb",
      label: "AudioBookBay",
      error: (error as Error).message,
    });
  }
  if (page === 1 && getSecret("prowlarr")) {
    try {
      const prowlarr = await prowlarrSearchFn(q);
      results = [
        ...results,
        ...prowlarr.results.map((release) => ({
          ...release,
          source: "prowlarr" as const,
        })),
      ];
    } catch (error) {
      sourceErrors.push({
        source: "prowlarr",
        label: "Prowlarr",
        error: (error as Error).message,
      });
    }
  }
  // MyAnonamouse (#911), once for the words: its rows come first after TorBox's cached ones in the sheet.
  const mamSearchFn = deps.mamReleaseSearch ?? (mamConfigured() ? mamSearchDefault : null);
  if (page === 1 && mamSearchFn) {
    try {
      const rows = await mamSearchFn(q);
      rememberMamRows(rows);
      results = [...rows.map((release) => ({ ...release, source: "mam" as const })), ...results];
    } catch (error) {
      sourceErrors.push({ source: "mam", label: "MyAnonamouse", error: (error as Error).message });
    }
  }
  return { results, sourceErrors, nextPage };
}

export async function selectSeriesWorkRelease(
  userId: number,
  seriesId: string,
  bookId: string,
  input: {
    source: "abb" | "prowlarr" | "mam";
    id: string;
    replaceActive?: boolean;
    confirmExistingAudio?: boolean;
  },
  acquire: typeof defaultAcquire = deps.acquire ?? defaultAcquire,
) {
  assertCanAcquireMedia(userId);
  const work = savedSeriesWork(userId, seriesId, bookId);
  const previous = activeWorkAcquisition(userId, work.workId);
  if (previous && !input.replaceActive)
    throw Object.assign(
      new Error(
        "An active download is in progress for this work. Replace it or cancel your new selection.",
      ),
      { statusCode: 409, code: "active_download" },
    );
  // A release chosen by hand (#968): a book the user removed is in their library again, and a download another
  // account started for it is joined, so no second one starts (`joinWorkDownload`).
  const restore = accountRemovedWork(userId, work.workId);
  const joined = previous ? null : joinWorkDownload(userId, work.workId);
  if (joined) {
    if (restore) addWorkToLibrary(userId, work.workId);
    return {
      acquisition: joined,
      mediaState: getWorkMediaState(userId, work.workId) as WorkMediaState,
      seriesAcquisition: seriesWorkAcquisitions(userId, seriesId, bookId, work.workId, false),
      replaceResult: null,
    };
  }
  if (workHasPlayableAudio(work.workId) && !input.confirmExistingAudio)
    throw Object.assign(
      new Error(
        "This work already has playable audio. Confirm before downloading another release.",
      ),
      { statusCode: 409, code: "existing_audio" },
    );

  let magnet: string;
  let acquireSucceeded = false;
  let claim!: ReturnType<typeof beginManualSeriesReleaseClaim>;
  let heldAcquire = false;
  let metadata: {
    title?: string;
    author?: string;
    cover?: string;
    language?: string | null;
    narrator?: string | null;
  };
  try {
    if (!enterSeriesWorkAcquire(userId, work.workId))
      throw Object.assign(
        new Error(
          "A release selection is already in progress for this work. Wait for it to finish.",
        ),
        { statusCode: 409, code: "select_in_progress" },
      );
    heldAcquire = true;
    claim = beginManualSeriesReleaseClaim(userId, work.workId);
    if (input.source === "mam") {
      // Its torrent id: `mam-<id>` from a search's row, the bare id from the queue's stored candidate.
      const torrentId = /^(?:mam-)?(\d{1,12})$/.exec(input.id)?.[1];
      if (!torrentId) throw Object.assign(new Error("This MyAnonamouse release could not be found. Search again."), { statusCode: 400 });
      const row = mamRows.get(torrentId);
      magnet = mamLink(torrentId);
      metadata = { title: work.title, author: work.author ?? undefined, language: row?.language ?? null, narrator: row?.narrator ?? null };
    } else if (input.source === "prowlarr") {
      const link = (deps.prowlarrRelease ?? prowlarrRelease)(input.id);
      magnet = await (deps.prowlarrMagnet ?? prowlarrMagnet)(input.id);
      metadata = {
        title: work.title,
        author: work.author ?? undefined,
      };
      if (!metadata.title) metadata.title = link.title;
    } else {
      requireAbbSlugFromSearch(input.id);
      const release = await (deps.abbRelease ?? abbRelease)(input.id);
      magnet = await (deps.abbMagnet ?? abbMagnet)(input.id);
      metadata = {
        title: release.title,
        author: release.author ?? work.author ?? undefined,
        cover: release.cover,
        language: release.language,
        narrator: release.narrator,
      };
    }

    const job = await acquire(magnet, {
      ...metadata,
      workId: work.workId,
      userId,
    });
    acquireSucceeded = true;
    if (restore) addWorkToLibrary(userId, work.workId);

    let replaceResult: ReplacePreviousResult | null = null;
    if (previous && input.replaceActive) {
      const replace =
        deps.replacePreviousAcquisition ?? replacePreviousAcquisition;
      replaceResult = await replace(userId, previous.id, magnet);
    }

    finalizeManualSeriesReleaseClaim(
      userId,
      seriesId,
      bookId,
      work.workId,
    );
    return {
      acquisition: job,
      mediaState: getWorkMediaState(userId, work.workId) as WorkMediaState,
      seriesAcquisition: seriesWorkAcquisitions(
        userId,
        seriesId,
        bookId,
        work.workId,
        false,
      ),
      replaceResult,
    };
  } catch (error) {
    if (claim?.claimed && !acquireSucceeded)
      restoreManualSeriesReleaseClaim(claim);
    else if (claim?.claimed && acquireSucceeded)
      finalizeManualSeriesReleaseClaim(
        userId,
        seriesId,
        bookId,
        work.workId,
      );
    throw error;
  } finally {
    if (heldAcquire) leaveSeriesWorkAcquire(userId, work.workId);
  }
}
