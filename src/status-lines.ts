/**
 * The one line every screen shows for the state of one thing (#494, spec #493 "Status lines"): a download, a copy to
 * the server, an ebook edition's check against the narration, a reading sync, a save to this device, and the fixed
 * lines for a book not in the library, a queue that is switched off and a worker that is switched off.
 *
 * Pure functions. Each takes the plain facts of one thing and returns its line; none reads state, fetches or knows a
 * screen. A line is a short phrase with a middle dot before a figure; a percentage is a whole number; a size uses the
 * app's size format (`size-format.ts`).
 *
 * A line is `null` only for a state outside the vocabulary (a newer server, an old stored row). The tests walk every
 * status the server can write, so no state it writes is `null`. A screen never shows the raw status instead.
 *
 * The server must not import this file: the production image copies only four files of `src/`.
 */
import { bytes } from "./size-format";
import type { GuideBuild, GuideSummary } from "./types";

const DOT = " · ";

/** A fraction from 0 to 1 as a whole-number percentage. */
function percentOf(fraction: number | null | undefined) {
  const value = Number.isFinite(fraction) ? (fraction as number) : 0;
  return `${Math.min(100, Math.max(0, Math.round(value * 100)))}%`;
}

/** A download (an acquisition). `status` is null when nothing was added and there is no file. */
export type DownloadFacts = {
  status: "checking" | "preparing" | "downloading" | "paused" | "ready" | "error" | "cancelled" | null;
  /** 0 to 1. */
  progress?: number | null;
  /** Where a ready recording plays from: `torbox` streams, `local` and `copy` are kept on the server. */
  backend?: "local" | "torbox" | "copy" | null;
};

export function downloadLine({ status, progress, backend }: DownloadFacts): string | null {
  switch (status) {
    case null:
      return "Not added";
    case "checking":
      return "Finding a source";
    case "preparing":
      return "Preparing the stream";
    case "downloading":
      return `Downloading to server${DOT}${percentOf(progress)}`;
    case "paused":
      return `Paused${DOT}${percentOf(progress)}`;
    case "ready":
      return backend === "torbox" ? "Streams from TorBox" : "On server";
    case "error":
      return "Download failed";
    case "cancelled":
      return "Download cancelled";
    default:
      return null;
  }
}

/** A copy of a recording to the server (`server_downloads`). */
export type ServerCopyFacts = {
  status: "queued" | "downloading" | "paused" | "ready" | "error";
  /** 0 to 1. */
  progress?: number | null;
};

export function serverCopyLine({ status, progress }: ServerCopyFacts): string | null {
  switch (status) {
    case "queued":
      return "Waiting to copy to server";
    case "downloading":
      return `Copying to server${DOT}${percentOf(progress)}`;
    case "paused":
      return `Paused${DOT}${percentOf(progress)}`;
    case "ready":
      return "On server";
    case "error":
      return "Copy to server failed";
    default:
      return null;
  }
}

/** An import from this device into a book (#605): the bytes going, then the server's work until it answers. */
export type DeviceImportFacts = {
  kind: "audiobook" | "ebook";
  phase: "uploading" | "processing";
  /** 0 to 1 of the bytes sent. */
  progress?: number | null;
};

export function deviceImportLine({ kind, phase, progress }: DeviceImportFacts): string | null {
  switch (phase) {
    case "uploading":
      return `Uploading${DOT}${percentOf(progress)}`;
    case "processing":
      return kind === "audiobook" ? "Preparing the audio…" : "Importing…";
    default:
      return null;
  }
}

/**
 * An ebook edition's check against the narration (an ebook-set member). A `held` member is read by its hold reason,
 * which a held member always has.
 */
export type EbookCheckFacts =
  | { status: "pending" | "accepted" | "rejected" }
  | { status: "held"; holdReason: "awaiting_audio" | "awaiting_worker" | "language_not_supported" | "evaluation_failed" };

export function ebookCheckLine(facts: EbookCheckFacts): string | null {
  switch (facts.status) {
    case "pending":
      return "Checking against the narration";
    case "accepted":
      return "Matches the narration";
    case "rejected":
      return "Does not match the narration";
    case "held":
      switch (facts.holdReason) {
        case "awaiting_audio":
          return "Waiting for the audiobook";
        case "awaiting_worker":
          return "Waiting for a worker";
        case "language_not_supported":
          return "Not checked, English only";
        case "evaluation_failed":
          return "Check failed";
        default:
          return null;
      }
    default:
      return null;
  }
}

