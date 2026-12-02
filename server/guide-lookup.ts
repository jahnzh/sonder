/**
 * The Lookup card's answer (#936, ADR 0007): a word or a phrase the reader looked up at a place of the book, resolved
 * against the edition's active Guide build to a Guide entry, or else to the earlier mentions of it in the book.
 *
 * The rule is spoiler safety. The mode and the cutoff are the reader's stored ones (guide-state.ts): a request may
 * narrow them (a card keeps the cutoff it opened with, or asks for spoiler-free), never widen them, and Complete
 * mode is only ever switched on with PUT …/guide/state. In spoiler-free mode the cutoff used is the lowest of the
 * request's, the stored one and the reader's position, and nothing after it is used: an entry must be
 * introduced at or before it and have a milestone snapshot that ends at or before it; its aliases, passages and
 * milestones are those up to it; a Guide still being prepared is read only as far as its committed chunks. The fallback
 * reads the book's own sentences, also only up to the cutoff and before the place of the lookup. Complete mode reads
 * the whole Guide. Optional Jev suggestions always require a reader's confirmation.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sqlite } from "./db.ts";
import { currentUserId } from "./users.ts";
import { norm } from "./guide-extract.ts";
import type { GuideState } from "../src/guide-types.ts";
import { findLinkedEntities, type EntityLinkCandidate, type LinkedEntity } from "../src/guide-links.ts";
import { getUserGuideState, guideBook, sectionAt, stateFor, type GuideBook } from "./guide-state.ts";
import { getSetting } from "./services.ts";
import { cachedLiveAnswer } from "./guide-live-cache.ts";
import { choiceProbability, optionalJev, withinJevBudget } from "./guide-jev.ts";
import type { GuideProvider } from "./guide-provider.ts";

export const lookupBody = z.object({
  surface: z.string().trim().min(1).max(200),
  sentenceId: z.string().max(40).nullable().optional(),
  ordinal: z.number().int().min(0).nullable().optional(),
  entryId: z.string().max(200).nullable().optional(),
  charStart: z.number().int().min(0).nullable().optional(),
  charEnd: z.number().int().min(0).nullable().optional(),
  mode: z.enum(["spoiler_free", "complete"]).optional(),
  /** A cutoff to narrow the stored one to (the card's, frozen while it is open); never above it. */
  cutoffOrdinal: z.number().int().min(-1).nullable().optional(),
  /** The device's position (the narrated sentence): it may only lower the server's (`readingOrdinal`). */
  positionOrdinal: z.number().int().min(0).nullable().optional(),
});
export type LookupInput = z.infer<typeof lookupBody>;

/** A place of the book a card links to: the sentence, its chapter and its words. */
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
  linkedEntities: LinkedEntity[];
};
export type LookupAnswer =
  | { kind: "entry"; query: string; state: GuideState; entry: LookupEntry }
  | { kind: "fallback"; query: string; state: GuideState; guidePrepared: boolean; earlierMentions: LookupPassage[] };
export type GuideSuggestion = { entryId: string; canonicalName: string; kind: string };

/** How many earlier mentions the fallback lists. */
export const EARLIER_MENTIONS = 5;
/** The entry and earlier mentions should not wait on a slow Jev connection. */
const LOOKUP_JEV_TIMEOUT_MS = 1_500;
const QUOTE_CHARACTERS = 300;

type BuildRow = { build_id: string; status: string; completed_end_ordinal: number };
type EntryRow = { id: string; canonical_name: string; kind: string; first_ordinal: number; first_sentence_id: string; first_section: number };
type SnapshotRow = { end_ordinal: number; end_sentence_id: string; section_index: number; core_identity: string; recent_context: string; dont_confuse_with_json: string };

const activeBuild = (editionId: string) =>
  (sqlite
    .prepare("SELECT build_id,status,completed_end_ordinal FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1")
    .get(editionId) as BuildRow | undefined) ?? null;

/** The looked-up words as the Guide's names are compared: normalised, with a possessive ("Katia's") taken off. */
export const lookupKey = (surface: string) => norm(surface.trim().replace(/['’]s$/iu, "").replace(/s['’]$/iu, "s"));

