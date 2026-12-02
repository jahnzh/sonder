// The Lookup card's answer and its words (#936; boards ReaderLookupCard, ReaderLookupExpanded, ReaderLookupCutoff,
// ReaderLookupFallback, ReaderSelectAction, DesktopReaderLookup). The server's lookup (server/guide-lookup.ts) answers
// an entry or the earlier mentions; this module names what the card shows of it. A passage is always "Most recent
// before here", never the ambiguous "Last seen" (ADR 0007).

import type { LinkedEntity } from "./guide-links";

export type GuideMode = "spoiler_free" | "complete";
export type GuideSection = { index: number; title: string; startOrdinal: number; endOrdinal: number };
export type GuideState = {
  mode: GuideMode;
  cutoffOrdinal: number | null;
  cutoffSentenceId: string | null;
  cutoffSectionIndex: number | null;
  cutoffSectionTitle: string | null;
  cutoffAtSectionEnd?: boolean;
  cutoffPercent: number | null;
  currentOrdinal: number | null;
  currentSectionIndex: number | null;
  currentSectionTitle: string | null;
  behindReading: boolean;
  sections: GuideSection[];
};
export type LookupPassage = { sentenceId: string; ordinal: number; sectionIndex: number; sectionTitle: string; quote: string };
export type LookupMilestone = { sectionIndex: number; sectionTitle: string; endOrdinal: number; endSentenceId: string; coreIdentity: string; recentContext: string };
export type LookupEntry = {
  id: string;
  canonicalName: string;
  entryKind: string;
  coreIdentity: string;
  recentContext: string;
  dontConfuseWith: string[];
  aliases: string[];
  firstIntroduced: LookupPassage;
  mostRecentBeforeHere: LookupPassage | null;
  milestones: LookupMilestone[];
  linkedEntities?: LinkedEntity[];
};
export type LiveAiAnswer = {
  cached: boolean; answer: string; modelId: string | null; cutoffOrdinal: number; cutoffSectionTitle: string | null;
  mode: GuideMode; stale: boolean; newerMentions: number; createdAt: number;
  /** The Guide entries the answer's words name, at the card's cutoff (#955). */
  linkedEntities?: LinkedEntity[];
};
export type GuideSuggestion = { entryId: string; canonicalName: string; kind: string };
export type LookupAnswer = (
  | { kind: "entry"; query: string; state: GuideState; entry: LookupEntry }
  | { kind: "fallback"; query: string; state: GuideState; guidePrepared: boolean; earlierMentions: LookupPassage[]; suggestion?: GuideSuggestion }
) & { liveAiEnabled?: boolean; cachedAi?: LiveAiAnswer | null };

/** What was looked up: the words and where they stand in their sentence. */
export type LookupRequest = { surface: string; sentence: string; charStart: number; charEnd: number; entryId?: string };

/** The two passage links of an entry, in the board's words. */
export const PASSAGE_LABELS = { first: "First introduced", recent: "Most recent before here" } as const;
export const MILESTONES_LABEL = "Earlier milestones";
export const MENTIONS_HEADING = "Earlier mentions in this book";
export const NO_MENTIONS = "None before this place.";
export const NOT_IN_GUIDE = "Not in the guide";

/** A chapter's name as the card's small lines give it: "Chapter 11" is "Ch. 11". */
export function shortSection(title: string | null | undefined) {
  const value = (title ?? "").trim();
  return value.replace(/^chapter\s+/iu, "Ch. ") || "the start";
}

/** The entry's kind as the card's caption: "Person", "Place", … */
export function kindCaption(kind: string) {
  const value = kind.trim().toLowerCase();
  return value ? value[0]!.toUpperCase() + value.slice(1) : "Entry";
}

/** The cutoff pill: "Up to Ch. 11", or "Complete" in complete mode. */
export function cutoffPill(state: Pick<GuideState, "mode" | "cutoffOrdinal" | "cutoffSectionTitle">) {
  if (state.mode === "complete") return "Complete";
  if (state.cutoffOrdinal === null || state.cutoffOrdinal < 0) return "Up to the start";
  return `Up to ${shortSection(state.cutoffSectionTitle)}`;
}

/** The pill's name for a screen reader: what it says and what a tap does. */
export const cutoffPillLabel = (state: Pick<GuideState, "mode" | "cutoffOrdinal" | "cutoffSectionTitle">) => `Knowledge cutoff: ${cutoffPill(state)}. Change it`;

/** The cutoff editor's stepper value: "End of Ch. 10" at a chapter's end, "In Ch. 11" inside one. */
export function cutoffStep(state: Pick<GuideState, "cutoffOrdinal" | "cutoffSectionTitle" | "cutoffAtSectionEnd">) {
  if (state.cutoffOrdinal === null || state.cutoffOrdinal < 0) return "The start";
  return `${state.cutoffAtSectionEnd ? "End of" : "In"} ${shortSection(state.cutoffSectionTitle)}`;
}

/** The line above the preview in the editor: "Up to the end of Ch. 10:". */
export function previewLine(state: Pick<GuideState, "mode" | "cutoffOrdinal" | "cutoffSectionTitle" | "cutoffAtSectionEnd">) {
  if (state.mode === "complete") return "The whole book:";
  if (state.cutoffOrdinal === null || state.cutoffOrdinal < 0) return "Before the book's first sentence:";
  return `Up to ${state.cutoffAtSectionEnd ? "the end of " : ""}${shortSection(state.cutoffSectionTitle)}:`;
}

/** Whether the editor's "+" can step on: never past the reader's current position. */
export const canStepForward = (state: Pick<GuideState, "cutoffOrdinal" | "currentOrdinal">) =>
  state.currentOrdinal !== null && (state.cutoffOrdinal ?? -1) < state.currentOrdinal;
/** Whether "−" can step back: anything after the book's first sentence, where a step back stops (guide-state.ts). */
export const canStepBack = (state: Pick<GuideState, "cutoffOrdinal">) => (state.cutoffOrdinal ?? 0) > 0;

/** A passage link's name for a screen reader: "First introduced, Ch. 10: go to the passage". */
export const passageLabel = (label: string, passage: LookupPassage) => `${label}, ${shortSection(passage.sectionTitle)}: go to the passage`;

/** The quoted phrase in the foot's selection bar, with typographic quotes. */
export const quoted = (text: string) => `“${text.replace(/\s+/gu, " ").trim()}”`;
