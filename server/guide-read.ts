import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { GuideDetail, GuideEntry, GuideMilestone, GuidePassage } from "../src/guide-types.ts";
import { sqlite } from "./db.ts";
import { guideBook, getUserGuideState, spoilerFreeGuideState } from "./guide-state.ts";
import { guideSummary, type GuideJobRow } from "./guide-store.ts";
import { currentUserId } from "./users.ts";

const querySchema = z.object({
  q: z.string().max(300).optional(), kind: z.string().max(50).optional(), inSection: z.enum(["1", "true", "0", "false"]).optional(),
  sectionIndex: z.coerce.number().int().nonnegative().optional(), mode: z.enum(["spoiler_free", "complete"]).optional(),
  cutoffOrdinal: z.coerce.number().int().nonnegative().optional(),
});
type EntryRow = { id: string; canonicalName: string; kind: string; firstOrdinal: number; firstSentenceId: string; firstSection: number };
type Snapshot = { entryId: string; chunkIndex: number; endOrdinal: number; endSentenceId: string; sectionIndex: number; coreIdentity: string; recentContext: string; dontConfuseWithJson: string };
type Alias = { entryId: string; surface: string };
type Mention = { entryId: string; ordinal: number; sentenceId: string; sectionIndex: number };

/** All queries, including detail, use the same bounded set of snapshots, aliases and mentions. */
async function visibleGuide(userId: number, editionId: string, query: z.infer<typeof querySchema>) {
  const book = await guideBook(editionId);
  const savedState = await getUserGuideState(userId, editionId);
  const build = guideSummary(editionId);
  const active = sqlite.prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1").get(editionId) as GuideJobRow | undefined;
  // A query may narrow a Complete Guide, but only PUT state can enable Complete mode or raise its cutoff.
  const mode = savedState.mode === "complete" && query.mode !== "spoiler_free" ? "complete" : "spoiler_free";
  const state = mode === "spoiler_free" ? spoilerFreeGuideState(book, savedState) : savedState;
  const requestedCutoff = Math.min(query.cutoffOrdinal ?? state.cutoffOrdinal, state.cutoffOrdinal, state.currentOrdinal);
  const limit = mode === "complete" ? Number.MAX_SAFE_INTEGER : active && active.status !== "ready" ? Math.min(requestedCutoff, active.completed_end_ordinal) : requestedCutoff;
  const sectionIndex = query.sectionIndex ?? state.currentSectionIndex;
  const buildId = active?.build_id ?? "";
  const entries = sqlite.prepare(`SELECT id,canonical_name AS canonicalName,kind,first_ordinal AS firstOrdinal,
    first_sentence_id AS firstSentenceId,first_section AS firstSection FROM guide_entries
    WHERE build_id=? AND first_ordinal<=? ORDER BY canonical_name COLLATE NOCASE,id`).all(buildId, limit) as EntryRow[];
  const snapshots = sqlite.prepare(`SELECT entry_id AS entryId,chunk_index AS chunkIndex,end_ordinal AS endOrdinal,
    end_sentence_id AS endSentenceId,section_index AS sectionIndex,core_identity AS coreIdentity,recent_context AS recentContext,
    dont_confuse_with_json AS dontConfuseWithJson FROM guide_snapshots WHERE build_id=? AND end_ordinal<=? ORDER BY end_ordinal DESC,id DESC`)
    .all(buildId, limit) as Snapshot[];
  const aliases = sqlite.prepare("SELECT entry_id AS entryId,surface FROM guide_aliases WHERE build_id=? AND first_ordinal<=? ORDER BY id").all(buildId, limit) as Alias[];
  const mentions = sqlite.prepare("SELECT entry_id AS entryId,ordinal,sentence_id AS sentenceId,section_index AS sectionIndex FROM guide_mentions WHERE build_id=? AND ordinal<=? ORDER BY ordinal DESC,id DESC").all(buildId, limit) as Mention[];
  const sectionTitle = (index: number) => book.sections.find((section) => section.index === index)?.title ?? "";
  const byEntry = <T extends { entryId: string }>(rows: T[]) => {
    const result = new Map<string, T[]>();
    for (const row of rows) {
      const group = result.get(row.entryId);
      if (group) group.push(row);
      else result.set(row.entryId, [row]);
    }
    return result;
  };
  const snapshotsOf = byEntry(snapshots), aliasesOf = byEntry(aliases), mentionsOf = byEntry(mentions);
  const visible = entries.flatMap((entry): GuideEntry[] => {
    const snapshot = snapshotsOf.get(entry.id)?.[0];
    if (!snapshot) return [];
    const entryMentions = mentionsOf.get(entry.id) ?? [];
    return [{ ...entry, firstSectionTitle: sectionTitle(entry.firstSection), coreIdentity: snapshot.coreIdentity,
      recentContext: snapshot.recentContext, aliases: [...new Set((aliasesOf.get(entry.id) ?? []).map((alias) => alias.surface))],
      mentionCount: entryMentions.length, inCurrentSection: entryMentions.some((mention) => mention.sectionIndex === sectionIndex) }];
  });
  const readyOrdinal = mode === "spoiler_free" ? Math.min(active?.completed_end_ordinal ?? -1, limit) : active?.completed_end_ordinal ?? -1;
  const readySection = book.sections.find((section) => readyOrdinal >= section.startOrdinal && readyOrdinal <= section.endOrdinal);
  const sections = mode === "spoiler_free" ? book.sections.filter((section) => section.startOrdinal <= limit) : book.sections;
  return { state, book, build, active, visible, snapshotsOf, mentionsOf, sectionTitle, sections, readyUpToSectionTitle: readySection?.title ?? null };
}

