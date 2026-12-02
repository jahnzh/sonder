import type { GuideSummary } from "./types";
import type { LinkedEntity } from "./guide-links";

export type { LinkedEntity };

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
  linkedEntities?: LinkedEntity[];
};
export type GuideListing = {
  build: GuideSummary; state: GuideState; sections: GuideSection[]; kinds: string[]; entries: GuideEntry[];
  readyUpToSectionTitle: string | null;
};

/**
 * An edition's active Guide build as one compact index (#937), `GET /api/ebooks/<editionId>/guide/bundle`: every
 * entry, alias, milestone snapshot and mention of the build, unfiltered, so a device that keeps the book filters it
 * itself with the same knowledge cutoff rules as the server (guide-local.ts) while it has no connection. The book's
 * sentences are not in it: they are the kept prepared text's.
 */
export type GuideBundle = {
  editionId: string;
  buildId: string;
  status: GuideBuildStatus;
  completedEndOrdinal: number;
  completedChunks: number;
  totalChunks: number;
  modelId: string | null;
  updatedAt: number;
  /** The book's sentences counted across its sections, as the Guide's ordinals count them. */
  sentenceCount: number;
  /** Every section in the Guide's flat order; `body` marks the ones a chapter step stops at (guide-state.ts). */
  sections: Array<GuideSection & { body: boolean }>;
  entries: Array<{ id: string; canonicalName: string; kind: string; firstOrdinal: number; firstSentenceId: string; firstSection: number }>;
  aliases: Array<{ entryId: string; surface: string; normalizedSurface: string; firstOrdinal: number; isGlobalMatch: boolean }>;
  snapshots: Array<{
    entryId: string; chunkIndex: number; startOrdinal: number; endOrdinal: number; endSentenceId: string; sectionIndex: number;
    coreIdentity: string; recentContext: string; dontConfuseWith: string[]; salienceScore: number;
  }>;
  mentions: Array<{
    entryId: string; sentenceId: string; ordinal: number; sectionIndex: number; charStart: number; charEnd: number; surface: string;
    isFirstInSection: boolean; sectionsSincePrior: number | null; salienceScore: number;
  }>;
};
export type GuideBuildStatus = "queued" | "preparing" | "ready" | "stopped" | "failed" | "cancelled";
/** The bundle's validator: it changes with the build, its committed chunks and its last write. */
export const guideBundleTag = (bundle: Pick<GuideBundle, "buildId" | "completedEndOrdinal" | "updatedAt">) =>
  `"${bundle.buildId}:${bundle.completedEndOrdinal}:${bundle.updatedAt}"`;
