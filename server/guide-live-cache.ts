/** Shared answers are keyed by edition, words, mode and cutoff; Complete never serves a spoiler-free request. */
import { sqlite } from "./db.ts";
import { sectionAt, type GuideBook, type GuideMode } from "./guide-state.ts";
import { optionalJev, withinJevBudget } from "./guide-jev.ts";
import type { GuideProvider } from "./guide-provider.ts";

export const liveQuery = (surface: string) => surface.trim().toLowerCase().replace(/\s+/g, " ");
export type LiveAnswer = {
  cached: boolean; answer: string; modelId: string | null; cutoffOrdinal: number; cutoffSectionTitle: string | null;
  mode: GuideMode; stale: boolean; newerMentions: number; createdAt: number;
};
type CacheRow = { answer: string; model_id: string | null; cutoff_ordinal: number; created_at: number };

/** Sentences are counted once even when both a literal name and an indexed alias occur. */
export function interveningMentions(book: GuideBook, editionId: string, surface: string, entryId: string | null | undefined, after: number, through: number) {
  const words = surface.trim().split(/\s+/u).filter(Boolean);
  const literal = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const pattern = literal ? new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "iu") : null;
  const ordinals = new Set<number>();
  for (let ordinal = Math.max(0, after + 1); ordinal <= Math.min(through, book.sentences.length - 1); ordinal++)
    if (pattern?.test(book.sentences[ordinal]!.text)) ordinals.add(ordinal);
  if (entryId) {
    const rows = sqlite.prepare(`SELECT DISTINCT m.ordinal FROM guide_mentions m JOIN guide_jobs j ON j.build_id=m.build_id
      JOIN guide_entries e ON e.id=m.entry_id WHERE j.ebook_edition_id=? AND j.is_active=1 AND e.id=? AND m.ordinal>? AND m.ordinal<=?`).all(editionId, entryId, after, through) as { ordinal: number }[];
    for (const row of rows) ordinals.add(row.ordinal);
  }
  return [...ordinals].sort((a, b) => a - b).map((ordinal) => book.sentences[ordinal]!.text);
}

export async function cachedLiveAnswer(options: {
  book: GuideBook; editionId: string; surface: string; entryId?: string | null; mode: GuideMode; cutoff: number;
  /** When present, Jev may assess freshness; it never generates or rewrites the cached answer. */
  provider?: GuideProvider;
  /** A lookup has a shorter latency budget than an explicit Ask. */
  jevTimeoutMs?: number;
}): Promise<LiveAnswer | null> {
  const { book, editionId, surface, entryId, mode, cutoff, provider, jevTimeoutMs } = options;
  const row = sqlite.prepare(`SELECT answer,model_id,cutoff_ordinal,created_at FROM guide_live_cache
    WHERE ebook_edition_id=? AND normalized_query=? AND mode=? AND ${mode === "spoiler_free" ? "cutoff_ordinal<=?" : "cutoff_ordinal=?"}
    ORDER BY cutoff_ordinal DESC,created_at DESC LIMIT 1`).get(editionId, liveQuery(surface), mode, cutoff) as CacheRow | undefined;
  if (!row) return null;
  const snippets = interveningMentions(book, editionId, surface, entryId, row.cutoff_ordinal, cutoff);
  let stale = snippets.length > 0;
  if (provider && stale) {
    const assessment = optionalJev(provider, editionId, { answer: row.answer, interveningMentions: snippets.slice(0, 30) }, {
      stale: { type: "noul", instructions: "Do the intervening mentions materially change or update the cached answer? Use only the supplied answer and mentions." },
    });
    const answers = jevTimeoutMs === undefined ? await assessment : await withinJevBudget(assessment, jevTimeoutMs);
    const value = answers?.stale as { noul?: unknown } | undefined;
    if (typeof value?.noul === "number") stale = value.noul >= 0.5;
  }
  return {
    cached: true, answer: row.answer, modelId: row.model_id, cutoffOrdinal: row.cutoff_ordinal,
    cutoffSectionTitle: row.cutoff_ordinal < 0 ? null : sectionAt(book, row.cutoff_ordinal)?.title ?? null,
    mode, stale, newerMentions: snippets.length, createdAt: row.created_at,
  };
}
