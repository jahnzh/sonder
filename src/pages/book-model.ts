// The Book page's model (#532, spec #526 "The Book page"; boards Book, BookMore, BookGetting, BookSeries,
// BookNothing, BookPdf, BookNotInLibrary): what the page shows for a work, as pure functions of the stored work (with
// this device's newer places laid over it), whether the user is the administrator, whether the account may Get and this device's choice of
// ebook edition. No React, no `window`, no fetch, so the unit tests read it as plain data. The server imports
// nothing from here.
import { listeningChapters } from "../chapters";
import { chosenEbook, ebookRowLine } from "../ebook-choice";
import {
  bookSyncLine,
  guideCanPrepare,
  guideLine,
  NEEDS_EPUB_LINE,
  deviceKeptLine,
  deviceSaveLine,
  downloadLine,
  keepFailureLine,
  mediaStateLine,
  NOT_IN_LIBRARY_LINE,
  seriesSearchLine,
  type DownloadFacts,
  type KeepFailureFacts,
  type ReadingSyncJobFacts,
} from "../status-lines";
import type { Download, DownloadPart, LibraryTransfer, LibraryWork, ReadingSyncSummary, WorkRecording, WorkSearch } from "../types";
import { keptEdition, type KeptNeeds } from "../keep";
import { searchWaitsOrRuns } from "../library-works-overlay";
import { workProgress } from "../work-progress";
import { audiobookRowLine, lengthLine } from "./audiobook-model";

const DOT = " · ";

export const FINISHED_LINE = "Finished";
export const NOT_STARTED_LINE = "Not started";

/** The chosen recording of a work: the stored choice while it is one of its recordings, otherwise the first. */
export function chosenRecording(work: Pick<LibraryWork, "recordings" | "chosenRecordingId">): WorkRecording | null {
  return work.recordings.find((r) => r.recordingId === work.chosenRecordingId) ?? work.recordings[0] ?? null;
}

/** Seconds of a recording before a place, and its whole length. */
function elapsedAndTotal(recording: WorkRecording): { elapsed: number; total: number; index: number } | null {
  const place = recording.progress;
  if (!place) return null;
  const index = recording.tracks.findIndex((track) => track.id === place.trackId);
  if (index < 0) return null;
  const before = recording.tracks.slice(0, index).reduce((sum, track) => sum + (track.duration || 0), 0);
  const total = recording.tracks.reduce((sum, track) => sum + (track.duration || 0), 0) || recording.duration;
  return { elapsed: before + Math.max(0, place.position), total, index };
}

/**
 * The place line under the author: "Not in your library"; "Finished"; a place in the chosen recording as its chapter
 * and the time left in the book ("Chapter 7 · 12 min left"); without a recording, a place in the chosen ebook edition
 * as its share ("38% of the ebook"); otherwise "Not started".
 */
export function placeLine(work: LibraryWork, deviceChoice: string | null | undefined): string {
  if (!work.inLibrary) return NOT_IN_LIBRARY_LINE;
  if (workProgress(work) === "finished") return FINISHED_LINE;
  const recording = chosenRecording(work);
  if (recording) {
    const at = elapsedAndTotal(recording);
    const place = recording.progress;
    if (at && place && (place.position > 0 || at.index > 0)) {
      const chapters = listeningChapters(recording);
      let number = 0;
      chapters.forEach((chapter, i) => {
        if (chapter.track.id === place.trackId && chapter.start <= place.position) number = i + 1;
      });
      if (!number) number = chapters.findIndex((chapter) => chapter.track.id === place.trackId) + 1;
      const left = lengthLine(Math.max(0, at.total - at.elapsed));
      return [number > 0 ? `Chapter ${number}` : "", left ? `${left} left` : ""].filter(Boolean).join(DOT) || NOT_STARTED_LINE;
    }
    return NOT_STARTED_LINE;
  }
  const ebook = chosenEbook(work, deviceChoice) ?? work.ebooks.find((entry) => entry.place) ?? null;
  const progression = ebook?.place?.progression;
  if (typeof progression === "number" && progression > 0) return `${Math.min(100, Math.round(progression * 100))}% of the ebook`;
  return NOT_STARTED_LINE;
}