function dontConfuseWith(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

export function registerGuideRead(app: FastifyInstance) {
  app.get("/api/ebooks/:editionId/guide", async (req) => {
    const query = querySchema.parse(req.query);
    const guide = await visibleGuide(currentUserId(req), (req.params as { editionId: string }).editionId, query);
    const kinds = [...new Set(guide.visible.map((entry) => entry.kind))];
    const search = query.q?.trim().toLocaleLowerCase();
    const entries = guide.visible.filter((entry) =>
      (!query.kind || query.kind === "all" || entry.kind === query.kind) &&
      (!(query.inSection === "1" || query.inSection === "true") || entry.inCurrentSection) &&
      (!search || [entry.canonicalName, ...entry.aliases, entry.coreIdentity, entry.recentContext].some((value) => value.toLocaleLowerCase().includes(search))),
    );
    return { build: guide.build, state: guide.state, sections: guide.sections, kinds, entries, readyUpToSectionTitle: guide.readyUpToSectionTitle };
  });
  app.get("/api/ebooks/:editionId/guide/entries/:entryId", async (req, reply) => {
    const { editionId, entryId } = req.params as { editionId: string; entryId: string };
    const guide = await visibleGuide(currentUserId(req), editionId, querySchema.parse(req.query));
    const entry = guide.visible.find((item) => item.id === entryId);
    if (!entry) return reply.code(404).send({ error: "This Guide entry could not be found." });
    const snapshots = guide.snapshotsOf.get(entry.id) ?? [];
    const passage = (sentenceId: string, ordinal: number, sectionIndex: number): GuidePassage => ({
      sentenceId, ordinal, sectionIndex, sectionTitle: guide.sectionTitle(sectionIndex), quote: guide.book.sentences[ordinal]?.text ?? "",
    });
    const recent = (guide.mentionsOf.get(entry.id) ?? []).find((mention) => mention.ordinal > entry.firstOrdinal);
    const milestones: GuideMilestone[] = snapshots.map((snapshot) => ({
      chunkIndex: snapshot.chunkIndex, endOrdinal: snapshot.endOrdinal, endSentenceId: snapshot.endSentenceId,
      sectionIndex: snapshot.sectionIndex, sectionTitle: guide.sectionTitle(snapshot.sectionIndex),
      coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext,
    }));
    const detail: GuideDetail = { ...entry, dontConfuseWith: dontConfuseWith(snapshots[0].dontConfuseWithJson),
      firstIntroduced: passage(entry.firstSentenceId, entry.firstOrdinal, entry.firstSection),
      mostRecentBeforeHere: recent ? passage(recent.sentenceId, recent.ordinal, recent.sectionIndex) : null, milestones };
    return detail;
  });
}