/** What a reading sync (an alignment job) says of itself. */
export type ReadingSyncJobFacts = {
  status: "queued" | "copying" | "processing" | "paused" | "cancelled" | "ready" | "partial" | "error";
  /** The job's outcome, when it has one. */
  outcome?: "mapped" | "partial" | "unsynced" | "language_not_supported" | "error" | "rejected" | null;
  /** 0 to 1: the share of the ebook's sentences found in the narration. */
  coverage?: number | null;
  /** 0 to 1: how far the preparation is. */
  progress?: number | null;
  /** True for a whole-book job, which reports a stage; false for a job of the older engine, which does not. */
  wholeBook?: boolean;
  /** The whole-book worker's stage; null while the worker has not reported one yet. */
  stage?: string | null;
};

export type ReadingSyncFacts = {
  hasEbook: boolean;
  hasRecording: boolean;
  /** Null when no reading sync was ever queued for this pair. */
  job: ReadingSyncJobFacts | null;
  /**
   * The map in use while the reading sync is rebuilt or prepared again. Its line is shown for the whole time: the
   * new one's steps are shown on its own page.
   */
  mapInUse?: ReadingSyncJobFacts | null;
};

/** A whole-book worker's stage while its job is processing (`BOOK_STATES` of the server's worker interface). */
const STAGE_LINES: Record<string, string> = {
  queued: "Waiting for a worker",
  decoding: "Decoding audio",
  encoding: "Encoding audio",
  anchoring: "Anchoring text to audio",
  aligning: "Aligning text",
  finishing: "Saving the map",
  // The worker is done and the server saves the map; a worker job that failed or was cancelled ends the sync the same way.
  done: "Saving the map",
  failed: "Stopped",
  cancelled: "Cancelled",
};

/** Above this share of the text, a finished `partial` map reads as Ready (#540); exactly 95% is still Partly ready. */
export const READY_COVERAGE = 0.95;

/**
 * A finished `partial` map that maps more than 95% of the text reads "Ready · estimated timings", as today's card
 * did. A job without a progress figure is taken as finished: `partial` is an end state.
 */
export function readsAsReady(job: Pick<ReadingSyncJobFacts, "status" | "outcome" | "coverage" | "progress">): boolean {
  if (job.status !== "partial" || job.outcome === "unsynced") return false;
  return (job.progress ?? 1) >= 1 && (job.coverage ?? 0) > READY_COVERAGE;
}

function jobLine(job: ReadingSyncJobFacts): string | null {
  if (job.outcome === "language_not_supported") return "Not available, English only";
  // A new map the server did not use over the map in use (#539); the map in use keeps its own line elsewhere.
  if (job.status === "error" && job.outcome === "rejected") return "New reading sync not used";
  switch (job.status) {
    case "queued":
      return "Waiting for a worker";
    case "copying":
      return "Copying audio";
    case "processing":
      if (!job.wholeBook) return `Preparing${DOT}${percentOf(job.progress)}`;
      if (job.stage == null) return "Waiting for a worker";
      return STAGE_LINES[job.stage] ?? `Preparing${DOT}${percentOf(job.progress)}`;
    case "paused":
      return "Paused";
    case "cancelled":
      return "Cancelled";
    case "ready":
      return `Ready${DOT}estimated timings`;
    case "partial":
      if (job.outcome === "unsynced") return "No text matched";
      return readsAsReady(job) ? `Ready${DOT}estimated timings` : `Partly ready${DOT}${percentOf(job.coverage)} of the text`;
    case "error":
      return "Stopped";
    default:
      return null;
  }
}

export function readingSyncLine({ hasEbook, hasRecording, job, mapInUse }: ReadingSyncFacts): string | null {
  if (!hasEbook) return "Needs an ebook";
  if (!hasRecording) return "Needs an audiobook";
  const shown = mapInUse ?? job;
  return shown ? jobLine(shown) : null;
}

/**
 * The line of a book's syncs of its spare editions (#718): EPUBs nobody reads, queued by themselves. One reads
 * "Checking another edition"; several are one line with the one being checked ("Checking 4 other editions · 1 of 4").
 */
