import type { GuideSummary } from "./types";

export type GuideMode = "spoiler_free" | "complete";
export type GuideSection = { index: number; title: string; startOrdinal: number; endOrdinal: number };
export type GuideState = {
  mode: GuideMode;
  cutoffOrdinal: number;
  cutoffSentenceId: string | null;
  cutoffSectionIndex: number;
  cutoffSectionTitle: string;
  /** The cutoff stands at its section's last sentence ("End of Ch. 10") rather than inside it. */
  cutoffAtSectionEnd?: boolean;
  cutoffPercent: number;
  currentOrdinal: number;
  currentSectionIndex: number;
  currentSectionTitle: string;
  behindReading: boolean;
  sections: GuideSection[];
};
export type GuideEntry = {
  id: string; canonicalName: string; kind: string; firstOrdinal: number; firstSentenceId: string;
  firstSection: number; firstSectionTitle: string; coreIdentity: string; recentContext: string;
  aliases: string[]; mentionCount: number; inCurrentSection: boolean;
};
export type GuidePassage = { sentenceId: string; ordinal: number; sectionIndex: number; sectionTitle: string; quote: string };
export type GuideMilestone = {
  chunkIndex: number; endOrdinal: number; endSentenceId: string; sectionIndex: number;
  sectionTitle: string; coreIdentity: string; recentContext: string;
};
export type GuideDetail = GuideEntry & {
  dontConfuseWith: string[]; firstIntroduced: GuidePassage; mostRecentBeforeHere: GuidePassage | null; milestones: GuideMilestone[];
};
export type GuideListing = {
  build: GuideSummary; state: GuideState; sections: GuideSection[]; kinds: string[]; entries: GuideEntry[];
  readyUpToSectionTitle: string | null;
};
