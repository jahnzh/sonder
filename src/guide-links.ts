/**
 * Cross-linking Guide entities mentioned inside another Guide entry's copy (#955).
 *
 * Pure and shared by server (`server/guide-lookup.ts`, `server/guide-read.ts`) and client (`src/guide-local.ts`,
 * `src/components/LinkedGuideText.tsx`): finds whole-word, non-overlapping mentions of other visible Guide entities
 * (strictly at or before the active knowledge cutoff) while never linking the entry to itself.
 */

export type LinkedEntity = {
  id: string;
  canonicalName: string;
  surfaces: string[];
};

export type EntityLinkCandidate = {
  id: string;
  canonicalName: string;
  /** Canonical name and global aliases visible at the active cutoff. */
  names: readonly string[];
  /** Most recent mention ordinal at or before the cutoff (breaks ties on shared names). */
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
  const words = cleanSurface(surface).split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const body = words
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/gu, "['’]"))
    .join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu");
}

type Span = { start: number; end: number };
type EntitySpan = Span & {
  entryId: string;
  canonicalName: string;
  surface: string;
  isCanonical: boolean;
  latestOrdinal: number;
};

function blockedSpans(text: string, selfNames: readonly string[]): Span[] {
  const spans: Span[] = [];
  const seen = new Set<string>();
  for (const raw of selfNames) {
    const cleaned = cleanSurface(raw);
    if (cleaned.length < 2) continue;
    const key = foldSurface(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = surfacePattern(cleaned);
    if (!pattern) continue;
    for (const match of text.matchAll(pattern)) {
      spans.push({ start: match.index!, end: match.index! + match[0].length });
    }
  }
  return spans;
}

const overlaps = (a: Span, b: Span) => a.start < b.end && a.end > b.start;

type CompiledSurface = {
  entryId: string;
  canonicalName: string;
  surface: string;
  folded: string;
  isCanonical: boolean;
  latestOrdinal: number;
  pattern: RegExp;
};

function selectSpans(text: string, compiled: readonly CompiledSurface[], selfNames: readonly string[]): EntitySpan[] {
  if (!text || !compiled.length) return [];
  const foldedText = foldSurface(text);
  const blocked = blockedSpans(text, selfNames);
  const found: EntitySpan[] = [];
  for (const item of compiled) {
    if (!foldedText.includes(item.folded)) continue;
    item.pattern.lastIndex = 0;
    for (const match of text.matchAll(item.pattern)) {
      const span: EntitySpan = {
        start: match.index!,
        end: match.index! + match[0].length,
        entryId: item.entryId,
        canonicalName: item.canonicalName,
        surface: item.surface,
        isCanonical: item.isCanonical,
        latestOrdinal: item.latestOrdinal,
      };
      if (blocked.some((other) => overlaps(span, other))) continue;
      found.push(span);
    }
  }
  if (!found.length) return [];
  // Longest match wins so multi-word names ("Future Hunter") are never split by shorter sub-names ("Hunter").
  found.sort(
    (a, b) =>
      (b.end - b.start) - (a.end - a.start) ||
      a.start - b.start ||
      Number(b.isCanonical) - Number(a.isCanonical) ||
      b.latestOrdinal - a.latestOrdinal ||
      compareStrings(a.entryId, b.entryId),
  );
  const kept: EntitySpan[] = [];
  for (const span of found) {
    if (kept.some((other) => overlaps(span, other))) continue;
    kept.push(span);
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

/**
 * Finds the subset of `candidates` (excluding `selfId` and any of `selfNames`) whose canonical name or visible global
 * alias appears as a non-overlapping whole-word match in `texts`.
 */
export function findLinkedEntities(
  selfId: string,
  selfNames: readonly string[],
  texts: readonly string[],
  candidates: readonly EntityLinkCandidate[],
): LinkedEntity[] {
  const nonEmptyTexts = texts.filter((value) => !!value?.trim());
  if (!nonEmptyTexts.length || !candidates.length) return [];

  const selfFolded = new Set(selfNames.map(foldSurface).filter((key) => key.length >= 2));
  const combinedFolded = foldSurface(nonEmptyTexts.join(" \n "));

  type WinningSurface = {
    entryId: string;
    canonicalName: string;
    surface: string;
    folded: string;
    isCanonical: boolean;
    latestOrdinal: number;
  };
  const bySurface = new Map<string, WinningSurface>();

  for (const candidate of candidates) {
    if (candidate.id === selfId) continue;
    const canonicalClean = cleanSurface(candidate.canonicalName);
    const canonicalFolded = foldSurface(canonicalClean);
    const allNames = [candidate.canonicalName, ...candidate.names];
    for (const raw of allNames) {
      const surface = cleanSurface(raw);
      if (surface.length < 2) continue;
      const folded = foldSurface(surface);
      if (folded.length < 2 || selfFolded.has(folded)) continue;
      if (!combinedFolded.includes(folded)) continue;
      const isCanonical = folded === canonicalFolded;
      const existing = bySurface.get(folded);
      if (
        !existing ||
        (isCanonical && !existing.isCanonical) ||
        (isCanonical === existing.isCanonical &&
          (candidate.latestOrdinal > existing.latestOrdinal ||
            (candidate.latestOrdinal === existing.latestOrdinal && compareStrings(candidate.id, existing.entryId) < 0)))
      ) {
        bySurface.set(folded, {
          entryId: candidate.id,
          canonicalName: candidate.canonicalName,
          surface,
          folded,
          isCanonical,
          latestOrdinal: candidate.latestOrdinal,
        });
      }
    }
  }

  if (!bySurface.size) return [];

  const compiled: CompiledSurface[] = [];
  for (const item of bySurface.values()) {
    const pattern = surfacePattern(item.surface);
    if (pattern) compiled.push({ ...item, pattern });
  }
  if (!compiled.length) return [];

  const matched = new Map<string, { id: string; canonicalName: string; surfaces: Map<string, string> }>();
  for (const text of nonEmptyTexts) {
    for (const span of selectSpans(text, compiled, selfNames)) {
      let entry = matched.get(span.entryId);
      if (!entry) {
        entry = { id: span.entryId, canonicalName: span.canonicalName, surfaces: new Map() };
        matched.set(span.entryId, entry);
      }
      const key = foldSurface(span.surface);
      if (!entry.surfaces.has(key)) entry.surfaces.set(key, span.surface);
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

/** Splits `text` into plain-text and clickable entity segments using `linkedEntities`. */
export function segmentLinkedText(
  text: string,
  linkedEntities: readonly LinkedEntity[] | undefined,
  selfNames: readonly string[] = [],
): LinkedSegment[] {
  if (!text) return [];
  if (!linkedEntities?.length) return [{ type: "text", text }];

  const selfFolded = new Set(selfNames.map(foldSurface).filter((key) => key.length >= 2));
  const compiled: CompiledSurface[] = [];
  const seen = new Set<string>();
  for (const entity of linkedEntities) {
    const canonicalFolded = foldSurface(entity.canonicalName);
    const surfaces = entity.surfaces.length ? entity.surfaces : [entity.canonicalName];
    for (const raw of surfaces) {
      const surface = cleanSurface(raw);
      if (surface.length < 2) continue;
      const folded = foldSurface(surface);
      if (folded.length < 2 || selfFolded.has(folded) || seen.has(folded)) continue;
      seen.add(folded);
      const pattern = surfacePattern(surface);
      if (!pattern) continue;
      compiled.push({
        entryId: entity.id,
        canonicalName: entity.canonicalName,
        surface,
        folded,
        isCanonical: folded === canonicalFolded,
        latestOrdinal: 0,
        pattern,
      });
    }
  }

  const kept = selectSpans(text, compiled, selfNames);
  if (!kept.length) return [{ type: "text", text }];

  const segments: LinkedSegment[] = [];
  let cursor = 0;
  for (const span of kept) {
    if (span.start > cursor) segments.push({ type: "text", text: text.slice(cursor, span.start) });
    segments.push({
      type: "entity",
      text: text.slice(span.start, span.end),
      entryId: span.entryId,
      canonicalName: span.canonicalName,
    });
    cursor = span.end;
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) });
  return segments;
}
