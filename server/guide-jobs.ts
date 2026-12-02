/**
 * Preparing a Guide (#934, ADR 0008, 0009 and 0010): the background loop that walks an EPUB edition's body text
 * forward in 500-word chunks, one chunk a tick, and the administrator's routes to prepare, cancel and read the status.
 *
 * Each tick takes the oldest build that is running or waiting, checks the connection and the monthly spend cap, sends
 * the chunk with the prefix registry (entries established before it) to the configured model with Prompt B3, resolves
 * the answer with the three guards (`server/guide-extract.ts`) and commits the chunk's entries, aliases, snapshots,
 * mentions, spend and the job's counters in one transaction. A crash, a pause or a restart goes on from the committed
 * chunks; a cancel during the call discards that chunk's rows (its spend is still recorded).
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sqlite } from "./db.ts";
import { getSecret, getSetting } from "./services.ts";
import { extractBook } from "./reader.ts";
import { requireAdmin } from "./users.ts";
import type { BackgroundProcess } from "./background-runner.ts";
import { readErrorUsage, type GuideModelProvider, type GuideProvider } from "./guide-provider.ts";
import { choiceProbability, optionalJev } from "./guide-jev.ts";
import {
  JSON_RETRY, META_RETRY, chunkSections, hasMetaReference, norm, promptFor, readMentions, resolveChunk,
  type ChunkResolution, type EntryRef, type GuideChunk, type GuideKind, type ProposedMention, type RegistryEntry,
} from "./guide-extract.ts";
import {
  cancelEditionGuide, finishGuideBuild, guideSummary, jobByBuild, monthSpend, startGuideBuild, type GuideJobRow,
} from "./guide-store.ts";

export const GUIDE_TICK_MS = 2_000;
export const DEFAULT_GUIDE_MODEL = "gemini-4-hydrogen-low";
const MAX_OUTPUT_TOKENS = 8_192;

/** The configured generative model, or null when the administrator has not set it up (no key or no model). */
export function guideConnection() {
  const apiKey = getSecret("guideKey");
  const provider = (getSetting("guideProvider") || "gemini") as GuideModelProvider;
  const model = getSetting("guideModel") || (provider === "gemini" ? DEFAULT_GUIDE_MODEL : "");
  if (!apiKey || !model) return null;
  return { provider, apiKey, model, baseUrl: getSetting("guideBaseUrl") || undefined };
}

/** The monthly cap in USD; null when there is none. */
export function guideSpendCap(): number | null {
  const value = Number(getSetting("guideMonthlySpendCap"));
  return getSetting("guideMonthlySpendCap") && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * List prices in USD per million tokens, by the model's name. They are estimates: a provider's own bill decides, and
 * a model not listed is counted at the dearest rate here, so the cap stops early rather than late.
 */
const RATES: Array<[RegExp, { input: number; output: number }]> = [
  [/hydrogen/i, { input: 1.5, output: 7.5 }],
  [/flash-?lite|nano/i, { input: 0.1, output: 0.4 }],
  [/flash/i, { input: 0.3, output: 2.5 }],
  [/mini|luna/i, { input: 0.25, output: 2 }],
  [/haiku/i, { input: 1, output: 5 }],
  [/sonnet|pro\b|gpt/i, { input: 3, output: 15 }],
];
const FALLBACK_RATE = { input: 5, output: 25 };
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number) {
  const rate = RATES.find(([pattern]) => pattern.test(model))?.[1] ?? FALLBACK_RATE;
  return (inputTokens * rate.input + outputTokens * rate.output) / 1e6;
}

const capText = (cap: number) => `$${cap.toFixed(2)}`;
export const SPEND_CAP_REACHED = (cap: number) =>
  `The monthly spend cap of ${capText(cap)} is reached. Raise it in Settings › Connections, or resume next month.`;
export const NOT_CONFIGURED = "Set up the Guide connection in Settings › Connections first.";

const setJob = (buildId: string, fields: Record<string, unknown>, now: number) => {
  const keys = Object.keys(fields);
  sqlite.prepare(`UPDATE guide_jobs SET ${keys.map((key) => `${key}=?`).join(",")},updated_at=? WHERE build_id=?`).run(...keys.map((key) => fields[key]), now, buildId);
};
/** Ends a build that is still running or waiting with `status` and why (a cancel in the meantime wins). */
const endJob = (buildId: string, status: "stopped" | "failed" | "cancelled", error: string, now: number) =>
  sqlite.prepare("UPDATE guide_jobs SET status=?,error=?,updated_at=? WHERE build_id=? AND status IN ('queued','preparing')").run(status, error, now, buildId);