/**
 * The series line: the work's first series, "The Culture · Book 8"; null without series information. `saved` says
 * whether the user saved it: both open the Series page (#562, #564).
 */
export function seriesLine(work: Pick<LibraryWork, "series">): { label: string; id: string | null; saved: boolean } | null {
  const first = work.series[0];
  if (!first?.name) return null;
  return { label: first.position != null ? `${first.name}${DOT}Book ${first.position}` : first.name, id: first.id, saved: !!first.saved };
}

/**
 * The work an Add to library answered (ADR 0022) when it is not the page's own: the answer's `workId` when it names
 * another work (the administrator's add of a Hardcover book matched it to a work on the server), else null. A server
 * from before #574 answers no `workId`.
 */
export function addedElsewhere(pageWorkId: string, answer: { workId?: unknown } | null | undefined): string | null {
  const workId = answer?.workId;
  return typeof workId === "string" && workId && workId !== pageWorkId ? workId : null;
}

/**
 * Get on this page adds the book first (ADR 0022): a Hardcover book outside the library under the id its import gives
 * it (`work-hc-<n>`), or a catalogue book under the id its add gives it (`work-abdb-<id>`, `work-ol-<id>`, #721), which
 * may not be a work on the server yet, so Get has no work to get a file for until it is added.
 * Another book outside the library is added by the Get sheet itself when a file is chosen (#601).
 */
export function addsBeforeGet(work: Pick<LibraryWork, "workId" | "inLibrary">): boolean {
  return !work.inLibrary && /^(work-hc-[1-9][0-9]*|work-abdb-[A-Za-z0-9][A-Za-z0-9_.:-]*|work-ol-OL[1-9][0-9]*W)$/.test(work.workId);
}

/** The reading sync of the chosen pair, in the facts of the status-line module; null when none was ever queued. */
function syncFacts(job: ReadingSyncSummary | undefined): ReadingSyncJobFacts | null {
  if (!job) return null;
  // The summary has no worker stage: a running job reads as the older engine does ("Preparing · 43%").
  return { status: job.status as ReadingSyncJobFacts["status"], outcome: job.outcome ?? null, coverage: job.coverage, progress: job.progress, wholeBook: false };
}

/** Get, Retry of a failed download, or Retry of a failed search Add to library queued (#965). */
export type FileAction = "get" | "retry" | "retry-search" | null;

/**
 * A row's line while a search Add to library queued for the book concerns it (#965), in the series searches' words:
 * "Waiting · 2nd in line", "Searching for the audiobook", "Audiobook search failed · <reason>". A search that waits
 * always has its place, or the time it tries its source again.
 */
function searchLine(search: WorkSearch, file: "audiobook" | "ebook"): string | null {
  return seriesSearchLine({ status: search.status, search: file, place: search.place, retrying: search.retrying, reason: search.reason, retryAt: search.retryAt });
}

export type BookModel = {
  inLibrary: boolean;
  place: string;
  series: { label: string; id: string | null; saved: boolean } | null;
  /** Listen is on: the work has a recording with audio. */
  listen: boolean;
  /** The EPUB Read opens; null (Read off) without one, also when the work has only a PDF. */
  readEbookId: string | null;
  /**
   * Read opens Now playing on its Read face (`#read/<workId>`, #594): a book without a recording reads there like
   * any other book. With a recording, Read opens it there only while that book is in the player (the page decides).
   */
  readFace: boolean;
  /** The page's main action. */
  main: "listen" | "get-audiobook" | "add" | null;
  audiobook: {
    line: string;
    /** 0 to 1 while the first file is on its way (the bar). */
    progress: number | null;
    /** What a tap on the row opens; Activity (the download on its way) is the administrator's. */
    opens: "audiobook" | "activity" | null;
    action: FileAction;
  };
  ebook: { line: string; opens: boolean; action: FileAction; progress?: number };
  /** The Reading sync row: muted and not a link while a file is missing; with both, it opens the Reading sync page (#540). */
  sync: { line: string; muted: boolean; opens: boolean };
  /**
   * The Guide row (#934, BookReadingNotes.dc.html): the chosen EPUB's Guide, muted without an EPUB. `prepare` (the
   * administrator's) is offered while the edition has no ready Guide and nothing is being prepared.
   */
  guide: { line: string; muted: boolean; editionId: string | null; prepare: boolean };
  /** This device's group: for every book in the library (#550), also one with nothing to save yet. */
  device: boolean;
  /** Mark as finished, or Mark as not finished when the work is finished. */
  finished: boolean;
};

