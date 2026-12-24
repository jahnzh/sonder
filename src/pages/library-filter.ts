// The Library's shelf by work (#577, spec #572 "The Library"; boards Library.dc.html, LibraryList.dc.html,
// DesktopLibrary.dc.html): which works a chip, a shelf (#721 part c1) and Search leave, in which order, which book the
// Continue card shows, the list row's line and what an empty shelf says. Pure functions of the stored works (with
// this device's newer places laid over them, `useStoredWorksWithPlaces`), so the unit tests read them as plain
// data. A page module: the server imports none of it.
import { coverMarks } from "../cover-marks";
import { downloadLine, WANT_TO_READ } from "../status-lines";
import type { LibraryWork } from "../types";
import { readingPercent, workProgress } from "../work-progress";
import { readable } from "../ebook-choice";
import { chosenRecording, placeLine } from "./book-model";
import { SERIES_CHIP } from "./library-series-model";

/** The chips in the boards' order, by the value the device remembers; "All books" is shown as "All". */
export const LIBRARY_CHIPS = ["All books", "In progress", "On device", "Finished", SERIES_CHIP, "Ready to listen", "Ready to read", "Not started", "Favorites"] as const;
export type LibraryChip = (typeof LIBRARY_CHIPS)[number];
export const ALL_CHIP: LibraryChip = "All books";

/** The chip's own text on the filter row. */
export function chipLabel(chip: LibraryChip): string {
  return chip === ALL_CHIP ? "All" : chip;
}

/**
 * The chip remembered on this device, read back. A value an earlier build stored, or none, is All; the earlier
 * Library's "Listening" and "Downloaded" are the chips that took their place.
 */
export function readChip(stored: string | null | undefined): LibraryChip {
  if (stored === "Listening") return "In progress";
  if (stored === "Downloaded") return "On device";
  return (LIBRARY_CHIPS as readonly string[]).includes(stored ?? "") ? (stored as LibraryChip) : ALL_CHIP;
}

export type SortOrder = "recent" | "title" | "author" | "progress";
export const SORT_ORDERS: readonly SortOrder[] = ["recent", "title", "author", "progress"];
export function readSort(stored: string | null | undefined): SortOrder {
  return (SORT_ORDERS as readonly string[]).includes(stored ?? "") ? (stored as SortOrder) : "recent";
}
export function readView(stored: string | null | undefined): "grid" | "list" {
  return stored === "grid" ? "grid" : "list";
}
export type LibraryView = "grid" | "list";

/** The sorts' names in the picker (Sort's choice rows). */
export const SORT_NAMES: Record<SortOrder, string> = { recent: "Recently added", title: "Title", author: "Author", progress: "Progress" };
/** The sorts' short names on the control ("Recent · Grid"). */
const SORT_SHORT: Record<SortOrder, string> = { recent: "Recent", title: "Title", author: "Author", progress: "Progress" };
const VIEW_NAMES: Record<LibraryView, string> = { grid: "Grid", list: "List" };

/** The sort-and-view control: its text ("Recent · Grid") and its name ("Sort and view: recent, grid"). */
export function controlLabel(sort: SortOrder, view: LibraryView): { text: string; name: string } {
  return {
    text: `${SORT_SHORT[sort]} · ${VIEW_NAMES[view]}`,
    name: `Sort and view: ${SORT_SHORT[sort].toLowerCase()}, ${VIEW_NAMES[view].toLowerCase()}`,
  };
}

/**
 * The Shelf filter, as the picker sets it (#721 part c1, replacing Hardcover's shelf and list): Want to read is the
 * user's own list (`LibraryWork.wantToRead`); Reading and Finished come from their own progress (`workProgress`).
 */