/** The prefix registry of a chunk: every entry of the build established before it, its global aliases and latest snapshot. */
function prefixRegistry(buildId: string, beforeOrdinal: number): RegistryEntry[] {
  const entries = sqlite
    .prepare("SELECT id,canonical_name AS name,kind FROM guide_entries WHERE build_id=? AND first_ordinal<? ORDER BY first_ordinal,rowid")
    .all(buildId, beforeOrdinal) as { id: string; name: string; kind: GuideKind }[];
  const aliases = sqlite
    .prepare("SELECT entry_id AS entryId,surface FROM guide_aliases WHERE build_id=? AND is_global_match=1 AND first_ordinal<? ORDER BY id")
    .all(buildId, beforeOrdinal) as { entryId: string; surface: string }[];
  const snapshots = sqlite
    .prepare(
      `SELECT entry_id AS entryId,core_identity AS coreIdentity,recent_context AS recentContext FROM guide_snapshots
       WHERE build_id=? AND end_ordinal<? ORDER BY end_ordinal,id`,
    )
    .all(buildId, beforeOrdinal) as { entryId: string; coreIdentity: string; recentContext: string }[];
  const byId = new Map(entries.map((entry) => [entry.id, { ...entry, aliases: [] as string[], snapshot: null as RegistryEntry["snapshot"] }]));
  for (const alias of aliases) byId.get(alias.entryId)?.aliases.push(alias.surface);
  for (const snapshot of snapshots) {
    const entry = byId.get(snapshot.entryId);
    if (entry) entry.snapshot = { coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext };
  }
  return [...byId.values()];
}

type Usage = { inputTokens: number; outputTokens: number; costUsd: number; model: string };
const isTransientProviderError = (error: unknown) =>
  error instanceof Error && /The provider (?:timed out|could not be reached|returned no text|returned HTTP (?:429|5\d\d))\./.test(error.message);

/** One chunk's call: retries a transient provider failure once, then asks again once for a missing mentions list and once for a meta-reference. */
async function extractChunk(provider: GuideProvider, connection: NonNullable<ReturnType<typeof guideConnection>>, prompt: string, usage: Usage) {
  const recordUsage = (entry: { inputTokens: number; outputTokens: number; model?: string }) => {
    usage.inputTokens += entry.inputTokens;
    usage.outputTokens += entry.outputTokens;
    usage.costUsd += estimateCostUsd(connection.model, entry.inputTokens, entry.outputTokens);
    if (entry.model) usage.model = entry.model;
  };
  const ask = async (suffix = "") => {
    let answer;
    try {
      answer = await provider.completeJson({ ...connection, prompt: prompt + suffix, maxOutputTokens: MAX_OUTPUT_TOKENS });
    } catch (error) {
      const partial = readErrorUsage(error);
      if (partial) recordUsage(partial);
      if (!isTransientProviderError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        answer = await provider.completeJson({ ...connection, prompt: prompt + suffix, maxOutputTokens: MAX_OUTPUT_TOKENS });
      } catch (retryError) {
        const retryPartial = readErrorUsage(retryError);
        if (retryPartial) recordUsage(retryPartial);
        throw retryError;
      }
    }
    recordUsage(answer);
    return readMentions(answer.text);
  };
  let mentions = await ask();
  if (!mentions) mentions = await ask(JSON_RETRY);
  if (!mentions) throw new Error("The Guide model returned no list of mentions.");
  if (hasMetaReference(mentions)) mentions = (await ask(META_RETRY)) ?? mentions;
  return mentions;
}

const logSpend = (editionId: string, usage: Usage, now: number) => {
  if (!usage.inputTokens && !usage.outputTokens && !usage.costUsd) return;
  sqlite
    .prepare("INSERT INTO guide_spend_log(kind,ebook_edition_id,model_id,input_tokens,output_tokens,estimated_cost_usd,created_at) VALUES('prepare',?,?,?,?,?,?)")
    .run(editionId, usage.model, usage.inputTokens, usage.outputTokens, usage.costUsd, now);
};

/**
 * Writes one chunk's resolution, its spend and the job's counters, all or nothing. Returns false (and writes only the
 * spend) when the build no longer waits for this chunk: it was cancelled, stopped or moved on meanwhile.
 */
const refKey = (ref: EntryRef) => "id" in ref ? `id:${ref.id}` : `key:${ref.key}`;

