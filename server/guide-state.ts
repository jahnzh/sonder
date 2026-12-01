import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { GuideMode, GuideSection, GuideState } from "../src/guide-types.ts";
import { sqlite } from "./db.ts";
import { extractBook, readerCheckpoint } from "./reader.ts";
import { isBodySection } from "./guide-extract.ts";
import { currentUserId } from "./users.ts";

export type { GuideMode } from "../src/guide-types.ts";
export type GuideStatePatch = { mode?: GuideMode; cutoffOrdinal?: number; cutoffSentenceId?: string | null; action?: "update_to_position" | "step_back" | "step_forward" };
type GuideBook = {
  sections: GuideSection[];
  sentences: { id: string; text: string; sectionIndex: number; sectionTitle: string }[];
  bodySections: GuideSection[];
  sentenceOrdinals: Map<string, number>;
};
const books = new WeakMap<object, GuideBook>();

/** Positions use the same flat order as the Guide's preparation, including front matter. */
export async function guideBook(editionId: string): Promise<GuideBook> {
  const book = await extractBook(editionId);
  const cached = books.get(book);
  if (cached) return cached;
  let next = 0;
  const sections: GuideSection[] = book.sections.map((section) => {
    const startOrdinal = next;
    next += section.paragraphs.length;
    return { index: section.index, title: section.title, startOrdinal, endOrdinal: next - 1 };
  }).filter((section) => section.endOrdinal >= section.startOrdinal);
  const sentences = book.sections.flatMap((section) => section.paragraphs.map((sentence) => ({ id: sentence.id, text: sentence.text, sectionIndex: section.index, sectionTitle: section.title })));
  const body = new Set(book.sections.filter(isBodySection).map((section) => section.index));
  const result = { sections, sentences, bodySections: sections.filter((section) => !body.size || body.has(section.index)), sentenceOrdinals: new Map(sentences.map((sentence, index) => [sentence.id, index])) };
  books.set(book, result);
  return result;
}
type Stored = { mode: GuideMode; cutoffOrdinal: number | null; cutoffSentenceId: string | null };
const stored = (userId: number, editionId: string) => sqlite.prepare(
  "SELECT mode,cutoff_ordinal AS cutoffOrdinal,cutoff_sentence_id AS cutoffSentenceId FROM user_guide_state WHERE user_id=? AND ebook_edition_id=?",
).get(userId, editionId) as Stored | undefined;
const sectionAt = (book: GuideBook, ordinal: number) => book.sections.find((section) => ordinal >= section.startOrdinal && ordinal <= section.endOrdinal) ?? book.sections[0];
const clampOrdinal = (book: GuideBook, ordinal: number) => Math.max(0, Math.min(Math.max(0, book.sentences.length - 1), ordinal));

function readingOrdinal(userId: number, editionId: string, book: GuideBook) {
  const checkpoint = readerCheckpoint(editionId, userId);
  if (checkpoint?.locator?.paragraphId) {
    const index = book.sentenceOrdinals.get(checkpoint.locator.paragraphId) ?? -1;
    if (index >= 0) return index;
  }
  const legacy = sqlite.prepare("SELECT cfi,chapter FROM user_ebook_progress WHERE user_id=? AND edition_id=?").get(userId, editionId) as { cfi: string; chapter: number } | undefined;
  if (legacy) {
    const exact = book.sentenceOrdinals.get(legacy.cfi) ?? -1;
    if (exact >= 0) return exact;
    const section = book.sections.find((item) => item.index === legacy.chapter);
    if (section) return section.startOrdinal;
  }
  return Math.max(0, book.sections.find((section) => section.index === 0)?.endOrdinal ?? 0);
}

function write(userId: number, editionId: string, value: Stored, now: number) {
  sqlite.prepare(`INSERT INTO user_guide_state(user_id,ebook_edition_id,mode,cutoff_ordinal,cutoff_sentence_id,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,ebook_edition_id) DO UPDATE SET mode=excluded.mode,
    cutoff_ordinal=excluded.cutoff_ordinal,cutoff_sentence_id=excluded.cutoff_sentence_id,updated_at=excluded.updated_at`)
    .run(userId, editionId, value.mode, value.cutoffOrdinal, value.cutoffSentenceId, now);
}

