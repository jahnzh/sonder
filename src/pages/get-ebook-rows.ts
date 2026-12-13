// The rows of the Get ebook sheet (#604, spec #600 "The rows" (an edition), "What the line under the button says";
// board GetEbook.dc.html; #901). Pure: no React, no window. One row per edition a source lists: its first line the
// title the source gives, its second line format in capitals, size, language, year and the source (a Prowlarr
// release's indexer and seeders); "Already added", with the row off, when the work already has this file
// (`<source>-<md5>` among its ebook editions); "VIP only", off too, for a MyAnonamouse torrent the account cannot
// get (#973). EPUBs first, then PDFs, each in the sources' order and then the source's, the VIP-only ones of a format
// after its others.
import type { EbookResult, LibraryWork } from "../types";
import { isWebAddress, VIP_ONLY, type SourceLink } from "./get-source-link";

const DOT = " · ";

export type EbookSourceId = NonNullable<EbookResult["source"]>;
export const EBOOK_SOURCE_NAMES: Record<EbookSourceId, string> = {
  libgen: "Library Genesis",
  annas: "Anna’s Archive",
  zlib: "Z-Library",
  libgenrs: "Library Genesis (libgen.rs)",
  prowlarr: "Prowlarr",
  standardebooks: "Standard Ebooks",
  gutenberg: "Project Gutenberg",
  mam: "MyAnonamouse",
};
/** A result's source; an older server's Library Genesis file has none. */
export const sourceOf = (result: Pick<EbookResult, "source">): EbookSourceId => (result.source && result.source in EBOOK_SOURCE_NAMES ? result.source : "libgen");

/** Where the row's edition is listed: the source, or a Prowlarr release's indexer with its seeders. */
export function editionSource(result: Pick<EbookResult, "source" | "indexer" | "seeders">) {
  const source = sourceOf(result);
  const seeders = knownSeeders(result.seeders) ? `${result.seeders} ${result.seeders === 1 ? "seeder" : "seeders"}` : null;
  // A MyAnonamouse torrent says its seeders too (#911).
  if (source === "mam") return [EBOOK_SOURCE_NAMES.mam, seeders].filter(Boolean).join(DOT);
  if (source !== "prowlarr") return EBOOK_SOURCE_NAMES[source];
  return [result.indexer?.trim() ? `${result.indexer.trim()} via Prowlarr` : "Prowlarr", seeders].filter(Boolean).join(DOT);
}

function knownSeeders(count: EbookResult["seeders"]): count is number {
  return typeof count === "number" && Number.isInteger(count) && count >= 0;
}

export function isEbookTorrent(result: Pick<EbookResult, "source"> | null | undefined) {
  return result?.source === "prowlarr" || result?.source === "mam";
}

function availabilityEdge(result: EbookResult): EditionRow["edge"] {
  if (result.cached === true) return { text: "Cached", now: true };
  if (!isEbookTorrent(result)) return null;
  if (!knownSeeders(result.seeders)) return { text: "Availability unknown" };
  if (result.seeders === 0) return { text: "May stall" };
  return null;
}

export type EditionRow = {
  /** The id the edition gets on the server, `<source>-<md5>`, and the row's value. */
  id: string;
  first: string;
  second: string;
  /** Availability, or why the row is disabled. */
  edge: { text: string; now?: boolean } | null;
  disabled: boolean;
  /** The result as Get this edition sends it. */
  result: EbookResult;
};

export const ALREADY_ADDED = "Already added";

/**
 * The id the server stores a source's file under (server/ebooks.ts `ebookEditionId`); a Prowlarr row's is its
 * release. Library Genesis, the libgen.rs family and Anna’s Archive name a file by its md5: a file several of them list
 * is one row (the first source's), and "Already added" from each.
 */
export const editionId = (result: Pick<EbookResult, "source" | "md5">) => {
  const source = sourceOf(result);
  return `${["libgen", "libgenrs", "annas"].includes(source) ? "libgen" : source}-${result.md5.toLowerCase()}`;
};