const passageOf = (book: GuideBook, ordinal: number): LookupPassage | null => {
  const sentence = book.sentences[ordinal];
  if (!sentence) return null;
  return { sentenceId: sentence.id, ordinal, sectionIndex: sentence.sectionIndex, sectionTitle: sentence.sectionTitle, quote: sentence.text.trim().slice(0, QUOTE_CHARACTERS) };
};

/** A word or phrase in a sentence, as a whole word: not inside a longer word, any run of spaces between its words. */
export function phrasePattern(surface: string) {
  const words = surface.trim().replace(/['’]s$/iu, "").split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]")).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu");
}

/** The latest sentences at or before `limit` that hold the phrase, newest first. */
export function earlierMentions(book: GuideBook, surface: string, limit: number, count = EARLIER_MENTIONS) {
  const pattern = phrasePattern(surface);
  const found: LookupPassage[] = [];
  if (!pattern) return found;
  for (let ordinal = Math.min(limit, book.sentences.length - 1); ordinal >= 0 && found.length < count; ordinal--) {
    if (pattern.test(book.sentences[ordinal]!.text)) found.push(passageOf(book, ordinal)!);
  }
  return found;
}

/**
 * The entry the lookup names, in the build: a mention at the looked-up words in their sentence first, then an entry
 * whose name or global alias is the words. `known` is the last ordinal an entry may be introduced at (Infinity in
 * complete mode). Several entries of one name: the one mentioned most recently before the place.
 */
function findEntry(buildId: string, input: LookupInput, place: number | null, known: number): EntryRow | null {
  const key = lookupKey(input.surface);
  if (!key) return null;
  const limit = Number.isFinite(known) ? known : Number.MAX_SAFE_INTEGER;
  if (input.sentenceId) {
    const mentions = sqlite
      .prepare(
        `SELECT e.*,m.char_start AS charStart,m.char_end AS charEnd,m.surface AS mentionSurface FROM guide_mentions m JOIN guide_entries e ON e.id=m.entry_id
         WHERE m.build_id=? AND m.sentence_id=? AND e.first_ordinal<=? AND m.ordinal<=? ORDER BY m.char_start`,
      )
      .all(buildId, input.sentenceId, limit, limit) as (EntryRow & { charStart: number; charEnd: number; mentionSurface: string })[];
    const { charStart, charEnd } = input;
    const overlapping = typeof charStart === "number" && typeof charEnd === "number" && charEnd > charStart
      ? mentions.filter((mention) => mention.charStart < charEnd && mention.charEnd > charStart && lookupKey(mention.mentionSurface).includes(key.split(" ")[0]!))
      : [];
    // The page's text and the stored offsets can differ by a space or two: the mention's own words decide then.
    const named = mentions.filter((mention) => {
      const surface = lookupKey(mention.mentionSurface);
      return surface === key || ` ${surface} `.includes(` ${key} `);
    });
    const hit = overlapping[0] ?? named.find((mention) => lookupKey(mention.mentionSurface) === key) ?? named[0];
    if (hit) return hit;
  }
  const candidates = new Map<string, EntryRow>();
  const entries = sqlite.prepare("SELECT * FROM guide_entries WHERE build_id=? AND first_ordinal<=?").all(buildId, limit) as EntryRow[];
  for (const entry of entries) if (lookupKey(entry.canonical_name) === key) candidates.set(entry.id, entry);
  const aliased = sqlite
    .prepare(
      `SELECT e.* FROM guide_aliases a JOIN guide_entries e ON e.id=a.entry_id
       WHERE a.build_id=? AND a.is_global_match=1 AND a.first_ordinal<=? AND e.first_ordinal<=? AND a.normalized_surface IN (?,?)`,
    )
    .all(buildId, limit, limit, key, norm(input.surface)) as EntryRow[];
  for (const entry of aliased) candidates.set(entry.id, entry);
  if (candidates.size <= 1) return [...candidates.values()][0] ?? null;
  const before = Math.min(limit, place === null ? limit : place - 1);
  let best: { entry: EntryRow; ordinal: number } | null = null;
  for (const entry of candidates.values()) {
    const latest = (sqlite.prepare("SELECT MAX(ordinal) AS ordinal FROM guide_mentions WHERE build_id=? AND entry_id=? AND ordinal<=?").get(buildId, entry.id, before) as { ordinal: number | null }).ordinal ?? entry.first_ordinal;
    if (!best || latest > best.ordinal) best = { entry, ordinal: latest };
  }
  return best!.entry;
}

const parseNames = (json: string) => {
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string" && !!name.trim()) : [];
  } catch (error) {
    // A row written by hand or by an older build: no names rather than a failed card.
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
};

/** The last sentence a lookup may know of: its cutoff, and for a Guide still being prepared only its committed chunks. */
const knownLimit = (mode: GuideState["mode"], cutoff: number, build: BuildRow | null) =>
  mode === "spoiler_free" ? Math.min(cutoff, build && build.status !== "ready" ? build.completed_end_ordinal : cutoff) : Number.MAX_SAFE_INTEGER;

/** The Guide entries another entry's words may link to (#955): those the reader may see at `snapshotLimit`. */
function linkCandidatesAt(buildId: string, snapshotLimit: number): EntityLinkCandidate[] {
  const entries = sqlite
    .prepare(
      `SELECT e.id, e.canonical_name AS canonicalName,
              COALESCE((SELECT MAX(m.ordinal) FROM guide_mentions m WHERE m.build_id=e.build_id AND m.entry_id=e.id AND m.ordinal<=?), e.first_ordinal) AS latestOrdinal
       FROM guide_entries e
       WHERE e.build_id=? AND e.first_ordinal<=?
         AND EXISTS (SELECT 1 FROM guide_snapshots s WHERE s.build_id=e.build_id AND s.entry_id=e.id AND s.end_ordinal<=?)`,
    )
    .all(snapshotLimit, buildId, snapshotLimit, snapshotLimit) as { id: string; canonicalName: string; latestOrdinal: number }[];
  const aliases = sqlite
    .prepare("SELECT entry_id AS entryId, surface FROM guide_aliases WHERE build_id=? AND is_global_match=1 AND first_ordinal<=? ORDER BY id")
    .all(buildId, snapshotLimit) as { entryId: string; surface: string }[];
  const byEntry = new Map<string, string[]>();
  for (const alias of aliases) {
    const list = byEntry.get(alias.entryId);
    if (list) list.push(alias.surface);
    else byEntry.set(alias.entryId, [alias.surface]);
  }
  return entries.map((entry) => ({
    id: entry.id,
    canonicalName: entry.canonicalName,
    names: byEntry.get(entry.id) ?? [],
    latestOrdinal: entry.latestOrdinal,
  }));
}

/**
 * An AI answer with the Guide entries its words name (#955), held to what the lookup it stands under may show: the
 * entries and aliases at that lookup's cutoff, and never the looked-up entry itself.
 */
export function withLinkedEntities<T extends { answer: string }>(editionId: string, lookup: LookupAnswer, live: T): T & { linkedEntities: LinkedEntity[] } {
  const build = activeBuild(editionId);
  const limit = knownLimit(lookup.state.mode, lookup.state.cutoffOrdinal, build);
  const self = lookup.kind === "entry" ? lookup.entry : null;
  const linkedEntities = build && build.completed_end_ordinal >= 0 && limit >= 0
    ? findLinkedEntities(self?.id ?? "", self ? [self.canonicalName, ...self.aliases] : [], [live.answer], linkCandidatesAt(build.build_id, limit))
    : [];
  return { ...live, linkedEntities };
}

/**
 * Resolves a lookup against the reader's saved state (`saved`, as `getUserGuideState` gives it: in spoiler-free mode
 * its cutoff is already no higher than the position). The request may narrow the mode to spoiler-free and the cutoff
 * below the saved one; it can never widen either.
 */
export function resolveLookup(book: GuideBook, editionId: string, saved: GuideState, input: LookupInput): LookupAnswer {
  const mode = saved.mode === "complete" && input.mode !== "spoiler_free" ? "complete" : "spoiler_free";
  const ordinalOf = (id: string) => book.sentenceOrdinals.get(id) ?? -1;
  const sentenceOrdinal = input.sentenceId ? ordinalOf(input.sentenceId) : -1;
  const place = sentenceOrdinal >= 0 ? sentenceOrdinal : typeof input.ordinal === "number" && input.ordinal < book.sentences.length ? input.ordinal : null;
  const ceiling = Math.min(saved.cutoffOrdinal, saved.currentOrdinal);
  const requested = typeof input.cutoffOrdinal === "number" ? input.cutoffOrdinal : ceiling;
  const cutoff = mode === "spoiler_free" ? Math.max(-1, Math.min(requested, ceiling)) : saved.cutoffOrdinal;
  // What the card shows of the state: the cutoff used, with no section after the position named (stateFor).
  const shownState = mode === "spoiler_free"
    ? { ...stateFor(book, { mode, cutoffOrdinal: Math.max(0, cutoff), cutoffSentenceId: null }, saved.currentOrdinal), cutoffOrdinal: cutoff, ...(cutoff < 0 ? { cutoffSentenceId: null } : {}) }
    : saved;
  const spoilerFree = mode === "spoiler_free";
  const query = input.surface.trim();

  const build = activeBuild(editionId);
  const prepared = !!build && build.completed_end_ordinal >= 0;
  // A Guide still being prepared knows only its committed chunks.
  const snapshotLimit = knownLimit(mode, cutoff, build);
  const known = spoilerFree ? snapshotLimit : Number.POSITIVE_INFINITY;
  const selected = input.entryId && prepared && known >= 0
    ? sqlite.prepare("SELECT * FROM guide_entries WHERE id=? AND build_id=? AND first_ordinal<=?").get(input.entryId, build!.build_id, snapshotLimit) as EntryRow | undefined
    : undefined;
  // An explicit chip choice must still name this entry at the cutoff, so a caller cannot poison a shared AI cache
  // by pairing unrelated words with a visible but unrelated entry.
  const chosen = selected && (lookupKey(selected.canonical_name) === lookupKey(input.surface) ||
    (sqlite.prepare("SELECT surface FROM guide_aliases WHERE build_id=? AND entry_id=? AND first_ordinal<=?").all(build!.build_id, selected.id, snapshotLimit) as { surface: string }[]).some((item) => lookupKey(item.surface) === lookupKey(input.surface)) ||
    (sqlite.prepare("SELECT surface FROM guide_mentions WHERE build_id=? AND entry_id=? AND ordinal<=?").all(build!.build_id, selected.id, snapshotLimit) as { surface: string }[]).some((item) => lookupKey(item.surface) === lookupKey(input.surface))) ? selected : undefined;
  const entry = input.entryId ? chosen ?? null : prepared && known >= 0 ? findEntry(build!.build_id, input, place, known) : null;
  const snapshots = entry
    ? (sqlite
        .prepare("SELECT * FROM guide_snapshots WHERE build_id=? AND entry_id=? AND end_ordinal<=? ORDER BY end_ordinal DESC,id DESC")
        .all(build!.build_id, entry.id, snapshotLimit) as SnapshotRow[])
    : [];
  if (entry && snapshots.length) {
    const [latest, ...earlier] = snapshots;
    const names = new Set<string>([lookupKey(entry.canonical_name)]);
    const aliases: string[] = [];
    for (const alias of sqlite
      .prepare("SELECT surface FROM guide_aliases WHERE build_id=? AND entry_id=? AND first_ordinal<=? ORDER BY first_ordinal,id")
      .all(build!.build_id, entry.id, snapshotLimit) as { surface: string }[]) {
      const key = lookupKey(alias.surface);
      if (!key || names.has(key)) continue;
      names.add(key);
      aliases.push(alias.surface.trim());
    }
    const firstIntroduced = passageOf(book, entry.first_ordinal) ?? {
      sentenceId: entry.first_sentence_id, ordinal: entry.first_ordinal, sectionIndex: entry.first_section, sectionTitle: "", quote: "",
    };
    // The latest mention before the looked-up place (and, spoiler-free, at or before the cutoff): a refresher, so the
    // sentence of the lookup itself is not one, nor is the first introduction again.
    const recentLimit = Math.min(snapshotLimit, place === null ? snapshotLimit : place - 1);
    const recent = sqlite
      .prepare("SELECT MAX(ordinal) AS ordinal FROM guide_mentions WHERE build_id=? AND entry_id=? AND ordinal<=?")
      .get(build!.build_id, entry.id, recentLimit) as { ordinal: number | null };
    const mostRecentBeforeHere = recent.ordinal !== null && recent.ordinal !== firstIntroduced.ordinal ? passageOf(book, recent.ordinal) : null;
    const dontConfuseWith = parseNames(latest!.dont_confuse_with_json);
    const linkedEntities = findLinkedEntities(
      entry.id,
      [entry.canonical_name, ...aliases],
      [latest!.core_identity, latest!.recent_context, ...dontConfuseWith, ...earlier.flatMap((snapshot) => [snapshot.core_identity, snapshot.recent_context])],
      linkCandidatesAt(build!.build_id, snapshotLimit),
    );
    return {
      kind: "entry",
      query,
      state: shownState,
      entry: {
        id: entry.id,
        canonicalName: entry.canonical_name,
        entryKind: entry.kind,
        coreIdentity: latest!.core_identity,
        recentContext: latest!.recent_context,
        dontConfuseWith,
        aliases,
        firstIntroduced,
        mostRecentBeforeHere,
        milestones: earlier.map((snapshot) => ({
          sectionIndex: snapshot.section_index,
          sectionTitle: book.sections.find((section) => section.index === snapshot.section_index)?.title ?? "",
          endOrdinal: snapshot.end_ordinal,
          endSentenceId: snapshot.end_sentence_id,
          coreIdentity: snapshot.core_identity,
          recentContext: snapshot.recent_context,
        })),
        linkedEntities,
      },
    };
  }
  // Not in the Guide (or not yet, at this cutoff): the book's own earlier sentences, never one after the cutoff.
  const before = place === null ? Number.POSITIVE_INFINITY : place - 1;
  const limit = spoilerFree ? Math.min(cutoff, before) : Math.min(book.sentences.length - 1, before);
  return { kind: "fallback", query, state: shownState, guidePrepared: prepared, earlierMentions: limit >= 0 ? earlierMentions(book, query, limit) : [] };
}

/** The edition a lookup names: an EPUB on the server. */
export function epubEdition(editionId: string) {
  const row = sqlite.prepare("SELECT format FROM ebook_editions WHERE id=?").get(editionId) as { format: string } | undefined;
  if (!row) throw Object.assign(new Error("This ebook could not be found."), { statusCode: 404 });
  if (row.format !== "epub") throw Object.assign(new Error("A Guide needs an EPUB."), { statusCode: 400 });
}

/** Edit distance at most one; sufficient for conservative spelling/plural fallback without fuzzy guesses. */
function near(a: string, b: string) {
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length >= b.length) i++;
    if (b.length >= a.length) j++;
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

async function suggest(provider: GuideProvider, book: GuideBook, editionId: string, input: LookupInput, answer: Extract<LookupAnswer, { kind: "fallback" }>): Promise<GuideSuggestion | null> {
  const build = activeBuild(editionId);
  if (!build || build.completed_end_ordinal < 0) return null;
  const limit = answer.state.mode === "complete" ? book.sentences.length - 1 : Math.min(answer.state.cutoffOrdinal, build.completed_end_ordinal);
  const rows = sqlite.prepare(`SELECT e.*,
    (SELECT s.core_identity FROM guide_snapshots s WHERE s.entry_id=e.id AND s.build_id=e.build_id AND s.end_ordinal<=? ORDER BY s.end_ordinal DESC,s.id DESC LIMIT 1) AS identity
    FROM guide_entries e WHERE e.build_id=? AND e.first_ordinal<=?
    AND EXISTS (SELECT 1 FROM guide_snapshots s WHERE s.entry_id=e.id AND s.build_id=e.build_id AND s.end_ordinal<=?)`).all(limit, build.build_id, limit, limit) as (EntryRow & { identity: string })[];
  const query = lookupKey(input.surface);
  const rank = (name: string) => {
    const key = lookupKey(name);
    if (near(query, key)) return 4;
    if (query.length >= 3 && key.length >= 3 && (key.startsWith(query) || query.startsWith(key))) return 3;
    const tokens = query.split(" ").filter((word) => word.length >= 3);
    if (tokens.some((word) => key.split(" ").includes(word))) return 2;
    if (query.length >= 2 && key.split(" ").map((word) => word[0]).join("") === query) return 1;
    return 0;
  };
  const candidates = rows.map((row) => ({ row, rank: rank(row.canonical_name) })).filter((item) => item.rank > 0).sort((a, b) => b.rank - a.rank || a.row.canonical_name.localeCompare(b.row.canonical_name)).slice(0, 6);
  if (!candidates.length) return null;
  const criteria = Object.fromEntries(candidates.map(({ row }, i) => [`entry${i}`, `${row.canonical_name} (${row.kind}): ${row.identity}`]));
  const place = input.sentenceId ? book.sentenceOrdinals.get(input.sentenceId) : input.ordinal;
  const end = Math.min(limit, typeof place === "number" && place >= 0 ? place : limit);
  const context = book.sentences.slice(Math.max(0, end - 5), end + 1).map((sentence) => sentence.text);
  const answers = await withinJevBudget(optionalJev(provider, editionId, { selectedSpan: input.surface, surroundingSentences: context }, {
    match: { type: "choice", instructions: "Which listed entry does the selected span refer to? Use only the supplied context; choose none if unclear or different.", criteria: { ...criteria, none: "None or unclear" } },
  }), LOOKUP_JEV_TIMEOUT_MS);
  const match = answers?.match as { choice?: string; confidence?: number; prob?: number; probabilities?: Record<string, number> } | undefined;
  let row: EntryRow | undefined;
  if (answers) {
    if (match && typeof match.confidence === "number" && match.confidence >= 0.8 && match.confidence <= 1 && choiceProbability(match) >= 0.85 && /^entry[0-5]$/.test(match.choice ?? ""))
      row = candidates[Number(match.choice!.slice(5))]?.row;
  } else {
    // Without Jev, only one very close literal spelling is safe enough to offer as a question.
    const close = candidates.filter((item) => near(query, lookupKey(item.row.canonical_name)));
    if (close.length === 1) row = close[0]!.row;
  }
  return row ? { entryId: row.id, canonicalName: row.canonical_name, kind: row.kind } : null;
}

export function registerGuideLookup(app: FastifyInstance, provider: GuideProvider) {
  app.post("/api/ebooks/:editionId/guide/lookup", async (req) => {
    const userId = currentUserId(req);
    const { editionId } = req.params as { editionId: string };
    const input = lookupBody.parse(req.body ?? {});
    epubEdition(editionId);
    const book = await guideBook(editionId);
    const sentenceOrdinal = input.sentenceId ? (book.sentenceOrdinals.get(input.sentenceId) ?? -1) : -1;
    const visible = sentenceOrdinal >= 0 ? sentenceOrdinal : typeof input.ordinal === "number" && input.ordinal < book.sentences.length ? input.ordinal : null;
    const answer = resolveLookup(book, editionId, await getUserGuideState(userId, editionId, input.positionOrdinal, visible), input);
    const cutoff = answer.state.mode === "complete" ? book.sentences.length - 1 : answer.state.cutoffOrdinal;
    const [cachedAi, suggestion] = await Promise.all([
      cachedLiveAnswer({ book, editionId, surface: input.surface, entryId: answer.kind === "entry" ? answer.entry.id : null, mode: answer.state.mode, cutoff, provider, jevTimeoutMs: LOOKUP_JEV_TIMEOUT_MS }),
      answer.kind === "fallback" ? suggest(provider, book, editionId, input, answer) : null,
    ]);
    return { ...answer, liveAiEnabled: getSetting("guideLiveAiEnabled") === "true", cachedAi: cachedAi && withLinkedEntities(editionId, answer, cachedAi), ...(suggestion ? { suggestion } : {}) };
  });
}
