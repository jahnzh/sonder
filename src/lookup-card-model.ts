import type { ReaderSection } from "./reading-types";

export type LookupRequest = { surface: string; sentence: string; charStart: number; charEnd: number };
export type LookupPassage = { sentenceId: string; sectionTitle: string; quote: string };

/** Search backwards from the selected sentence. An unknown sentence never permits a whole-book search. */
export function earlierMentions(sections: readonly ReaderSection[], request: LookupRequest): LookupPassage[] {
  const words = request.surface.trim().replace(/['’]s$/iu, "").split(/\s+/u).filter(Boolean);
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]")).join("\\s+");
  const pattern = body ? new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu") : null;
  const earlierMentions: LookupPassage[] = [];
  if (!pattern) return [];
  let beforeSelection = false;
  for (let i = sections.length - 1; i >= 0; i--) {
    const { paragraphs, title } = sections[i]!;
    for (let j = paragraphs.length - 1; j >= 0; j--) {
      const sentence = paragraphs[j]!;
      if (!beforeSelection) {
        beforeSelection = sentence.id === request.sentence;
        continue;
      }
      if (!pattern.test(sentence.text)) continue;
      earlierMentions.push({ sentenceId: sentence.id, sectionTitle: title, quote: sentence.text.trim().slice(0, 300) });
      if (earlierMentions.length === 5) return earlierMentions;
    }
  }
  return earlierMentions;
}

export const MENTIONS_HEADING = "Earlier mentions in this book";
export const NO_MENTIONS = "None before this place.";

/** A chapter's name as the card's small lines give it: "Chapter 11" is "Ch. 11". */
export function shortSection(title: string | null | undefined) {
  const value = (title ?? "").trim();
  return value.replace(/^chapter\s+/iu, "Ch. ") || "the start";
}

/** The quoted phrase in the foot's selection bar, with typographic quotes. */
export const quoted = (text: string) => `“${text.replace(/\s+/gu, " ").trim()}”`;