function commitChunk(job: GuideJobRow, chunk: GuideChunk, chunks: readonly GuideChunk[], resolution: ChunkResolution, usage: Usage, now: number, scores: Map<string, number>) {
  return sqlite.transaction(() => {
    logSpend(job.ebook_edition_id, usage, now);
    const current = jobByBuild(job.build_id);
    if (!current || current.status !== "preparing" || current.completed_chunks !== chunk.index) return false;
    const buildId = job.build_id;
    const ids = new Map<string, string>();
    const idOf = (ref: EntryRef) => ("id" in ref ? ref.id : ids.get(ref.key)!);
    const firstMention = (ref: EntryRef) => resolution.mentions.find((mention) => ("id" in ref ? "id" in mention.entry && mention.entry.id === ref.id : "key" in mention.entry && mention.entry.key === ref.key));
    const insertEntry = sqlite.prepare(
      "INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,?,?,?,?,?,?,?)",
    );
    for (const entry of resolution.entries) {
      const id = `ge_${randomUUID()}`;
      ids.set(entry.key, id);
      const first = firstMention({ key: entry.key });
      insertEntry.run(id, buildId, job.ebook_edition_id, entry.name, entry.kind, first?.ordinal ?? chunk.startOrdinal, first?.sentenceId ?? chunk.startSentenceId, chunk.sectionIndex);
    }
    const insertAlias = sqlite.prepare(
      "INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,is_global_match,source) VALUES(?,?,?,?,?,?,?)",
    );
    for (const alias of resolution.aliases) {
      const first = resolution.mentions.find((mention) => norm(mention.surface) === norm(alias.surface));
      insertAlias.run(idOf(alias.entry), buildId, alias.surface, norm(alias.surface), first?.ordinal ?? chunk.startOrdinal, alias.global ? 1 : 0, alias.source);
    }
    // The gap since an entry's mention before this chunk, in body sections, and whether this is its first in the section.
    const position = new Map(chunks.map((item) => [item.sectionIndex, item.bodyPosition]));
    const prior = new Map(
      (sqlite.prepare("SELECT entry_id AS entryId,section_index AS section,MAX(ordinal) AS ordinal FROM guide_mentions WHERE build_id=? GROUP BY entry_id").all(buildId) as { entryId: string; section: number }[])
        .map((row) => [row.entryId, row.section]),
    );
    const counts = new Map<string, number>();
    for (const mention of resolution.mentions) counts.set(idOf(mention.entry), (counts.get(idOf(mention.entry)) ?? 0) + 1);
    // A heuristic salience (0 to 2) until Jev scores it: more mentions in the chunk, a new entry, a long absence.
    const salience = (entryId: string) => Math.min(2, 0.75 + 0.25 * (counts.get(entryId) ?? 0));
    const insertMention = sqlite.prepare(
      `INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section,sections_since_prior,salience_score)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const mention of resolution.mentions) {
      const entryId = idOf(mention.entry);
      const last = prior.get(entryId);
      const firstInSection = last !== chunk.sectionIndex;
      const gap = last === undefined ? null : firstInSection ? chunk.bodyPosition - (position.get(last) ?? chunk.bodyPosition) : 0;
      const score = scores.get(refKey(mention.entry)) ?? (gap === null ? 2 : gap >= 5 ? Math.max(1.5, salience(entryId)) : salience(entryId));
      insertMention.run(entryId, buildId, mention.sentenceId, mention.ordinal, chunk.sectionIndex, mention.charStart, mention.charEnd, mention.surface, firstInSection ? 1 : 0, gap, score);
      prior.set(entryId, chunk.sectionIndex);
    }
    const insertSnapshot = sqlite.prepare(
      `INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context,dont_confuse_with_json,salience_score)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const snapshot of resolution.snapshots) {
      const entryId = idOf(snapshot.entry);
      insertSnapshot.run(entryId, buildId, chunk.index, chunk.startOrdinal, chunk.endOrdinal, chunk.endSentenceId, chunk.sectionIndex, snapshot.coreIdentity, snapshot.recentContext, JSON.stringify(snapshot.dontConfuseWith), scores.get(refKey(snapshot.entry)) ?? salience(entryId));
    }
    sqlite
      .prepare(
        `UPDATE guide_jobs SET completed_chunks=completed_chunks+1,completed_end_ordinal=?,input_tokens=input_tokens+?,output_tokens=output_tokens+?,
         estimated_cost_usd=estimated_cost_usd+?,model_id=?,updated_at=? WHERE build_id=?`,
      )
      .run(chunk.endOrdinal, usage.inputTokens, usage.outputTokens, usage.costUsd, usage.model, now, buildId);
    if (chunk.index + 1 >= chunks.length) finishGuideBuild(buildId, now);
    return true;
  })();
}