export function spareEditionsLine({ total, current }: { total: number; current: number }): string {
  if (total <= 1) return "Checking another edition";
  return `Checking ${total} other editions${DOT}${Math.min(Math.max(current, 1), total)} of ${total}`;
}

/** A book's files on this device. */
export type DeviceSaveFacts = {
  /** Keep on this device is on. */
  keep: boolean;
  /** Files being written now. */
  saving: boolean;
  /** The files the book has: audio tracks and ebook. */
  filesTotal: number;
  /** Of those, the files complete on this device. */
  filesSaved: number;
  /** The bytes the complete files take. */
  size: number;
};

export function deviceSaveLine({ keep, saving, filesTotal, filesSaved, size }: DeviceSaveFacts): string | null {
  if (filesTotal <= 0) return keep ? "Nothing to save yet" : null;
  if (saving) return `Saving${DOT}${filesSaved} of ${filesTotal} files`;
  if (filesSaved >= filesTotal) return `On this device${DOT}${bytes(size)}`;
  return `Not complete${DOT}${filesSaved} of ${filesTotal} files`;
}

/**
 * What a work keeps on this device, for This device's Kept rows (#518, spec #513 "This device"): "Audiobook and
 * ebook · 414 MB", "Audiobook · 702 MB", "Ebook · 0.6 MB", or the line of an unfinished audiobook save.
 */
export type DeviceKeptFacts = {
  /** The audiobook's files on this device: every file, some, or none. */
  audio: "complete" | "partial" | "none";
  /** The audiobook's files, and of those the complete ones (for an unfinished save). */
  filesTotal: number;
  filesSaved: number;
  /** An ebook of the work is saved for reading offline. */
  ebook: boolean;
  /** Everything of the work kept here, in bytes. */
  size: number;
};

export function deviceKeptLine({ audio, filesTotal, filesSaved, ebook, size }: DeviceKeptFacts): string | null {
  if (audio === "partial") return `Not complete${DOT}${filesSaved} of ${filesTotal} files`;
  if (audio === "complete") return `${ebook ? "Audiobook and ebook" : "Audiobook"}${DOT}${bytes(size)}`;
  return ebook ? `Ebook${DOT}${bytes(size)}` : null;
}

/** Why a kept book's save failed (#552; board KeepNotComplete.dc.html), and how many of its files are missing. */
export type KeepFailureFacts = {
  failure: "source" | "signed-out" | "full";
  /** The needed files that are not on this device. */
  missing: number;
  /** Audio files are among the missing ones: the audio source did not supply them; otherwise the server. */
  audio: boolean;
};

/** The reason row under a failed Keep row: "The audio source could not supply 4 files.", "This device is full". */
export function keepFailureLine({ failure, missing, audio }: KeepFailureFacts): string {
  if (failure === "full") return "This device is full";
  if (failure === "signed-out") return "Signed out. Sign in again, then Retry.";
  const files = `${missing} ${missing === 1 ? "file" : "files"}`;
  return `The ${audio ? "audio source" : "server"} could not supply ${files}.`;
}