function stateFor(book: GuideBook, value: Stored, currentOrdinal: number): GuideState {
  const savedCutoff = clampOrdinal(book, value.cutoffOrdinal ?? currentOrdinal);
  // A rewound reader can temporarily be behind their saved choice. Keep the choice fixed in storage while never
  // exposing a position or title beyond what the reader has reached in spoiler-free mode.
  const cutoffOrdinal = value.mode === "spoiler_free" ? Math.min(savedCutoff, currentOrdinal) : savedCutoff;
  const cutoff = sectionAt(book, cutoffOrdinal);
  const current = sectionAt(book, currentOrdinal);
  return {
    mode: value.mode, cutoffOrdinal, cutoffSentenceId: book.sentences[cutoffOrdinal]?.id ?? null,
    cutoffSectionIndex: cutoff?.index ?? 0, cutoffSectionTitle: cutoff?.title ?? "",
    cutoffPercent: book.sentences.length > 1 ? Math.round(100 * cutoffOrdinal / (book.sentences.length - 1)) : 0,
    currentOrdinal, currentSectionIndex: current?.index ?? 0, currentSectionTitle: current?.title ?? "",
    behindReading: value.mode === "spoiler_free" && currentOrdinal > cutoffOrdinal,
    sections: value.mode === "spoiler_free" ? book.sections.filter((section) => section.startOrdinal <= currentOrdinal) : book.sections,
  };
}

/** Restrict a Complete-mode state when a read explicitly requests spoiler-free results. */
export function spoilerFreeGuideState(book: GuideBook, state: GuideState): GuideState {
  return stateFor(book, { mode: "spoiler_free", cutoffOrdinal: state.cutoffOrdinal, cutoffSentenceId: state.cutoffSentenceId }, state.currentOrdinal);
}

/** Initializes the cutoff once; subsequent reads never silently move it with the reader. */
export async function getUserGuideState(userId: number, editionId: string): Promise<GuideState> {
  const book = await guideBook(editionId);
  const current = clampOrdinal(book, readingOrdinal(userId, editionId, book));
  let value = stored(userId, editionId);
  if (!value || value.cutoffOrdinal === null) {
    value = { mode: value?.mode ?? "spoiler_free", cutoffOrdinal: current, cutoffSentenceId: book.sentences[current]?.id ?? null };
    write(userId, editionId, value, Date.now());
  }
  return stateFor(book, value, current);
}

export async function upsertUserGuideState(userId: number, editionId: string, patch: GuideStatePatch, now = Date.now()): Promise<GuideState> {
  const book = await guideBook(editionId);
  const initial = await getUserGuideState(userId, editionId);
  let ordinal = initial.cutoffOrdinal;
  if (patch.cutoffOrdinal !== undefined) ordinal = clampOrdinal(book, patch.cutoffOrdinal);
  else if (patch.cutoffSentenceId) {
    const index = book.sentenceOrdinals.get(patch.cutoffSentenceId) ?? -1;
    if (index < 0) throw Object.assign(new Error("This position does not belong to this edition."), { statusCode: 400 });
    ordinal = index;
  }
  if (patch.action === "update_to_position") ordinal = initial.currentOrdinal;
  if (patch.action === "step_back" || patch.action === "step_forward") {
    const sections = book.bodySections;
    const currentSection = sectionAt(book, ordinal);
    const start = currentSection?.startOrdinal ?? 0;
    if (patch.action === "step_back") ordinal = [...sections].reverse().find((section) => section.startOrdinal < start)?.endOrdinal ?? 0;
    else if (ordinal < initial.currentOrdinal) {
      const next = sections.find((section) => section.startOrdinal > start);
      ordinal = Math.max(ordinal, Math.min(initial.currentOrdinal, next?.endOrdinal ?? initial.currentOrdinal));
    }
  }
  ordinal = clampOrdinal(book, ordinal);
  const mode = patch.mode ?? initial.mode;
  if (mode === "spoiler_free") ordinal = Math.min(ordinal, initial.currentOrdinal);
  const value: Stored = { mode, cutoffOrdinal: ordinal, cutoffSentenceId: book.sentences[ordinal]?.id ?? null };
  write(userId, editionId, value, now);
  return stateFor(book, value, initial.currentOrdinal);
}

const patchSchema = z.object({
  mode: z.enum(["spoiler_free", "complete"]).optional(), cutoffOrdinal: z.number().int().nonnegative().optional(),
  cutoffSentenceId: z.string().max(2500).nullable().optional(), action: z.enum(["update_to_position", "step_back", "step_forward"]).optional(),
}).strict();
export function registerGuideState(app: FastifyInstance) {
  app.get("/api/ebooks/:editionId/guide/state", async (req) => getUserGuideState(currentUserId(req), (req.params as { editionId: string }).editionId));
  app.put("/api/ebooks/:editionId/guide/state", async (req) => upsertUserGuideState(currentUserId(req), (req.params as { editionId: string }).editionId, patchSchema.parse(req.body)));
}
