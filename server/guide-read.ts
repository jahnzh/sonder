import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { guideBundleTag, type GuideBundle, type GuideBuildStatus, type GuideDetail, type GuideEntry, type GuideMilestone, type GuidePassage } from "../src/guide-types.ts";
import { findLinkedEntities } from "../src/guide-links.ts";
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
type Alias = { entryId: string; surface: string; isGlobalMatch: number };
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
  const aliases = sqlite.prepare("SELECT entry_id AS entryId,surface,is_global_match AS isGlobalMatch FROM guide_aliases WHERE build_id=? AND first_ordinal<=? ORDER BY id").all(buildId, limit) as Alias[];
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
  const globalAliasesOf = byEntry(aliases.filter((alias) => alias.isGlobalMatch === 1));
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
  return { state, book, build, active, visible, snapshotsOf, globalAliasesOf, mentionsOf, sectionTitle, sections, readyUpToSectionTitle: readySection?.title ?? null };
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

const activeJob = (editionId: string) =>
  sqlite.prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1").get(editionId) as GuideJobRow | undefined;

/**
 * The edition's active build whole, for a device to keep (#937): null when it has no active build with a committed
 * chunk. Nothing is filtered here; the device applies the cutoff (src/guide-local.ts), as the reads above do.
 */
export async function guideBundle(editionId: string): Promise<GuideBundle | null> {
  const active = activeJob(editionId);
  if (!active || active.completed_end_ordinal < 0) return null;
  const book = await guideBook(editionId);
  const body = new Set(book.bodySections.map((section) => section.index));
  const buildId = active.build_id;
  const entries = sqlite.prepare(`SELECT id,canonical_name AS canonicalName,kind,first_ordinal AS firstOrdinal,first_sentence_id AS firstSentenceId,
    first_section AS firstSection FROM guide_entries WHERE build_id=? ORDER BY first_ordinal,id`).all(buildId) as GuideBundle["entries"];
  const aliases = (sqlite.prepare(`SELECT entry_id AS entryId,surface,normalized_surface AS normalizedSurface,first_ordinal AS firstOrdinal,
    is_global_match AS isGlobalMatch FROM guide_aliases WHERE build_id=? ORDER BY first_ordinal,id`).all(buildId) as (Omit<GuideBundle["aliases"][number], "isGlobalMatch"> & { isGlobalMatch: number })[])
    .map((alias) => ({ ...alias, isGlobalMatch: !!alias.isGlobalMatch }));
  const snapshots = (sqlite.prepare(`SELECT entry_id AS entryId,chunk_index AS chunkIndex,start_ordinal AS startOrdinal,end_ordinal AS endOrdinal,
    end_sentence_id AS endSentenceId,section_index AS sectionIndex,core_identity AS coreIdentity,recent_context AS recentContext,
    dont_confuse_with_json AS dontConfuseWithJson,salience_score AS salienceScore FROM guide_snapshots WHERE build_id=? ORDER BY end_ordinal,id`).all(buildId) as (Snapshot & { startOrdinal: number; salienceScore: number })[])
    .map(({ dontConfuseWithJson, ...snapshot }) => ({ ...snapshot, dontConfuseWith: dontConfuseWith(dontConfuseWithJson) }));
  const mentions = (sqlite.prepare(`SELECT entry_id AS entryId,sentence_id AS sentenceId,ordinal,section_index AS sectionIndex,char_start AS charStart,
    char_end AS charEnd,surface,is_first_in_section AS isFirstInSection,sections_since_prior AS sectionsSincePrior,salience_score AS salienceScore
    FROM guide_mentions WHERE build_id=? ORDER BY ordinal,char_start,id`).all(buildId) as (Omit<GuideBundle["mentions"][number], "isFirstInSection"> & { isFirstInSection: number })[])
    .map((mention) => ({ ...mention, isFirstInSection: !!mention.isFirstInSection }));
  return {
    editionId, buildId, status: active.status as GuideBuildStatus, completedEndOrdinal: active.completed_end_ordinal,
    completedChunks: active.completed_chunks, totalChunks: active.total_chunks, modelId: active.model_id, updatedAt: active.updated_at,
    sentenceCount: book.sentences.length,
    sections: book.sections.map((section) => ({ ...section, body: !body.size || body.has(section.index) })),
    entries, aliases, snapshots, mentions,
  };
}

export function registerGuideRead(app: FastifyInstance) {
  // The whole active build for Keep on this device (#937). Its ETag names the build, its committed end and its last
  // write, so a kept device asks again cheaply (304) and learns of Prepare again or of a new chapter at once.
  app.get("/api/ebooks/:editionId/guide/bundle", async (req, reply) => {
    currentUserId(req);
    const { editionId } = req.params as { editionId: string };
    const active = activeJob(editionId);
    if (!active || active.completed_end_ordinal < 0) return reply.code(404).send({ error: "The Guide has not been prepared for this book.", code: "guide_not_prepared" });
    const tag = guideBundleTag({ buildId: active.build_id, completedEndOrdinal: active.completed_end_ordinal, updatedAt: active.updated_at });
    reply.header("ETag", tag).header("Cache-Control", "private, no-cache");
    const asked = req.headers["if-none-match"];
    if (typeof asked === "string" && asked.split(",").map((value) => value.trim()).includes(tag)) return reply.code(304).send();
    const bundle = await guideBundle(editionId);
    if (!bundle) return reply.code(404).send({ error: "The Guide has not been prepared for this book.", code: "guide_not_prepared" });
    return bundle;
  });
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
    const dontConfuse = dontConfuseWith(snapshots[0].dontConfuseWithJson);
    const linkedEntities = findLinkedEntities(
      entry.id,
      [entry.canonicalName, ...entry.aliases],
      [entry.coreIdentity, entry.recentContext, ...dontConfuse, ...milestones.flatMap((item) => [item.coreIdentity, item.recentContext])],
      guide.visible.map((item) => ({
        id: item.id,
        canonicalName: item.canonicalName,
        names: (guide.globalAliasesOf.get(item.id) ?? []).map((alias) => alias.surface),
        latestOrdinal: guide.mentionsOf.get(item.id)?.[0]?.ordinal ?? item.firstOrdinal,
      })),
    );
    const detail: GuideDetail = { ...entry, dontConfuseWith: dontConfuse,
      firstIntroduced: passage(entry.firstSentenceId, entry.firstOrdinal, entry.firstSection),
      mostRecentBeforeHere: recent ? passage(recent.sentenceId, recent.ordinal, recent.sectionIndex) : null, milestones, linkedEntities };
    return detail;
  });
}