/**
 * What the Book page shows for a work. `mayGet` (every account, src/access.ts) decides Get and Retry; `admin`
 * decides what stays the administrator's: Activity behind a download on its way, and preparing the Guide.
 * `deviceChoice` is this device's choice of edition; `deviceEbookSize` the size of this device's copy of the chosen
 * edition, or null.
 */
export function bookModel(work: LibraryWork, facts: { admin: boolean; mayGet: boolean; deviceChoice?: string | null; deviceEbookSize?: number | null }): BookModel {
  const { admin, mayGet } = facts;
  const recording = chosenRecording(work);
  const listen = !!recording && recording.tracks.length > 0;
  const epub = chosenEbook(work, facts.deviceChoice);
  const media = work.mediaState;
  const coming = !recording && media?.state === "queued";

  let audiobook: BookModel["audiobook"];
  if (recording) {
    const extra = work.additionalAudio;
    audiobook = {
      line: extra ? additionalLine("recording", extra) : audiobookRowLine(recording, media?.holdReason === "another_language"),
      progress: extra && extra.status === "downloading" ? extra.progress : null,
      opens: "audiobook",
      action: null,
    };
  } else if (coming) {
    const acquisition = media?.acquisition;
    const status = (acquisition?.status ?? "checking") as DownloadFacts["status"];
    const line = downloadLine({ status, progress: acquisition?.progress }) ?? downloadLine({ status: "checking" })!;
    const moving = acquisition?.progress != null && (status === "downloading" || status === "paused");
    audiobook = { line, progress: moving ? Math.min(1, Math.max(0, acquisition!.progress!)) : null, opens: admin ? "activity" : null, action: null };
  } else {
    const failed = media?.state === "failed";
    const search = work.searches?.audio;
    // The search Add to library queued (#965): while it waits or runs the row says so and Get stays; once it failed
    // (and no download of the book failed since) the row names the failure and offers Retry, which queues it again.
    const searching = searchWaitsOrRuns(search) ? searchLine(search, "audiobook") : null;
    const searchFailed = !failed && search?.status === "failed" ? searchLine(search, "audiobook") : null;
    audiobook = {
      line: searching ?? searchFailed ?? (media && mediaStateLine({ state: media.state, holdReason: media.holdReason })) ?? downloadLine({ status: null })!,
      progress: null,
      opens: null,
      action: mayGet ? (searching ? "get" : searchFailed ? "retry-search" : failed ? "retry" : "get") : null,
    };
  }

  const hasEbook = work.ebooks.length > 0;
  // The ebook search of Add to library (#965), for a book with no ebook yet: the same words and the same Retry.
  const ebookSearch = hasEbook ? null : work.searches?.ebook;
  const transfer = work.ebookDownload;
  const downloading = transfer && transfer.status !== "error";
  const showTransfer = downloading || (transfer && !searchWaitsOrRuns(ebookSearch));
  const ebook: BookModel["ebook"] = showTransfer ? {
    line: hasEbook ? additionalLine("edition", transfer) : transferLine("edition", transfer),
    opens: hasEbook,
    action: !hasEbook && !downloading && mayGet ? "get" : null,
    ...(transfer.status === "downloading" || transfer.status === "paused" ? { progress: transfer.progress } : {}),
  } : {
    line: (ebookSearch && searchLine(ebookSearch, "ebook")) ?? ebookRowLine(work, facts.deviceChoice, facts.deviceEbookSize ?? null),
    opens: hasEbook,
    action: !hasEbook && mayGet ? (ebookSearch?.status === "failed" ? "retry-search" : "get") : null,
  };

  const hasEpub = work.ebooks.some((entry) => entry.format === "epub");
  const job = recording && epub ? work.readingSync.find((entry) => entry.recordingId === recording.recordingId && entry.ebookId === epub.id) : undefined;
  const syncLine = bookSyncLine({ hasRecording: !!recording, audioComing: coming, hasEbook, hasEpub, job: syncFacts(job) });
  const missing = !recording || !hasEpub;
  // The page is for the chosen pair: the chosen recording and an EPUB the reader opens.
  const sync = { line: syncLine ?? downloadLine({ status: null })!, muted: missing, opens: !!recording && !!epub };

  const guideEpub = epub ?? work.ebooks.find((entry) => entry.format === "epub");
  const guide: BookModel["guide"] = guideEpub
    ? { line: guideLine(guideEpub.guide), muted: false, editionId: guideEpub.id, prepare: admin && !!guideEpub.guide && guideCanPrepare(guideEpub.guide) }
    : { line: NEEDS_EPUB_LINE, muted: true, editionId: null, prepare: false };

  const main: BookModel["main"] = !work.inLibrary
    ? "add"
    : listen
      ? "listen"
      : audiobook.action === "get"
        ? "get-audiobook"
        : null;

  return {
    inLibrary: work.inLibrary,
    place: placeLine(work, facts.deviceChoice),
    series: seriesLine(work),
    listen: work.inLibrary && listen,
    readEbookId: work.inLibrary && epub ? epub.id : null,
    readFace: work.inLibrary && !!epub && !listen,
    main,
    audiobook,
    ebook,
    sync,
    guide,
    device: work.inLibrary,
    finished: workProgress(work) === "finished",
  };
}