/** Under Storage on This device when a kept book's save failed because the device is full (board KeepFull.dc.html). */
export const DEVICE_FULL_NOTE = "This device is full. Remove a book here or free space on the phone, then Retry.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Under Storage on This device, muted, while a device whose browser cleared Sonder's files saves its kept books
 * again (#554, board KeepCleared.dc.html): "The browser cleared Sonder’s files on 14 Nov. …". The day is the day the
 * device noticed, in its own time zone. In the Android app (`app`) no browser clears them: "Sonder’s files on this
 * device were cleared on 14 Nov. …".
 */
export function deviceClearedNote(noticedAt: number, app = false): string {
  const day = new Date(noticedAt);
  const date = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  const cleared = app ? `Sonder’s files on this device were cleared on ${date}.` : `The browser cleared Sonder’s files on ${date}.`;
  return `${cleared} The kept books are being saved again.`;
}

/** A book of a series the user has not added. */
export const NOT_IN_LIBRARY_LINE = "Not in your library";
/** A book on the user's own Want to read (#721 part c1): the shelf's name, a Discover row's line and the Book page's row. */
export const WANT_TO_READ = "Want to read";
/** What Want to read's button on a Book page or a Discover row says it did (#721 part c1). */
export function wantToReadNote(on: boolean): string {
  return on ? "Added to Want to read" : "Removed from Want to read";
}
/** A queue that is switched off. */
export const QUEUE_OFF_LINE = "Paused";
/** A worker that is switched off. */
export const WORKER_OFF_LINE = "Not in use";

/*
 * The lines Now adds (#521, spec #513 "Now"): a series search's own lines, and the named forms of a finished or failed
 * entry, which say what became of its file. Kept here with the rest of the vocabulary, in one place.
 */

/** A series search (`series_acquisition_jobs`): for the audiobook or for the ebook of a work. */
export type SeriesSearchFacts = {
  status: "pending" | "searching" | "done" | "failed";
  search: "audiobook" | "ebook";
  /** A waiting search's place in the series queue (1 is the search running now); null or absent when unknown. */
  place?: number | null;
  /** A waiting search the queue put back by itself, after its source could not be reached, waits to try again. */
  retrying?: boolean;
  /** The stored reason of a failure, or of the last try of a search that waits to try again. */
  reason?: string | null;
  /** When a waiting search tries again (#901): a source that limits requests names it. */
  retryAt?: number | null;
  /** The time of day as the device writes it; the default is the device's own. */
  time?: (at: number) => string;
};

/** The sentence the server stores while Library Genesis limits requests (server/sources/libgen-client.ts, #901). */
export const LIBGEN_LIMITED_REASON = "Library Genesis is limiting requests.";

/** The time of day as the device writes it (13:05). */
export function clockTime(at: number) {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** 1st, 2nd, 3rd, 4th, … 11th, 12th, 13th, 21st. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

/**
 * The reason of a series search as a line shows it: the stored error's first sentence, without its full stop
 * ("Library Genesis could not be reached. Try another mirror …" reads "Library Genesis could not be reached").
 */
export function searchReason(reason: string | null | undefined): string {
  const text = (reason ?? "").trim();
  return (text.split(/(?<=[.!?])\s+/)[0] ?? "").replace(/\.$/, "");
}

/**
 * A series search's line. A finished search for the audiobook has none: the download it starts takes over the row.
 * A failure names the search and its reason; a waiting search says where it is in the queue (#717).
 */
export function seriesSearchLine({ status, search, place, retrying, reason, retryAt, time = clockTime }: SeriesSearchFacts): string | null {
  const file = search === "ebook" ? "Ebook" : "Audiobook";
  switch (status) {
    case "pending":
      // A source that limits requests (Library Genesis, #901): the line says when the search asks again.
      const limiting = retrying && retryAt ? /^(.+) is limiting requests\.?$/.exec((reason ?? "").trim()) : null;
      if (limiting && retryAt) return `${limiting[1]} is limiting requests, trying again at ${time(retryAt)}`;
      if (retrying) return withReason("Waiting to try again", searchReason(reason));
      return place && place > 0 ? `Waiting${DOT}${ordinal(place)} in line` : "Waiting for series search";
    case "searching":
      return search === "ebook" ? "Searching for the ebook" : "Searching for the audiobook";
    case "done":
      return search === "ebook" ? "Ebook on server" : null;
    case "failed":
      return withReason(`${file} search failed`, searchReason(reason));
    default:
      return null;
  }
}

/**
 * A series saved on Hardcover, saved again on AudiobookDB at the switch (#721 part b): not found there (or not yet
 * saved: the key is missing), or saved without some of its books. The reason follows.
 */
export const SERIES_NOT_SAVED_AGAIN_LINE = "Series not saved again";
export const SERIES_SAVED_AGAIN_LINE = "Series saved again";
/** A book of a series' 'Match automatically' (#719 part b), by the row's status; the reason follows where there is one. */
export function metadataMatchLine(status: string, reason: string | null): string {
  switch (status) {
    case "pending":
      return "Waiting to match details";
    case "running":
      return "Matching details";
    case "done":
      return "Details matched";
    case "unsure":
      return withReason("No sure match", reason);
    default:
      return withReason("Match failed", reason);
  }
}

/** What a finished entry of Now concerns, with the facts its line is written from. */
export type FinishedFacts =
  | { entry: "download"; backend?: "local" | "torbox" | "copy" | null; cancelled?: boolean; file?: "ebook" }
  | { entry: "server-copy" }
  | { entry: "series-search"; search: "audiobook" | "ebook" }
  | { entry: "ebook-check"; status: "accepted" | "rejected" }
  | { entry: "reading-sync"; status: "ready" | "partial" | "cancelled"; coverage?: number | null }
  | { entry: "device-save"; size: number };

/** The line of a finished entry: what became of its file. */
export function finishedLine(facts: FinishedFacts): string | null {
  switch (facts.entry) {
    case "download":
      // Cancelled from Activity (#716): nothing became of the file.
      if (facts.cancelled) return "Download cancelled";
      // A torrent fetched for its ebook (#901): the file is imported into the book on the server.
      if (facts.file === "ebook") return "Ebook on server";
      return facts.backend === "torbox" ? "Audiobook streams from TorBox" : "Audiobook on server";
    case "server-copy":
      return "Audiobook on server";
    case "series-search":
      return seriesSearchLine({ status: "done", search: facts.search });
    case "ebook-check":
      return facts.status === "accepted" ? "Ebook matches the narration" : "Ebook does not match the narration";
    case "reading-sync":
      if (facts.status === "ready") return "Reading sync ready";
      // The 95% rule: a finished partial map of more than 95% of the text is ready.
      if (facts.status === "partial" && (facts.coverage ?? 0) > READY_COVERAGE) return "Reading sync ready";
      if (facts.status === "partial") return `Reading sync partly ready${DOT}${percentOf(facts.coverage)} of the text`;
      return "Reading sync cancelled";
    case "device-save":
      return `On this device${DOT}${bytes(facts.size)}`;
    default:
      return null;
  }
}

/** What a failed entry of Now concerns; a save to this device names the files it has. */
export type FailedFacts =
  | { entry: "download" | "server-copy" | "series-search" | "ebook-check" | "reading-sync" }
  | { entry: "device-save"; filesDone: number; filesTotal: number };

/** The line of a failed entry: what did not become of its file. */
export function failedLine(facts: FailedFacts): string {
  switch (facts.entry) {
    case "download":
      return "Download failed";
    case "server-copy":
      return "Copy to server failed";
    case "series-search":
      return "Series search failed";
    case "ebook-check":
      return "Check failed";
    case "reading-sync":
      return "Reading sync stopped";
    case "device-save":
      return `Not complete${DOT}${facts.filesDone} of ${facts.filesTotal} files`;
  }
}

/**
 * A running reading sync step with the worker's count, where it reports one: the share of the audio encoded where the
 * worker reports it ("Encoding audio · 21%", so a book of one long file moves), else the file count ("Encoding audio ·
 * 24 of 43 files").
 */
export function withStepCount(
  line: string, files: { done: number; total: number } | null | undefined, audio?: { done: number; total: number } | null,
): string {
  if (audio && audio.total > 0) return `${line}${DOT}${Math.floor(Math.min(1, Math.max(0, audio.done / audio.total)) * 100)}%`;
  return files && files.total > 0 ? `${line}${DOT}${files.done} of ${files.total} files` : line;
}

/**
 * A download that made no progress while its book already has a ready copy from another download (#716): this leads
 * its line ("This book already has a copy · Downloading to server · 0%"), and the row offers Cancel.
 */
export const ALREADY_HAS_COPY_LINE = "This book already has a copy";

/** A stuck or blocked entry's line with the server's reason ("Downloading to server · 77% · Blocked by Torrent client"). */
export function withReason(line: string, reason: string | null | undefined): string {
  return reason ? `${line}${DOT}${reason}` : line;
}

/** A line of one user's work, for the administrator, with whose it is ("We weren't able to find that book · admin"). */
export function withUser(line: string, user: string | null | undefined): string {
  return user ? (line ? `${line}${DOT}${user}` : user) : line;
}

/** How long ago a finished entry of Now finished, on the right of its row in Finished today ("2 h ago"). */
export function finishedAgo(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/*
 * The Book page's lines (#532, spec #526 "The Book page", "Files"): the Reading sync row's line while a file is missing,
 * and the forms of a work's media state on the Audiobook row.
 */

/** The Reading sync row when the only ebook edition is a PDF (decided in #460). */
export const NEEDS_EPUB_LINE = "Needs an EPUB";

/** What the Book page knows of a work's files for its Reading sync row. */
export type BookSyncFacts = {
  hasRecording: boolean;
  /** An audiobook is on its way (a queued media state): the row names the ebook first then. */
  audioComing: boolean;
  /** The work has an ebook edition (any format). */
  hasEbook: boolean;
  /** One of them is an EPUB the reader opens. */
  hasEpub: boolean;
  /** The chosen pair's reading sync, when one was ever queued. */
  job: ReadingSyncJobFacts | null;
};

/**
 * The Reading sync row of the Book page: "Needs an audiobook" first (unless one is on its way), then "Needs an ebook",
 * or "Needs an EPUB" when the only edition is a PDF; with both files, the chosen pair's line, or null when no reading
 * sync was ever queued for it.
 */
export function bookSyncLine({ hasRecording, audioComing, hasEbook, hasEpub, job }: BookSyncFacts): string | null {
  if (!hasRecording && !audioComing) return "Needs an audiobook";
  if (!hasEbook) return "Needs an ebook";
  if (!hasEpub) return NEEDS_EPUB_LINE;
  if (!hasRecording) return "Needs an audiobook";
  return readingSyncLine({ hasEbook: true, hasRecording: true, job });
}

/** A work's media state, as the Audiobook row of a work without a recording reads it. */
export type MediaStateFacts = {
  state: "missing" | "queued" | "failed" | "available";
  holdReason: "unreleased" | "empty_search" | "another_language" | null;
};

/**
 * The Audiobook row's line for a work's media state without a recording: held as unreleased "Not added · not released
 * yet", held after an empty search (or missing) "Not added", failed "Download failed". Null for a queued or available
 * state, whose line is the download's.
 */
export function mediaStateLine({ state, holdReason }: MediaStateFacts): string | null {
  if (holdReason === "another_language") return ANOTHER_LANGUAGE_LINE;
  if (state === "failed") return downloadLine({ status: "error" });
  if (state !== "missing") return null;
  return holdReason === "unreleased" ? `${downloadLine({ status: null })}${DOT}not released yet` : downloadLine({ status: null });
}

/*
 * The Reading sync page's lines (#540, spec #537 "The page"; boards ReadingSync*.dc.html): the state's name on its
 * status row and the line under it, the steps, the notes under the buttons and the Details row. In one place with
 * the rest of the vocabulary; the page's model (src/pages/reading-sync-model.ts) picks them.
 */

/** The steps of a whole-book reading sync, in order (board ReadingSync.dc.html). */
export const SYNC_STEP_LINES = {
  waiting: "Waiting for a worker",
  copying: "Copying audio",
  decoding: "Decoding audio",
  encoding: "Encoding audio",
  anchoring: "Anchoring text to audio",
  aligning: "Aligning text",
  saving: "Saving the map",
} as const;
export type SyncStep = keyof typeof SYNC_STEP_LINES;

/** The names of the page's states, on the status row or the Status caption. */
export const SYNC_STATE_LINES = {
  preparing: "Preparing",
  preparingAgain: "Preparing again",
  ready: "Ready",
  partial: "Partly ready",
  noMatch: "No text matched",
  paused: "Paused",
  cancelled: "Cancelled",
  stopped: "Stopped",
  notAvailable: "Not available",
  notPrepared: "Not prepared",
} as const;

/** A page shows what this device kept because the server cannot be reached (the Series page's card, #568). */
export const NO_CONNECTION_LINE = "No connection";

/** The shell's offline line (#471, #581): above the mini player, the last line of the rail on a desktop. */
export const OFFLINE_LINE = { lead: NO_CONNECTION_LINE, rest: "Books on this device still play" } as const;

/** The line under a state's name. */
export const SYNC_STATE_NOTES = {
  estimated: "Timings are estimated",
  inUse: "In use until the new one is ready",
  resumeOver: "Resume starts this book over",
  noMatch: "The narration does not match this edition",
  englishOnly: "Reading sync works with English books only",
  languageDiffers: "The recording and the edition are in different languages",
  failedEverywhere: "Reading sync failed on every worker.",
  noConnection: "No connection",
} as const;

/** The notes under the buttons. */
export const SYNC_BUTTON_NOTES = {
  pause: "Pause stops the worker. Resume starts this book over.",
  retry: "Retry starts this book over on the first free worker.",
  chooseOther: "Choose another recording or edition above.",
} as const;

/** The Details row's value on the Reading sync page. */
export const SYNC_DETAILS_VALUE = "Engine, GPU, stage times";
/** The row with the share of the text mapped. */
export const TEXT_MAPPED_LINE = "Text mapped";

/** A stopped reading sync names the step it stopped in ("Stopped while encoding audio"). */
export function stoppedWhileLine(step: SyncStep | null): string {
  if (!step) return SYNC_STATE_LINES.stopped;
  const words = SYNC_STEP_LINES[step];
  return `Stopped while ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
}

/** Why a new map was not used over the map in use (#379): it matched less, none of the text, or the language is not supported. */
export type NotUsedReason = "less" | "none" | "language";

/**
 * A Prepare again whose map was not used over the map in use (board ReadingSyncKept, #542): "Not used: it matched
 * 40% of the text", "Not used: it matched none of the text", "Not used: the language is not supported".
 */
export function notUsedLine(coverage: number | null | undefined, reason: NotUsedReason = "less"): string {
  if (reason === "language") return "Not used: the language is not supported";
  if (reason === "none") return "Not used: it matched none of the text";
  return `Not used: it matched ${percentOf(coverage)} of the text`;
}

/** The workers online out of those configured ("1 of 2 online"). */
export function workersOnlineLine(online: number, total: number): string {
  return `${online} of ${total} online`;
}

/** An unsynced passage's line: its excerpt and how many sentences it holds ("It was a dark… · 6 sentences"). */
export function passageLine(excerpt: string, sentences: number): string {
  const count = `${sentences} ${sentences === 1 ? "sentence" : "sentences"}`;
  return excerpt ? `${excerpt}${DOT}${count}` : count;
}

/** The share of the text mapped, as the Text mapped row shows it. */
export const mappedShare = (coverage: number | null | undefined): string => percentOf(coverage);

/**
 * The Series page's lines (#562, spec #560 "The Series page"): a book of a series that is not released yet, a series
 * search that failed, and a book the user cannot add until the administrator links it ("Matches more than one book
 * on the server" is how the administrator sees the same hold).
 */

/**
 * A book of a series AudiobookDB has no audiobook of (#721 part b): Open Library lists it. Added, its ebook is
 * searched for; its audiobook once AudiobookDB lists it.
 */
export const NO_AUDIOBOOK_LINE = "No audiobook yet";
/** A book of a series that is not out yet. */
export const NOT_RELEASED_LINE = "Not released yet";
/** A series search for the book's audiobook or ebook failed (`series_acquisition_jobs`, `failed`). */
export const SERIES_SEARCH_FAILED_LINE = failedLine({ entry: "series-search" });
/** A downloaded book of a series whose release is in another language than the series' (#897): the user chooses another. */
export const ANOTHER_LANGUAGE_LINE = "Another language";
/** A book a member cannot add: it matches a book on the server that only the administrator can link. */
export const NEEDS_ADMIN_LINE = "Needs the administrator to link it";
/** The same hold for the administrator: the book matches several books on the server. */
export const SEVERAL_MATCHES_LINE = "Matches more than one book on the server";

/*
 * The series queue on the Series page (#898): the line over the books while the queue has work for the series, and a
 * book's own lines for what its search did.
 */
/** The owner skipped the book's search: nothing is searched or downloaded for it. */
export const SEARCH_SKIPPED_LINE = "Skipped";
/** The owner stopped the series' searches before this one started. */
export const SEARCH_STOPPED_LINE = "Search stopped";
/** The audio search found no release of the book. */
export const NOTHING_FOUND_LINE = "Nothing found";
/** The audio search found releases but chose none (only sets of books, or episodes): the owner chooses. */
export function leftToChooseLine(found: number): string {
  return `${found} found${DOT}choose one`;
}

/** "in 25 s", "in 2 min"; "now" at or under a second. */
export function startsIn(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds <= 1) return "now";
  if (seconds < 60) return `in ${seconds} s`;
  return `in ${Math.round(seconds / 60)} min`;
}

export type SeriesRunFacts = {
  /** The series' search running now: the book as the row numbers it ("book 3", or its title) and what it looks for. */
  searching: { book: string; search: "audiobook" | "ebook" } | null;
  /** Another search of the queue runs now: one of another series, or of a book added on its own (#965). */
  otherSearching: boolean;
  /** The series' searches that wait, those waiting to try their source again among them. */
  waiting: number;
  retrying: number;
  /** The series' searches the owner stopped. */
  stopped: number;
  /** The series queue is switched off on Activity's Server page. */
  paused: boolean;
  /** Milliseconds until the queue starts its next search; null while one runs or when it is not known. */
  nextIn: number | null;
};

/**
 * The run line over a saved series' books: what the queue does now for the series, how many of its searches wait, and
 * when the next starts ("Searching for book 3 · audiobook · 5 waiting", "Next search in 20 s · 5 waiting"). Null when
 * the queue has nothing of the series and none was stopped.
 */
export function seriesRunLine({ searching, otherSearching, waiting, retrying, stopped, paused, nextIn }: SeriesRunFacts): string | null {
  const waits = waiting > 0 ? `${waiting} waiting` : null;
  const join = (...parts: (string | null)[]) => parts.filter(Boolean).join(DOT);
  if (searching) return join(`Searching for ${searching.book}`, searching.search, paused ? null : waits);
  if (waiting > 0) {
    if (paused) return join(QUEUE_OFF_LINE, waits);
    if (otherSearching) return join("Another search is running", waits);
    if (retrying >= waiting) return `${waiting} waiting to try again`;
    if (nextIn !== null) return join(`Next search ${startsIn(nextIn)}`, waits);
    return waits;
  }
  if (stopped > 0) return join(SEARCH_STOPPED_LINE, `${stopped} not searched`);
  return null;
}

/** A Guide build (#934): "Waiting", "Preparing · 40%", "Ready · 138 entries", "Stopped"; null outside the vocabulary. */
export function guideBuildLine({ status, entries, progress }: { status: string; entries: number; progress?: number | null }): string | null {
  switch (status) {
    case "queued":
      return "Waiting";
    case "preparing":
      return `Preparing${DOT}${percentOf(progress)}`;
    case "ready":
      return `Ready${DOT}${entries} ${entries === 1 ? "entry" : "entries"}`;
    case "stopped":
    case "failed":
      return "Stopped";
    case "cancelled":
      // A cancelled first build keeps the chapters it prepared.
      return entries > 0 ? "Stopped" : "Not prepared";
    default:
      return null;
  }
}

const buildProgress = (build: GuideBuild) => (build.totalChunks > 0 ? build.completedChunks / build.totalChunks : 0);

/**
 * The Book page's Guide row (#934, board BookReadingNotes.dc.html): the Guide readers see. A ready Guide says so while
 * a Prepare again runs; otherwise the build that is being prepared.
 */
export function guideLine(summary: GuideSummary | null | undefined): string {
  const active = summary?.active ?? null;
  if (active?.status === "ready") return guideBuildLine(active)!;
  const build = active && active.status !== "cancelled" ? active : summary?.rebuild ?? active;
  if (!build) return "Not prepared";
  return guideBuildLine({ status: build.status, entries: build.entries, progress: buildProgress(build) }) ?? "Not prepared";
}

/** Prepare is offered (to the administrator) when nothing runs or waits and no ready Guide is there. */
export function guideCanPrepare(summary: GuideSummary | null | undefined): boolean {
  const builds = [summary?.active, summary?.rebuild].filter((build): build is GuideBuild => !!build);
  if (builds.some((build) => build.status === "queued" || build.status === "preparing")) return false;
  return summary?.active?.status !== "ready";
}

/** A Guide preparation on Activity's Now (#934): "Guide · Preparing · 40%", "Guide · Stopped · <why>", "Guide ready · 138 entries". */
export function guideActivityLine({ status, entries, progress, reason }: { status: string; entries: number; progress?: number | null; reason?: string | null }): string | null {
  if (status === "ready") return `Guide ready${DOT}${entries} ${entries === 1 ? "entry" : "entries"}`;
  if (status === "cancelled") return "Guide cancelled";
  const line = guideBuildLine({ status, entries, progress });
  if (!line) return null;
  return status === "stopped" || status === "failed" ? withReason(`Guide${DOT}${line}`, reason) : `Guide${DOT}${line}`;
}
