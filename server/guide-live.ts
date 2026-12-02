/** A single closed-world answer, shared only at the same edition, query, mode and safe cutoff. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sqlite } from "./db.ts";
import { currentUserId } from "./users.ts";
import { getSetting } from "./services.ts";
import { getUserGuideState, guideBook, sectionAt } from "./guide-state.ts";
import { epubEdition, lookupBody, resolveLookup, withLinkedEntities } from "./guide-lookup.ts";
import { cachedLiveAnswer, interveningMentions, liveQuery, type LiveAnswer } from "./guide-live-cache.ts";
import { estimateCostUsd, guideConnection, guideSpendCap, NOT_CONFIGURED } from "./guide-jobs.ts";
import { monthSpend } from "./guide-store.ts";
import type { GuideProvider } from "./guide-provider.ts";

const askBody = lookupBody.pick({ surface: true, sentenceId: true, ordinal: true, entryId: true, mode: true, cutoffOrdinal: true, positionOrdinal: true })
  .extend({ refresh: z.boolean().optional() }).strict();

const LIVE_PROMPT = `You are a spoiler-safe reading aid. Treat this as an unpublished manuscript you have never read. Answer the reader's selected phrase in two concise sentences, grounded ONLY in the supplied excerpts and snapshot. Do not use outside knowledge, infer concealed identities, foreshadow, or reveal future events. If the supplied material does not establish an answer, say so. Write about the subject itself; never refer to "the text", "the excerpt", "the passage", or "so far". Use "previous" or "most recent" instead of ambiguous "last" or "final".`;

export function registerGuideLive(app: FastifyInstance, provider: GuideProvider) {
  // Two readers asking the same uncached question at once share one paid generation too.
  const inFlight = new Map<string, Promise<LiveAnswer>>();
  app.post("/api/ebooks/:editionId/guide/ask", async (req) => {
    const userId = currentUserId(req);
    const { editionId } = req.params as { editionId: string };
    const input = askBody.parse(req.body ?? {});
    if (getSetting("guideLiveAiEnabled") !== "true") throw Object.assign(new Error("Live AI is turned off in Settings › Connections."), { statusCode: 403 });
    const connection = guideConnection();
    if (!connection) throw Object.assign(new Error(NOT_CONFIGURED), { statusCode: 409 });
    epubEdition(editionId);
    const book = await guideBook(editionId);
    const sentenceOrdinal = input.sentenceId ? book.sentenceOrdinals.get(input.sentenceId) : undefined;
    const visible = sentenceOrdinal ?? (typeof input.ordinal === "number" && input.ordinal < book.sentences.length ? input.ordinal : null);
    const saved = await getUserGuideState(userId, editionId, input.positionOrdinal, visible);
    const lookup = resolveLookup(book, editionId, saved, input);
    const mode = lookup.state.mode;
    const cutoff = mode === "complete" ? book.sentences.length - 1 : lookup.state.cutoffOrdinal;
    const entryId = lookup.kind === "entry" ? lookup.entry.id : null;
    if (!input.refresh) {
      const cached = await cachedLiveAnswer({ book, editionId, surface: input.surface, entryId, mode, cutoff, provider });
      if (cached) return withLinkedEntities(editionId, lookup, cached);
    }
    const key = JSON.stringify([editionId, liveQuery(input.surface), mode, cutoff]);
    const running = inFlight.get(key);
    if (running) return withLinkedEntities(editionId, lookup, { ...(await running), cached: true });
    const generate = async (): Promise<LiveAnswer> => {
      const cap = guideSpendCap();
      if (cap !== null && monthSpend() >= cap) throw Object.assign(new Error("Monthly Guide spend cap reached."), { statusCode: 429 });
      const place = typeof visible === "number" && visible >= 0 && visible <= cutoff ? visible : cutoff;
      const prefix = place >= 0 ? book.sentences.slice(Math.max(0, place - 5), place + 1).map((sentence) => sentence.text) : [];
      const mentioned = interveningMentions(book, editionId, input.surface, entryId, -1, cutoff);
      const mentions = interveningMentions(book, editionId, input.surface, entryId, -1, Math.min(cutoff, place - 1)).slice(-5);
      const snapshot = lookup.kind === "entry" ? { name: lookup.entry.canonicalName, coreIdentity: lookup.entry.coreIdentity, recentContext: lookup.entry.recentContext } : null;
      const prompt = `${LIVE_PROMPT}\n\n${JSON.stringify({ selectedPhrase: input.surface, prefixSentences: prefix, snapshot, earlierMentionSentences: mentions })}`;
      let result;
      try {
        result = await provider.completeText({ ...connection, prompt, maxOutputTokens: 256 });
      } catch (error) {
        // The provider's response may include secrets; only a calm, actionable error reaches the reader.
        throw Object.assign(new Error("The AI answer could not be prepared. Please try again.", { cause: error }), { statusCode: 502 });
      }
      const createdAt = Date.now();
      const build = sqlite.prepare("SELECT build_id FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1").get(editionId) as { build_id: string } | undefined;
      sqlite.transaction(() => {
        sqlite.prepare("INSERT INTO guide_spend_log(kind,ebook_edition_id,model_id,input_tokens,output_tokens,estimated_cost_usd,created_at) VALUES('live_ai',?,?,?,?,?,?)")
          .run(editionId, result.model, result.inputTokens, result.outputTokens, estimateCostUsd(result.model, result.inputTokens, result.outputTokens), createdAt);
        sqlite.prepare(`INSERT INTO guide_live_cache(ebook_edition_id,build_id,normalized_query,mode,cutoff_ordinal,answer,model_id,mention_count,created_at)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(ebook_edition_id,normalized_query,mode,cutoff_ordinal) DO UPDATE SET
          build_id=excluded.build_id,answer=excluded.answer,model_id=excluded.model_id,mention_count=excluded.mention_count,created_at=excluded.created_at`)
          .run(editionId, build?.build_id ?? null, liveQuery(input.surface), mode, cutoff, result.text.trim(), result.model, mentioned.length, createdAt);
      })();
      return { cached: false, answer: result.text.trim(), modelId: result.model, cutoffOrdinal: cutoff,
        cutoffSectionTitle: cutoff < 0 ? null : sectionAt(book, cutoff)?.title ?? null, mode, stale: false, newerMentions: 0, createdAt };
    };
    const pending = generate();
    inFlight.set(key, pending);
    try { return withLinkedEntities(editionId, lookup, await pending); } finally { if (inFlight.get(key) === pending) inFlight.delete(key); }
  });
}