/** What this device holds of a work's chosen recording, for the Keep on this device switch (ADR 0018's rule). */
export type DeviceHold = {
  /** The chosen recording's files on this device: every one, some (or some bytes of one), or none. */
  audio: "complete" | "partial" | "none";
  filesTotal: number;
  filesSaved: number;
  /** Bytes of the audio files complete on this device. */
  audioSize: number;
};

export function deviceHold(recording: Pick<WorkRecording, "recordingId" | "tracks"> | null, downloads: readonly Download[], parts: readonly DownloadPart[]): DeviceHold {
  if (!recording || !recording.tracks.length) return { audio: "none", filesTotal: 0, filesSaved: 0, audioSize: 0 };
  const ids = new Set(recording.tracks.map((track) => track.id));
  const complete = downloads.filter((file) => file.recordingId === recording.recordingId && ids.has(file.trackId));
  const saved = new Set(complete.map((file) => file.trackId)).size;
  const partly = parts.some((part) => part.recordingId === recording.recordingId && ids.has(part.trackId) && part.loaded > 0);
  const audio = saved >= ids.size ? "complete" : saved > 0 || partly ? "partial" : "none";
  return { audio, filesTotal: ids.size, filesSaved: saved, audioSize: complete.reduce((sum, file) => sum + (file.size || 0), 0) };
}

/**
 * The Keep on this device switch and its one line (#550, ADR 0018): the switch is the work's Keep record. The line is
 * "Saving · 3 of 12 files" while a save runs; with Keep on, what is kept and its size ("Audiobook · 702 MB"),
 * "Not complete · 3 of 12 files" while files are missing, or "Nothing to save yet" for a book with no recording;
 * with Keep off, what is still here (a save from before, or one that is not Keep's), or nothing.
 */
