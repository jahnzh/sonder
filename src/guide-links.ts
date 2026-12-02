/**
 * Links from a Guide entry's words to the other Guide entries they name (#955).
 *
 * Pure, and one module for the server (`server/guide-lookup.ts`, `server/guide-read.ts`), the Guide on this device
 * (`src/guide-local.ts`) and the page (`src/components/LinkedGuideText.tsx`), so all of them find the same names. The
 * callers pass only the entries and aliases the reader may see at the knowledge cutoff; nothing here widens that.
 *
 * A name is linked where it stands as whole words (a possessive's "'s" may follow). Where two names overlap, the
 * longer one is taken ("Future Hunter", never the "Hunter" inside it). The entry's own names are never links, but a
 * longer name that holds one is ("Royal Court of Princess Donut" in Donut's entry). A one-word name written with a
 * capital is a name only where the text has the capital ("Will", never "he will").
 */

export type LinkedEntity = {
  id: string;
  canonicalName: string;
  surfaces: string[];
};

export type EntityLinkCandidate = {
  id: string;
  canonicalName: string;
  /** The entry's global aliases the reader may see at the cutoff; its canonical name is always tried too. */
  names: readonly string[];
  /** Its latest mention at or before the cutoff: the entry that owns a name two entries share. */
  latestOrdinal: number;
};

export type LinkedSegment =
  | { type: "text"; text: string }
  | { type: "entity"; text: string; entryId: string; canonicalName: string };

const cleanSurface = (text: string) => text.trim().replace(/\s+/gu, " ");
const foldSurface = (text: string) => cleanSurface(text).normalize("NFKC").toLowerCase().replace(/’/gu, "'");
const nocase = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function surfacePattern(surface: string): RegExp | null {
  const words = surface.split(" ").filter(Boolean);
  if (!words.length) return null;
  const body = words
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/gu, "['’]"))
    .join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu");
}

/** A one-word name written with a capital is found only where the text has the capital too. */
function capitalKept(surface: string, found: string): boolean {
  if (surface.includes(" ")) return true;
  const [first] = surface;
  const [start] = found;
  return !first || !start || first === first.toLowerCase() || start !== start.toLowerCase();
}

/** A name to find. `entryId` is null for one of the entry's own names: it holds its place and is never a link. */
type Surface = { entryId: string | null; canonicalName: string; surface: string; folded: string; pattern: RegExp };
type Span = { start: number; end: number; found: Surface };

/** The name ready to be found, or null for one too short to be a name or already in `seen`. */
function compile(entryId: string | null, canonicalName: string, raw: string, seen: Set<string>): Surface | null {
  const surface = cleanSurface(raw);
  const folded = foldSurface(surface);
  if (surface.length < 2 || folded.length < 2 || seen.has(folded)) return null;
  const pattern = surfacePattern(surface);
  if (!pattern) return null;
  seen.add(folded);
  return { entryId, canonicalName, surface, folded, pattern };
}

/** The entry's own names, first into `seen` so that no other entry is linked by one of them. */
const ownSurfaces = (selfNames: readonly string[], seen: Set<string>) =>
  selfNames.flatMap((name) => compile(null, "", name, seen) ?? []);

/** The other entries' names found in `text`, none overlapping another: the longer first, then the earlier. */
function selectSpans(text: string, surfaces: readonly Surface[]): Span[] {
  if (!text || !surfaces.some((item) => item.entryId !== null)) return [];
  const foldedText = foldSurface(text);
  const found: Span[] = [];
  for (const item of surfaces) {
    if (!foldedText.includes(item.folded)) continue;
    for (const match of text.matchAll(item.pattern)) {
      if (capitalKept(item.surface, match[0])) found.push({ start: match.index!, end: match.index! + match[0].length, found: item });
    }
  }
  found.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept: Span[] = [];
  for (const span of found) {
    if (!kept.some((other) => span.start < other.end && span.end > other.start)) kept.push(span);
  }
  return kept.filter((span) => span.found.entryId !== null).sort((a, b) => a.start - b.start);
}

/**
 * The entries of `candidates` that `texts` name, each with the names it was found by. `selfId` and `selfNames` are the
 * entry the texts belong to (an empty id and no names for a text that belongs to none).
 */
