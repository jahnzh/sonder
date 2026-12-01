/**
 * Term highlights (#937, GLOSSARY "Term highlight", board ReaderMarks.dc.html): which mentions of the Guide's entries
 * the reader's text band underlines, by the reader's choice (`Off`, `Smart`, `All`) and within their mode and
 * knowledge cutoff.
 *
 * - Off marks nothing.
 * - All marks the first mention in every section of each entry the Guide shows at the cutoff.
 * - Smart (the Phase 1 `smart-gap5` rule) marks such a first mention only when the entry is new there, has not come up
 *   for five sections or more, or stands out (a salience of 1.5 or more).
 *
 * Spoiler-free, nothing after the cutoff is marked (never above the reader's position, and for a Guide still being
 * prepared never after its committed chunks): only mentions at or before it, of entries introduced at or before it
 * with a milestone snapshot that ends at or before it, as the Guide page shows them; a mention by an alias the Guide
 * does not reveal yet is not marked. Within a sentence marks never overlap: the earlier, then the longer, wins.
 *
 * Pure: no DOM. The server must not import this file.
 */
import type { GuideBundle, GuideMode } from "./guide-types";
import { guideLimit, norm } from "./guide-local";

export type TermHighlights = "off" | "smart" | "all";
/** One marked mention in its sentence: the stored offsets of the server's text of it (`locateSurface` finds the page's). */
export type TermMarkSpan = { entryId: string; surface: string; charStart: number; charEnd: number; ordinal: number };

/** Smart: an entry back after this many sections or more is marked again. */
export const SMART_GAP = 5;
/** Smart: a mention this salient or more is marked. */
export const SMART_SALIENCE = 1.5;

/** The state the marks follow: the mode, and the cutoff and position as the server's state gives them. */
export type MarkState = { mode: GuideMode; cutoffOrdinal: number | null; currentOrdinal: number | null };

/** The last ordinal a mark may be at, or -1 for none: spoiler-free never above the cutoff nor the position. */
export function markLimit(bundle: Pick<GuideBundle, "status" | "completedEndOrdinal">, state: MarkState) {
  if (state.mode === "complete") return guideLimit(bundle, "complete", 0);
  const cutoff = Math.min(state.cutoffOrdinal ?? -1, state.currentOrdinal ?? -1);
  return cutoff < 0 ? -1 : guideLimit(bundle, "spoiler_free", cutoff);
}

/** The marks of a book by sentence id, for `setTermMarks` of the prepared view. */
export function selectTermMarks(bundle: GuideBundle | null | undefined, state: MarkState | null | undefined, policy: TermHighlights): Map<string, TermMarkSpan[]> {
  const marks = new Map<string, TermMarkSpan[]>();
  if (!bundle || !state || policy === "off") return marks;
  const limit = markLimit(bundle, state);
  if (limit < 0) return marks;
  // The entries the Guide shows at the limit: introduced by it, with a snapshot that ends by it.
  const snapshotted = new Set(bundle.snapshots.filter((snapshot) => snapshot.endOrdinal <= limit).map((snapshot) => snapshot.entryId));
  const visible = new Set(bundle.entries.filter((entry) => entry.firstOrdinal <= limit && snapshotted.has(entry.id)).map((entry) => entry.id));
  // An alias not revealed by the limit: a mention by it is not marked.
  const hidden = new Map<string, Set<string>>();
  const revealed = new Map<string, Set<string>>();
  for (const alias of bundle.aliases) {
    const into = alias.firstOrdinal <= limit ? revealed : hidden;
    const set = into.get(alias.entryId) ?? new Set<string>();
    set.add(alias.normalizedSurface || norm(alias.surface));
    into.set(alias.entryId, set);
  }
  for (const mention of bundle.mentions) {
    if (mention.ordinal > limit || !visible.has(mention.entryId) || !mention.isFirstInSection) continue;
    if (policy === "smart" && !(mention.sectionsSincePrior === null || mention.sectionsSincePrior >= SMART_GAP || mention.salienceScore >= SMART_SALIENCE)) continue;
    const surface = norm(mention.surface);
    if (hidden.get(mention.entryId)?.has(surface) && !revealed.get(mention.entryId)?.has(surface)) continue;
    if (mention.charEnd <= mention.charStart) continue;
    const list = marks.get(mention.sentenceId) ?? [];
    list.push({ entryId: mention.entryId, surface: mention.surface, charStart: mention.charStart, charEnd: mention.charEnd, ordinal: mention.ordinal });
    marks.set(mention.sentenceId, list);
  }
  for (const [sentence, list] of marks) marks.set(sentence, withoutOverlaps(list));
  return marks;
}

/** Marks that never overlap: by start, the earlier first, then the longer; one that overlaps a kept mark goes. */
export function withoutOverlaps<T extends { charStart: number; charEnd: number }>(spans: readonly T[]): T[] {
  const sorted = [...spans].sort((a, b) => a.charStart - b.charStart || (b.charEnd - b.charStart) - (a.charEnd - a.charStart));
  const kept: T[] = [];
  for (const span of sorted) {
    const last = kept[kept.length - 1];
    if (last && span.charStart < last.charEnd) continue;
    kept.push(span);
  }
  return kept;
}

/**
 * Where a mention's words stand in a sentence's text as the page holds it, which may differ from the server's by a
 * space or two: the occurrence of the surface, as whole words and in any case, nearest the stored start. Null when the
 * words are not in it.
 */
export function locateSurface(text: string, surface: string, near: number): { start: number; end: number } | null {
  const words = surface.trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]")).join("\\s+");
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu");
  let best: { start: number; end: number } | null = null;
  for (const found of text.matchAll(pattern)) {
    const start = found.index!;
    if (!best || Math.abs(start - near) < Math.abs(best.start - near)) best = { start, end: start + found[0].length };
  }
  return best;
}