/** The build the loop works on next: one that is preparing first (it was interrupted), else the oldest waiting one. */
const nextJob = () =>
  (sqlite.prepare("SELECT * FROM guide_jobs WHERE status IN ('preparing','queued') ORDER BY status='preparing' DESC,id LIMIT 1").get() as GuideJobRow | undefined) ?? null;

export type GuideTickResult = "idle" | "chunk" | "ready" | "stopped" | "failed" | "cancelled" | "discarded";

/** Ambiguous named sections at the edges are triaged once per build, so a resumed job keeps identical chunk positions. */
async function sectionIsBody(provider: GuideProvider, job: GuideJobRow, chunk: GuideChunk, chunks: readonly GuideChunk[], title: string) {
  if (!/\b(?:foreword|preface|introduction|prologue|afterword|appendix|postscript)\b/i.test(title)) return true;
  const sectionIndexes = [...new Set(chunks.map((item) => item.sectionIndex))];
  const position = sectionIndexes.indexOf(chunk.sectionIndex);
  if (position > 1 && position < sectionIndexes.length - 2) return true;
  const saved = sqlite.prepare("SELECT is_body FROM guide_section_triage WHERE build_id=? AND section_index=?").get(job.build_id, chunk.sectionIndex) as { is_body: number } | undefined;
  if (saved) return !!saved.is_body;
  const answers = await optionalJev(provider, job.ebook_edition_id, { title, text: chunk.text.slice(0, 2500) }, {
    section: { type: "choice", instructions: "Is this the book's substantive reading text, or only publishing, promotional, reference or other non-body matter? Choose body if uncertain.", criteria: { body: "Substantive book text", non_body: "Publishing or other non-body matter" } },
  });
  const value = answers?.section as { choice?: string; confidence?: number; probabilities?: Record<string, number>; prob?: number } | undefined;
  const body = !(value?.choice === "non_body" && typeof value.confidence === "number" && value.confidence >= 0.8 && choiceProbability(value) >= 0.85);
  sqlite.prepare("INSERT OR IGNORE INTO guide_section_triage(build_id,section_index,is_body) VALUES(?,?,?)").run(job.build_id, chunk.sectionIndex, body ? 1 : 0);
  return body;
}

async function salienceScores(provider: GuideProvider, job: GuideJobRow, chunk: GuideChunk, resolution: ChunkResolution) {
  const scores = new Map<string, number>();
  if (!resolution.snapshots.length) return scores;
  const questions = Object.fromEntries(resolution.snapshots.map((snapshot, index) => [`entry${index}`, {
    type: "score" as const, instructions: `Score the importance of entry ${index} in this chunk from 0 to 2 for a reader's term highlights.`,
    criteria: ["0 = passing mention", "1 = relevant", "2 = central or newly important"],
  }]));
  const answers = await optionalJev(provider, job.ebook_edition_id, { text: chunk.text, entries: resolution.snapshots.map((snapshot) => ({ coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext })) }, questions);
  for (const [index, snapshot] of resolution.snapshots.entries()) {
    const value = answers?.[`entry${index}`] as { score?: unknown } | undefined;
    if (typeof value?.score === "number" && Number.isFinite(value.score)) scores.set(refKey(snapshot.entry), Math.max(0, Math.min(2, value.score)));
  }
  return scores;
}