export function keepState(facts: {
  /** The work's Keep record on this device is on. */
  keep: boolean;
  hold: DeviceHold;
  /** A save of the chosen recording is running: files done and total. */
  saving: { filesSaved: number; filesTotal: number } | null;
  /** Bytes of this device's copy of the chosen EPUB, or null without one. */
  ebookSize: number | null;
  hasRecording: boolean;
  /**
   * What the kept book needs (`keptNeeds`, #551): its files are the tracks, the chosen EPUB and the pair's map, so a
   * kept book reads "Not complete · 11 of 12 files" while its map is missing and "Ebook · 0.6 MB" with only an EPUB.
   */
  needs?: (Pick<KeptNeeds, "filesTotal" | "filesSaved" | "complete" | "tracks" | "ebook"> & Partial<Pick<KeptNeeds, "text">> & { missing?: readonly unknown[] }) | null;
  /**
   * How the kept book's last save stopped (#552), from its save record and its Keep record: failed (with which
   * failure), paused, or interrupted; null while nothing stopped it.
   */
  stop?: { why: "failed" | "paused" | "interrupted"; failure?: KeepFailureFacts["failure"] | null } | null;
}): {
  on: boolean;
  line: string | null;
  /** Resume is offered (a paused or interrupted save). */
  resumable: boolean;
  /** The save failed (#552): the line is in the failed colour and a row under it gives the reason and Retry. */
  failed: boolean;
  reason: string | null;
} {
  const { keep, hold, saving, ebookSize, hasRecording, needs, stop } = facts;
  const plain = { failed: false, reason: null };
  if (saving) return { on: keep, line: deviceSaveLine({ keep: true, saving: true, filesSaved: saving.filesSaved, filesTotal: saving.filesTotal, size: 0 }), resumable: false, ...plain };
  const ebook = ebookSize != null;
  const kept = (audio: DeviceHold["audio"]) =>
    deviceKeptLine({ audio, filesTotal: hold.filesTotal, filesSaved: hold.filesSaved, ebook, size: hold.audioSize + (ebookSize ?? 0) });
  if (!keep) return { on: false, line: hasRecording ? kept(hold.audio) : kept("none"), resumable: hasRecording && hold.audio === "partial", ...plain };
  if (needs && needs.filesTotal > 0) {
    const audio = needs.tracks.length > 0;
    // The kept ebook: its EPUB, or where no EPUB file is kept its prepared text (#806).
    const edition = keptEdition(needs);
    const size = hold.audioSize + (edition?.complete ? edition.size : ebookSize ?? 0);
    if (needs.complete)
      return { on: true, line: deviceKeptLine({ audio: audio ? "complete" : "none", filesTotal: needs.filesTotal, filesSaved: needs.filesSaved, ebook: !!edition, size }), resumable: false, ...plain };
    const line = deviceKeptLine({ audio: "partial", filesTotal: needs.filesTotal, filesSaved: needs.filesSaved, ebook: false, size });
    if (stop?.why === "failed") {
      // The audio files are among the missing ones when fewer tracks are here than the recording has.
      const missingAudio = needs.missing ? needs.missing.length > 0 : audio;
      const reason = keepFailureLine({ failure: stop.failure ?? "source", missing: needs.filesTotal - needs.filesSaved, audio: missingAudio });
      return { on: true, line, resumable: false, failed: true, reason };
    }
    return { on: true, line, resumable: true, ...plain };
  }
  if (!hasRecording || !hold.filesTotal)
    return { on: true, line: ebook ? kept("none") : deviceSaveLine({ keep: true, saving: false, filesTotal: 0, filesSaved: 0, size: 0 }), resumable: false, ...plain };
  // Kept, files missing: "Not complete", also before the first file arrives.
  const audio = hold.audio === "complete" ? "complete" : "partial";
  return { on: true, line: kept(audio), resumable: audio === "partial", ...plain };
}

/**
 * Want to read's action on the Book page (#721 part c1): a book in the library has a row that puts it on the user's
 * Want to read or takes it off; a book outside it has a second button beside Add to library, which adds it too.
 */
export function wantToReadAction(work: Pick<LibraryWork, "inLibrary" | "wantToRead">): { label: string; on: boolean } {
  if (!work.inLibrary) return { label: "Want to read", on: true };
  return work.wantToRead ? { label: "Remove from Want to read", on: false } : { label: "Add to Want to read", on: true };
}

/** An outside work doesn't list recordings already on the server. Explain the rule without predicting a queue. */
export function addGuidance(work: LibraryWork): string {
  const ebookOnly = work.catalogue?.provider === "openlibrary" || work.workId.startsWith("work-ol-");
  const add = ebookOnly
    ? "Add to library searches for the ebook only and downloads a match."
    : "Add to library automatically searches for missing audiobook and ebook files and downloads matches.";
  const get = ebookOnly
    ? "Getting audio can start the ebook search."
    : "Get lets you choose one file and may search for the other.";
  return [add, "Want to read saves without searching.", get].join(" ");
}

