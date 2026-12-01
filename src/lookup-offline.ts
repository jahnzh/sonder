/** Earlier literal mentions from a kept book, bounded by the last known reader-specific Guide cutoff. */
import type { ReaderSection } from "./reading-types";
import type { GuideState, LookupAnswer, LookupPassage, LookupRequest } from "./lookup-card-model";

export function offlineLookup(sections: readonly ReaderSection[], request: LookupRequest, saved: GuideState, position: number | null, requested?: Pick<GuideState, "mode" | "cutoffOrdinal">): LookupAnswer {
  const sentences = sections.flatMap((section) => section.paragraphs.map((paragraph) => ({ ...paragraph, sectionIndex: section.index, sectionTitle: section.title })));
  const place = sentences.findIndex((sentence) => sentence.id === request.sentence);
  const current = Math.min(saved.currentOrdinal ?? -1, position ?? Number.POSITIVE_INFINITY, place >= 0 ? place : Number.POSITIVE_INFINITY);
  const mode = saved.mode === "complete" && requested?.mode !== "spoiler_free" ? "complete" : "spoiler_free";
  const cutoff = mode === "complete" ? sentences.length - 1 : Math.min(saved.cutoffOrdinal ?? -1, requested?.cutoffOrdinal ?? Number.POSITIVE_INFINITY, current);
  const limit = Math.min(cutoff, place >= 0 ? place - 1 : -1);
  const words = request.surface.trim().replace(/['’]s$/iu, "").split(/\s+/u).filter(Boolean);
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]")).join("\\s+");
  const pattern = body ? new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu") : null;
  const earlierMentions: LookupPassage[] = [];
  for (let ordinal = limit; ordinal >= 0 && earlierMentions.length < 5; ordinal--) {
    const sentence = sentences[ordinal];
    if (sentence && pattern?.test(sentence.text)) earlierMentions.push({ sentenceId: sentence.id, ordinal, sectionIndex: sentence.sectionIndex, sectionTitle: sentence.sectionTitle, quote: sentence.text.trim().slice(0, 300) });
  }
  const section = saved.sections.find((item) => cutoff >= item.startOrdinal && cutoff <= item.endOrdinal);
  const currentSection = saved.sections.find((item) => current >= item.startOrdinal && current <= item.endOrdinal);
  const state: GuideState = mode === "complete" ? saved : { ...saved, mode, cutoffOrdinal: cutoff, cutoffSentenceId: sentences[cutoff]?.id ?? null,
    cutoffSectionIndex: section?.index ?? null, cutoffSectionTitle: section?.title ?? null, cutoffAtSectionEnd: section?.endOrdinal === cutoff,
    cutoffPercent: cutoff < 0 ? null : Math.round(100 * cutoff / Math.max(1, sentences.length - 1)), currentOrdinal: current,
    currentSectionIndex: currentSection?.index ?? null, currentSectionTitle: currentSection?.title ?? null,
    behindReading: current > cutoff, sections: saved.sections.filter((item) => item.startOrdinal <= current) };
  return { kind: "fallback", query: request.surface.trim(), state, guidePrepared: false, earlierMentions, liveAiEnabled: false };
}