export function findLinkedEntities(
  selfId: string,
  selfNames: readonly string[],
  texts: readonly string[],
  candidates: readonly EntityLinkCandidate[],
): LinkedEntity[] {
  const shown = texts.filter((value) => !!value?.trim());
  if (!shown.length || !candidates.length) return [];

  const seen = new Set<string>();
  const surfaces = ownSurfaces(selfNames, seen);
  const combined = foldSurface(shown.join(" \n "));

  // A name two entries share goes to the entry whose canonical name it is, else to the one mentioned latest.
  const owners = new Map<string, { candidate: EntityLinkCandidate; surface: string; isCanonical: boolean }>();
  for (const candidate of candidates) {
    if (candidate.id === selfId) continue;
    const canonicalFolded = foldSurface(candidate.canonicalName);
    for (const raw of [candidate.canonicalName, ...candidate.names]) {
      const surface = cleanSurface(raw);
      const folded = foldSurface(surface);
      if (surface.length < 2 || folded.length < 2 || seen.has(folded) || !combined.includes(folded)) continue;
      const isCanonical = folded === canonicalFolded;
      const owner = owners.get(folded);
      if (
        !owner ||
        (isCanonical && !owner.isCanonical) ||
        (isCanonical === owner.isCanonical &&
          (candidate.latestOrdinal > owner.candidate.latestOrdinal ||
            (candidate.latestOrdinal === owner.candidate.latestOrdinal && compareStrings(candidate.id, owner.candidate.id) < 0)))
      ) {
        owners.set(folded, { candidate, surface, isCanonical });
      }
    }
  }
  for (const owner of owners.values()) {
    const item = compile(owner.candidate.id, owner.candidate.canonicalName, owner.surface, seen);
    if (item) surfaces.push(item);
  }

  const matched = new Map<string, { id: string; canonicalName: string; surfaces: Map<string, string> }>();
  for (const text of shown) {
    for (const { found } of selectSpans(text, surfaces)) {
      let entry = matched.get(found.entryId!);
      if (!entry) {
        entry = { id: found.entryId!, canonicalName: found.canonicalName, surfaces: new Map() };
        matched.set(entry.id, entry);
      }
      if (!entry.surfaces.has(found.folded)) entry.surfaces.set(found.folded, found.surface);
    }
  }

  return [...matched.values()]
    .map((entry) => ({
      id: entry.id,
      canonicalName: entry.canonicalName,
      surfaces: [...entry.surfaces.values()].sort((a, b) => b.length - a.length || compareStrings(nocase(a), nocase(b))),
    }))
    .sort((a, b) => compareStrings(nocase(a.canonicalName), nocase(b.canonicalName)) || compareStrings(a.id, b.id));
}

// An entry's every text is cut with the one list of its links, so the list's names are made ready once, not per text
// (a main character has some 250 milestones and 170 links).
const readyLinks = new WeakMap<readonly LinkedEntity[], { own: string; surfaces: Surface[] }>();
function linkSurfaces(linkedEntities: readonly LinkedEntity[], selfNames: readonly string[]): Surface[] {
  const own = selfNames.join("\n");
  const ready = readyLinks.get(linkedEntities);
  if (ready?.own === own) return ready.surfaces;
  const seen = new Set<string>();
  const surfaces = ownSurfaces(selfNames, seen);
  for (const entity of linkedEntities) {
    for (const raw of entity.surfaces.length ? entity.surfaces : [entity.canonicalName]) {
      const item = compile(entity.id, entity.canonicalName, raw, seen);
      if (item) surfaces.push(item);
    }
  }
  readyLinks.set(linkedEntities, { own, surfaces });
  return surfaces;
}

/** `text` as plain words and the names of `linkedEntities` in it, by the same rules that found them. */
export function segmentLinkedText(
  text: string,
  linkedEntities: readonly LinkedEntity[] | undefined,
  selfNames: readonly string[] = [],
): LinkedSegment[] {
  if (!text) return [];
  if (!linkedEntities?.length) return [{ type: "text", text }];

  const kept = selectSpans(text, linkSurfaces(linkedEntities, selfNames));
  if (!kept.length) return [{ type: "text", text }];

  const segments: LinkedSegment[] = [];
  let cursor = 0;
  for (const span of kept) {
    if (span.start > cursor) segments.push({ type: "text", text: text.slice(cursor, span.start) });
    segments.push({
      type: "entity",
      text: text.slice(span.start, span.end),
      entryId: span.found.entryId!,
      canonicalName: span.found.canonicalName,
    });
    cursor = span.end;
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) });
  return segments;
}