function transferLine(kind: "edition" | "recording", job: LibraryTransfer) {
  if (job.status === "preparing") return kind === "edition" ? "Preparing the ebook" : "Preparing the recording";
  return downloadLine(job)!;
}

/** An existing edition stays accessible, including after a failed attempt to get another. */
function additionalLine(kind: "edition" | "recording", job: LibraryTransfer) {
  return `Another ${kind} · ${transferLine(kind, job)}`;
}

/** Progress comes from the same account-scoped rows as Files. */
function fileOutcome(work: LibraryWork, model: BookModel) {
  const audioActive = work.additionalAudio ? work.additionalAudio.status !== "error"
    : !model.listen && (work.mediaState?.state === "queued" || searchWaitsOrRuns(work.searches?.audio));
  const ebookActive = (!!work.ebookDownload && work.ebookDownload.status !== "error")
    || (!model.ebook.opens && searchWaitsOrRuns(work.searches?.ebook));
  const audioFailed = model.audiobook.action === "retry" || model.audiobook.action === "retry-search" || work.additionalAudio?.status === "error";
  const transferFailed = !ebookActive && work.ebookDownload?.status === "error";
  const noMatch = work.mediaState?.holdReason === "empty_search" && !audioActive && model.audiobook.action === "get";
  return { active: audioActive || ebookActive, failed: audioFailed || model.ebook.action === "retry-search" || transferFailed, transferFailed, noMatch };
}

/** A concise next step above Files. Keep the precise progress, queue position and reason on the file itself. */
export function bookGuidance(work: LibraryWork, model: BookModel): string {
  if (!work.inLibrary) return addGuidance(work);
  const { active, failed, transferFailed, noMatch } = fileOutcome(work, model);
  const ready = model.listen && model.readEbookId ? "Ready to listen and read." : model.listen ? "Ready to listen." : model.readEbookId ? "Ready to read." : "";
  let next = "";
  if (work.additionalAudio?.status === "error" || (transferFailed && model.ebook.opens)) {
    next = "Your existing files are still here. Open the file below to choose another copy.";
  } else if (failed) {
    next = transferFailed
      ? "Ebook download failed. Use Get to choose another edition."
      : "Retry the failed step below or choose a file yourself.";
  } else if (noMatch) {
    next = "No clear audiobook match. Use Get to choose a recording.";
  } else if (!active && !ready && (model.audiobook.action === "get" || model.ebook.action === "get")) {
    next = "Use Get to choose a file.";
  }
  return [
    ready || (work.wantToRead ? "Saved to Want to read." : "In your library."),
    active ? "Follow progress here or in Library under Searches and downloads." : "",
    next,
  ].filter(Boolean).join(" ");
}

/** Every ongoing book, then the latest outcomes. An account's own activity can be newer than its library row. */
export function libraryActivity(works: readonly LibraryWork[], now: number) {
  const since = now - 24 * 60 * 60 * 1000;
  const items = works.flatMap((work) => {
    if (!work.inLibrary) return [];
    const at = work.acquisitionUpdatedAt ?? work.addedAt ?? 0;
    const recent = at >= since && (!!work.acquisitionUpdatedAt || !work.wantToRead);
    if (!recent && !work.searches && !work.additionalAudio && !work.ebookDownload && work.mediaState?.state !== "queued" && work.mediaState?.state !== "failed") return [];
    const model = bookModel(work, { admin: false, mayGet: true });
    const { active, failed, noMatch } = fileOutcome(work, model);
    if (!active && !failed && !recent) return [];
    const audio = model.listen && !work.additionalAudio ? "Ready to listen" : noMatch ? "No clear match" : model.audiobook.line;
    const ebook = model.readEbookId && !work.ebookDownload ? "Ready to read" : model.ebook.line;
    return [{ workId: work.workId, title: work.title, author: work.author, at, active, failed, audio, ebook }];
  });
  items.sort((a, b) => Number(b.active) - Number(a.active) || b.at - a.at);
  const active = items.filter((item) => item.active).length;
  return items.slice(0, active + 5);
}