/** One round of the loop: one chunk of the next build. Never throws; what goes wrong is written to the build. */
export async function runGuideTick(provider: GuideProvider, now: () => number = Date.now): Promise<GuideTickResult> {
  const job = nextJob();
  if (!job) return "idle";
  const connection = guideConnection();
  if (!connection) {
    endJob(job.build_id, "stopped", NOT_CONFIGURED, now());
    return "stopped";
  }
  let chunks: GuideChunk[];
  let sectionTitles: Map<number, string>;
  try {
    const book = await extractBook(job.ebook_edition_id);
    if (job.fingerprint && job.fingerprint !== book.fingerprint) {
      // Its committed chunks are of another file: the build cannot go on, and Prepare starts a new one.
      endJob(job.build_id, "cancelled", "The EPUB changed after this Guide was started. Prepare it again.", now());
      return "cancelled";
    }
    chunks = chunkSections(book.sections);
    sectionTitles = new Map(book.sections.map((section) => [section.index, section.title]));
    if (!chunks.length) {
      endJob(job.build_id, "failed", "This EPUB has no body text to prepare.", now());
      return "failed";
    }
    if (job.status === "queued")
      sqlite
        .prepare("UPDATE guide_jobs SET status='preparing',total_chunks=?,fingerprint=?,model_id=?,error=NULL,updated_at=? WHERE build_id=? AND status='queued'")
        .run(chunks.length, book.fingerprint, connection.model, now(), job.build_id);
  } catch (error) {
    endJob(job.build_id, "failed", error instanceof Error ? error.message : "This EPUB could not be opened.", now());
    return "failed";
  }
  const current = jobByBuild(job.build_id);
  if (!current || current.status !== "preparing") return "discarded";
  if (current.completed_chunks >= chunks.length) {
    sqlite.transaction(() => finishGuideBuild(job.build_id, now()))();
    return "ready";
  }
  const cap = guideSpendCap();
  if (cap !== null && monthSpend(now()) >= cap) {
    endJob(job.build_id, "stopped", SPEND_CAP_REACHED(cap), now());
    return "stopped";
  }
  const chunk = chunks[current.completed_chunks];
  if (!(await sectionIsBody(provider, job, chunk, chunks, sectionTitles.get(chunk.sectionIndex) ?? ""))) {
    const skipped = sqlite.transaction(() => {
      const latest = jobByBuild(job.build_id);
      if (!latest || latest.status !== "preparing" || latest.completed_chunks !== chunk.index) return false;
      sqlite.prepare("UPDATE guide_jobs SET completed_chunks=completed_chunks+1,completed_end_ordinal=?,updated_at=? WHERE build_id=?").run(chunk.endOrdinal, now(), job.build_id);
      if (chunk.index + 1 >= chunks.length) finishGuideBuild(job.build_id, now());
      return true;
    })();
    return !skipped ? "discarded" : chunk.index + 1 >= chunks.length ? "ready" : "chunk";
  }
  if (cap !== null && monthSpend(now()) >= cap) {
    endJob(job.build_id, "stopped", SPEND_CAP_REACHED(cap), now());
    return "stopped";
  }
  const registry = prefixRegistry(job.build_id, chunk.startOrdinal);
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, model: connection.model };
  let proposed: ProposedMention[];
  try {
    proposed = await extractChunk(provider, connection, promptFor(chunk, resolveChunk(chunk, registry, []).shown), usage);
  } catch (error) {
    sqlite.transaction(() => {
      logSpend(job.ebook_edition_id, usage, now());
      endJob(job.build_id, "failed", `The Guide model failed: ${error instanceof Error ? error.message : "no answer."}`, now());
    })();
    return "failed";
  }
  const resolution = resolveChunk(chunk, registry, proposed);
  const scores = cap !== null && monthSpend(now()) + usage.costUsd >= cap ? new Map<string, number>() : await salienceScores(provider, job, chunk, resolution);
  const committed = commitChunk(current, chunk, chunks, resolution, usage, now(), scores);
  if (!committed) return "discarded";
  return chunk.index + 1 >= chunks.length ? "ready" : "chunk";
}

/** The Guide loop (ADR 0010): one chunk every two seconds at most, held by its pause switch on Activity › Server. */
export const guideLoop = (provider: GuideProvider): BackgroundProcess => ({
  id: "guide",
  intervalMs: GUIDE_TICK_MS,
  runAtStart: true,
  pausedBy: "guide",
  tick: () => runGuideTick(provider),
});

/** The edition a Guide route names: an EPUB on the server. */
function epubEdition(editionId: string) {
  const row = sqlite.prepare("SELECT id,format FROM ebook_editions WHERE id=?").get(editionId) as { id: string; format: string } | undefined;
  if (!row) throw Object.assign(new Error("This ebook could not be found."), { statusCode: 404 });
  if (row.format !== "epub") throw Object.assign(new Error("A Guide needs an EPUB."), { statusCode: 400 });
  return row;
}

export function registerGuide(app: FastifyInstance) {
  // Prepare, or Prepare again of a ready Guide: the administrator's, and only with a connection set up.
  app.post("/api/ebooks/:editionId/guide/prepare", async (req) => {
    requireAdmin(req);
    const { editionId } = req.params as { editionId: string };
    epubEdition(editionId);
    if (!guideConnection()) throw Object.assign(new Error(NOT_CONFIGURED), { statusCode: 409 });
    const { started } = startGuideBuild(editionId);
    return { ok: true, started, ...guideSummary(editionId) };
  });
  app.post("/api/ebooks/:editionId/guide/cancel", async (req) => {
    requireAdmin(req);
    const { editionId } = req.params as { editionId: string };
    epubEdition(editionId);
    cancelEditionGuide(editionId);
    return { ok: true, ...guideSummary(editionId) };
  });
  app.get("/api/ebooks/:editionId/guide/status", async (req) => {
    const { editionId } = req.params as { editionId: string };
    epubEdition(editionId);
    return { editionId, ...guideSummary(editionId) };
  });
}