export type ShelfFilter = "all" | "want-to-read" | "reading" | "finished";
export const SHELVES: readonly Exclude<ShelfFilter, "all">[] = ["want-to-read", "reading", "finished"];
export const NO_SHELF: ShelfFilter = "all";
/** The shelves' names in the picker, on the chip that clears one and in an empty shelf's line. */
export const SHELF_NAMES: Record<ShelfFilter, string> = {
  all: "All shelves",
  "want-to-read": WANT_TO_READ,
  reading: "Reading",
  finished: "Finished",
};

/**
 * The shelf remembered on this device, read back. Without one, the Hardcover filter an earlier build stored is read
 * as the shelf it stood for (Hardcover's Want to read, Currently reading and Read: 1, 2 and 3); a list, another
 * Hardcover shelf or anything else is no shelf.
 */
export function readShelf(stored: string | null | undefined, legacyHardcover?: string | null): ShelfFilter {
  if ((SHELVES as readonly string[]).includes(stored ?? "")) return stored as ShelfFilter;
  if (stored != null) return NO_SHELF;
  try {
    const value = JSON.parse(legacyHardcover ?? "null") as { shelf?: unknown } | null;
    const shelf = value && typeof value === "object" ? value.shelf : null;
    return shelf === "1" ? "want-to-read" : shelf === "2" ? "reading" : shelf === "3" ? "finished" : NO_SHELF;
  } catch {
    return NO_SHELF;
  }
}

/** The Shelf list in the picker: All shelves, then Want to read, Reading and Finished. */
export function shelfChoices(): { value: ShelfFilter; label: string }[] {
  return (["all", ...SHELVES] as ShelfFilter[]).map((value) => ({ value, label: SHELF_NAMES[value] }));
}

/** The chip under the heading for the shelf in use: it names the shelf and clears it with a tap; none for All. */
export function shelfChip(shelf: ShelfFilter): { text: string; name: string } | null {
  return shelf === "all" ? null : { text: SHELF_NAMES[shelf], name: `Clear the shelf: ${SHELF_NAMES[shelf]}` };
}

export type ShelfInput = {
  chip: LibraryChip;
  query: string;
  /** Work ids (the favourites by work). */
  favorites: readonly string[];
  /** Works kept on this device and complete (Keep on this device, #552). */
  onDevice: ReadonlySet<string>;
  shelf: ShelfFilter;
};

/** Lower case without accents, for Search. */
function folded(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();
}