export function editionRow(result: EbookResult, added: ReadonlySet<string>): EditionRow {
  const id = editionId(result);
  const facts = [
    result.extension?.toUpperCase() || null,
    result.size?.trim() || null,
    result.language?.trim() || null,
    result.year?.trim() || null,
    editionSource(result),
  ];
  const already = added.has(id);
  return {
    id,
    first: result.title?.trim() || result.extension.toUpperCase(),
    second: facts.filter((fact): fact is string => !!fact).join(DOT),
    edge: already ? { text: ALREADY_ADDED } : result.vipOnly ? { text: VIP_ONLY } : availabilityEdge(result),
    disabled: already || !!result.vipOnly,
    result,
  };
}

/** The ids of the work's ebook editions, lower-cased as `editionId` writes them. */
export function addedEditions(work: Pick<LibraryWork, "ebooks"> | null | undefined): Set<string> {
  return new Set((work?.ebooks ?? []).map((ebook) => ebook.id.toLowerCase()));
}

/**
 * The rows for the sources' answers: EPUBs before PDFs (the reader opens an EPUB), each in the owner's order of
 * sources (#911): TorBox's cached torrents, then MyAnonamouse's, then the others in the order given; one row per file.
 * A MyAnonamouse torrent for VIP members only (#973) comes after the editions of its format that can be got.
 */
export function editionRows(results: EbookResult[], added: ReadonlySet<string>): EditionRow[] {
  const seen = new Set<string>();
  const unique = results.filter((result) => {
    const id = editionId(result);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const rank = (result: EbookResult) => (result.extension === "epub" ? 0 : 1);
  const tier = (result: EbookResult) => (result.vipOnly ? 3 : result.cached ? 0 : sourceOf(result) === "mam" ? 1 : 2);
  // Array.prototype.sort is stable: each format keeps the sources' order.
  return [...unique].sort((a, b) => rank(a) - rank(b) || tier(a) - tier(b)).map((result) => editionRow(result, added));
}

export const LINE_EPUB_CHECKED = "Saved on the server, then checked against the narration.";
export const LINE_EPUB = "Saved on the server.";
export const LINE_PDF = "Saved on the server. Opens in another app.";
/** A Prowlarr release is a torrent (#901): it is downloaded first, in Activity, and then joins the book. */
export const LINE_TORRENT = "Downloaded as a torrent first. It joins the book when the download ends.";
/** A MyAnonamouse release is a private torrent (#911): the server's own client gets it and keeps seeding it. */
export const LINE_MAM = "Downloaded as a torrent to your server first and kept seeding on MyAnonamouse. It joins the book when the download ends.";

/**
 * The line under Get this edition: nothing while no row is chosen; a PDF is kept for other apps; an EPUB is checked
 * against the narration when the work has a recording.
 */
export function getEditionLine(result: (Pick<EbookResult, "extension"> & Partial<Pick<EbookResult, "source">>) | null, work: Pick<LibraryWork, "recordings"> | null): string | null {
  if (!result) return null;
  if (result.source === "prowlarr") return LINE_TORRENT;
  if (result.source === "mam") return LINE_MAM;
  if (result.extension !== "epub") return LINE_PDF;
  return work && work.recordings.length > 0 ? LINE_EPUB_CHECKED : LINE_EPUB;
}

/** The link in the footer to the chosen edition's page on its source (#889, #901); none without an http(s) address. */
export function editionSourceLink(result: Pick<EbookResult, "url" | "source" | "indexer"> | null | undefined): SourceLink | null {
  if (!result || !isWebAddress(result.url)) return null;
  const source = sourceOf(result);
  // A Prowlarr release's page is its indexer's.
  const name = source === "prowlarr" ? result.indexer?.trim() || EBOOK_SOURCE_NAMES.prowlarr : EBOOK_SOURCE_NAMES[source];
  return { text: `On ${name}`, href: result.url.trim() };
}