/** Search: every word of the query is in the title or the author (case and accents ignored), as `GET /api/works` matches. */
export function matchesSearch(work: Pick<LibraryWork, "title" | "author">, query: string): boolean {
  const words = folded(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = folded(`${work.title} ${work.author}`);
  return words.every((word) => text.includes(word));
}

/** Whether a work is under a chip. Series shows its own list in place of the shelf, so every work passes it. */
export function underChip(work: LibraryWork, chip: LibraryChip, favorites: readonly string[], onDevice: ReadonlySet<string>): boolean {
  switch (chip) {
    case "In progress":
      return workProgress(work) === "in-progress";
    case "Ready to listen":
      return !!chosenRecording(work)?.tracks.length;
    case "Ready to read":
      return work.ebooks.some(readable);
    case "Not started":
      return workProgress(work) === "not-started";
    case "Finished":
      return workProgress(work) === "finished";
    case "On device":
      return onDevice.has(work.workId);
    case "Favorites":
      return favorites.includes(work.workId);
    default:
      return true;
  }
}

/** The shelf: Want to read by the user's own list, Reading and Finished by their own progress; it narrows with the chip. */
export function underShelf(work: LibraryWork, shelf: ShelfFilter): boolean {
  switch (shelf) {
    case "want-to-read":
      return !!work.wantToRead;
    case "reading":
      return workProgress(work) === "in-progress";
    case "finished":
      return workProgress(work) === "finished";
    default:
      return true;
  }
}

/** The works the chip, the shelf and Search leave, in the order given. */
export function filterLibrary(works: readonly LibraryWork[], input: ShelfInput): LibraryWork[] {
  return works.filter(
    (work) =>
      matchesSearch(work, input.query) &&
      underChip(work, input.chip, input.favorites, input.onDevice) &&
      underShelf(work, input.shelf),
  );
}

/** The newest place of a work: of any recording or ebook edition, each on its own (places are never merged). */
export function latestPlace(work: LibraryWork): number {
  return Math.max(0, ...work.recordings.map((r) => r.progress?.updatedAt ?? 0), ...work.ebooks.map((e) => e.place?.updatedAt ?? 0));
}

/**
 * How far into a work its user is, 0 to 1, for the Progress sort: 1 when Finished, else the furthest of its own
 * places (a recording's elapsed share, an ebook's progression). Recordings are never added together.
 */
export function progressFraction(work: LibraryWork): number {
  if (workProgress(work) === "finished") return 1;
  const audio = work.recordings.map((recording) => {
    const place = recording.progress;
    if (!place) return 0;
    const index = recording.tracks.findIndex((track) => track.id === place.trackId);
    const total = recording.tracks.reduce((sum, track) => sum + track.duration, 0);
    if (index < 0 || total <= 0) return 0;
    return Math.min(1, (recording.tracks.slice(0, index).reduce((sum, track) => sum + track.duration, 0) + place.position) / total);
  });
  const reading = work.ebooks.map((ebook) => ebook.place?.progression ?? 0);
  return Math.max(0, ...audio, ...reading);
}

/** Sorts a copy: Recently added (newest first), Title, Author, Progress (furthest first); ties by title. */
export function sortLibrary(works: readonly LibraryWork[], order: SortOrder): LibraryWork[] {
  const byTitle = (a: LibraryWork, b: LibraryWork) => a.title.localeCompare(b.title) || a.workId.localeCompare(b.workId);
  const compare = (a: LibraryWork, b: LibraryWork): number => {
    switch (order) {
      case "title":
        return 0;
      case "author":
        return a.author.localeCompare(b.author);
      case "progress":
        return progressFraction(b) - progressFraction(a);
      default:
        return (b.addedAt ?? 0) - (a.addedAt ?? 0);
    }
  };
  return [...works].sort((a, b) => compare(a, b) || byTitle(a, b));
}

/** Continue is shown only on All, with no shelf and no search. */
export function continueShown(chip: LibraryChip, query: string, shelf: ShelfFilter): boolean {
  return chip === ALL_CHIP && !query.trim() && shelf === "all";
}

/** The list row's line: the download's line while the first file is on its way, else the Book page's place line. */
export function listLine(work: LibraryWork): string {
  const marks = coverMarks(work);
  if (marks.kind === "downloading") return downloadLine({ status: "downloading", progress: marks.percent / 100 }) ?? "";
  return placeLine(work, null);
}

/** The heading over the shelf: the chip's name ("All books", "In progress", …). */
export function shelfHeading(chip: LibraryChip): string {
  return chip;
}

/**
 * What an empty shelf says. A library with no book at all: "No books yet" with Find a book. A chip, a shelf or Search
 * that leaves none: "No books", what is in use (the chip, the shelf by name, the search), and Clear filters.
 */
export function emptyShelf(
  total: number,
  input: Pick<ShelfInput, "chip" | "query" | "shelf">,
): { title: string; inUse: string[]; action: "clear" | "find" } {
  if (total === 0) return { title: "No books yet", inUse: [], action: "find" };
  const inUse: string[] = [];
  if (input.chip !== ALL_CHIP) inUse.push(input.chip);
  if (input.shelf !== "all") inUse.push(SHELF_NAMES[input.shelf]);
  if (input.query.trim()) inUse.push(`“${input.query.trim()}”`);
  return { title: "No books", inUse, action: "clear" };
}

/** A volume the Library can offer: something of it opens, and nothing it opens is marked faulty. */
const opens = (work: LibraryWork) => librarySource(work, false, true) !== null || work.ebooks.some(readable);
/** The last volume a label names: 3 for the collected "1-3", else the volume's own number. */
function lastVolume(label: string, position: number): number {
  const range = /\d+(?:\.\d+)?\s*[-–—]\s*(\d+(?:\.\d+)?)\s*$/.exec(label);
  return Math.max(position, range ? Number(range[1]) : position);
}

/**
 * What stands above the shelf: the four books In progress with the newest places (Continue), and at most six series
 * (Continue a series), each with the volume in progress or else the first unread one after the volume finished last. A
 * volume needs a number of its own, a file that opens and is not marked faulty, and is not shown twice; an order is
 * never read out of a title.
 */
export function libraryShortcuts(works: readonly LibraryWork[]) {
  const members = works.filter((work) => work.inLibrary);
  const recent = members.filter((work) => workProgress(work) === "in-progress")
    .sort((a, b) => latestPlace(b) - latestPlace(a)).slice(0, 4);
  type Entry = { work: LibraryWork; id: string; name: string; position: number; label: string };
  const groups = new Map<string, Entry[]>();
  for (const work of members) {
    for (const { id, name, position, positionLabel } of work.series) {
      if (!id || !name.trim() || position == null || !Number.isFinite(position)) continue;
      const entries = groups.get(id) ?? [];
      entries.push({ work, id, name, position, label: positionLabel || String(position) });
      groups.set(id, entries);
    }
  }
  const seen = new Set(recent.map((work) => work.workId));
  const series: Entry[] = [];
  const candidates = [...groups.values()].flatMap((entries) => {
    entries.sort((a, b) => a.position - b.position);
    const started = entries.filter(({ work }) => workProgress(work) !== "not-started");
    if (!started.length) return [];
    const active = started.filter(({ work }) => workProgress(work) === "in-progress")
      .sort((a, b) => latestPlace(b.work) - latestPlace(a.work))[0];
    // A volume marked Finished without a place has no time: then the furthest one counts.
    const last = [...started].sort((a, b) => latestPlace(b.work) - latestPlace(a.work) || lastVolume(b.label, b.position) - lastVolume(a.label, a.position))[0];
    const read = lastVolume(last.label, last.position);
    const entry = active ?? entries.find(({ work, position }) => position > read && workProgress(work) === "not-started");
    if (!entry || !opens(entry.work)) return [];
    return [{ entry, updated: latestPlace((active ?? last).work) }];
  });
  for (const { entry } of candidates.sort((a, b) => b.updated - a.updated)) {
    if (seen.has(entry.work.workId)) continue;
    seen.add(entry.work.workId);
    series.push(entry);
    if (series.length === 6) break;
  }
  return { recent, series };
}

/** The place line without its chapter, for a list row and a Continue card; the ebook's percentage for a book that is read. */
export function shortPlace(work: LibraryWork): string {
  const line = listLine(work);
  if (workProgress(work) !== "in-progress" || coverMarks(work).kind === "downloading") return line;
  const percent = readingPercent(work);
  if (percent != null) return `${percent}% of the ebook`;
  if (line === "Not started") return `${Math.round(progressFraction(work) * 100)}% complete`;
  return line.replace(/^Chapter [0-9]+ · /, "");
}

/** Where a row's book plays from: this device (kept and complete), a stream while there is a connection, or neither. */
export function librarySource(work: LibraryWork, kept: boolean, online: boolean): "On device" | "Stream" | null {
  if (kept) return "On device";
  const recording = chosenRecording(work);
  if (!online || !recording?.tracks.length || recording.faults?.recording) return null;
  const available = recording.tracks.every((track) =>
    (!recording.faults?.server && (recording.serverStored || track.serverAvailable || track.sourceType === "local")) ||
    (!recording.faults?.original && track.sourceType !== "local"),
  );
  return available ? "Stream" : null;
}
