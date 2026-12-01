/**
 * A reader's Guide mode and knowledge cutoff for one EPUB edition (#935, #936, ADR 0007), shared by the Guide page's
 * reads (guide-read.ts) and the Lookup card's answer (guide-lookup.ts). The cutoff is a flat sentence ordinal (the
 * book's sentences counted across its sections, as the Guide's chunks count them).
 *
 * The rules: the cutoff is set once, at the reader's position, the first time it is read, and then moves only when
 * the reader moves it (a chapter back or forward, Update to my position, Complete mode). In spoiler-free mode it is
 * never above the reader's position: what is stored is kept, and what is shown and used is the lower of the two, so
 * a rewound reader sees no more than they have reached. The position is the server's (the reading place saved);
 * a device's own position may only lower it, unless the server has none.
 */
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { GuideMode, GuideSection, GuideState } from "../src/guide-types.ts";
import { sqlite } from "./db.ts";
import { extractBook, readerCheckpoint } from "./reader.ts";
import { isBodySection } from "./guide-extract.ts";
import { currentUserId } from "./users.ts";

export type { GuideMode } from "../src/guide-types.ts";
export type GuideStatePatch = {
  mode?: GuideMode; cutoffOrdinal?: number; cutoffSentenceId?: string | null; action?: "update_to_position" | "step_back" | "step_forward";
  /** The device's position: it may only lower the server's (`readingOrdinal`). */
  positionOrdinal?: number | null;
};
export type GuideBook = {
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
export const sectionAt = (book: GuideBook, ordinal: number) => book.sections.find((section) => ordinal >= section.startOrdinal && ordinal <= section.endOrdinal) ?? book.sections[0];
const clampOrdinal = (book: GuideBook, ordinal: number) => Math.max(0, Math.min(Math.max(0, book.sentences.length - 1), ordinal));

/** The reading place the server holds: the reader checkpoint, else a legacy ebook position; null for none. */
function savedOrdinal(userId: number, editionId: string, book: GuideBook): number | null {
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
  return null;
}

/**
 * Maximum sentences below the top-of-page checkpoint that can still sit on the same rendered page. Pages mode saves
 * the first sentence on screen as the checkpoint, so a word tapped lower on that same page lies slightly ahead of
 * `savedOrdinal` without crossing into unread pages or chapters.
 */
const SAME_PAGE_WINDOW = 30;

/**
 * The reader's position, the ceiling of spoiler-free mode: the server's saved place. A device's position (`hint`,
 * the narrated sentence) is trusted only to lower it, or where the server has no place; without either, the end of
 * the book's first section. When a lookup names the sentence tapped on screen (`visible`), a sentence within one
 * page below the saved top-of-page checkpoint in the same section counts as already visible on screen.
 */
export function readingOrdinal(userId: number, editionId: string, book: GuideBook, hint?: number | null, visible?: number | null) {
  let saved = savedOrdinal(userId, editionId, book);
  if (saved !== null && typeof visible === "number" && visible > saved && visible < book.sentences.length && visible - saved <= SAME_PAGE_WINDOW) {
    if (sectionAt(book, visible)?.index === sectionAt(book, saved)?.index) saved = visible;
  }
  const device = typeof hint === "number" && hint >= 0 && hint < book.sentences.length ? hint : null;
  if (saved !== null) return device !== null ? Math.min(saved, device) : saved;
  if (device !== null) return device;
  return Math.max(0, book.sections.find((section) => section.index === 0)?.endOrdinal ?? 0);
}

function write(userId: number, editionId: string, value: Stored, now: number) {
  sqlite.prepare(`INSERT INTO user_guide_state(user_id,ebook_edition_id,mode,cutoff_ordinal,cutoff_sentence_id,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,ebook_edition_id) DO UPDATE SET mode=excluded.mode,
    cutoff_ordinal=excluded.cutoff_ordinal,cutoff_sentence_id=excluded.cutoff_sentence_id,updated_at=excluded.updated_at`)
    .run(userId, editionId, value.mode, value.cutoffOrdinal, value.cutoffSentenceId, now);
}

/** The state as a response shows it: the cutoff used (spoiler-free: never above the position) and where things are. */
export function stateFor(book: GuideBook, value: Stored, currentOrdinal: number): GuideState {
  const savedCutoff = clampOrdinal(book, value.cutoffOrdinal ?? currentOrdinal);
  // A rewound reader can temporarily be behind their saved choice. Keep the choice fixed in storage while never
  // exposing a position or title beyond what the reader has reached in spoiler-free mode.
  const cutoffOrdinal = value.mode === "spoiler_free" ? Math.min(savedCutoff, currentOrdinal) : savedCutoff;
  const cutoff = sectionAt(book, cutoffOrdinal);
  const current = sectionAt(book, currentOrdinal);
  return {
    mode: value.mode, cutoffOrdinal, cutoffSentenceId: book.sentences[cutoffOrdinal]?.id ?? null,
    cutoffSectionIndex: cutoff?.index ?? 0, cutoffSectionTitle: cutoff?.title ?? "",
    cutoffAtSectionEnd: !!cutoff && cutoff.endOrdinal === cutoffOrdinal,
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
export async function getUserGuideState(userId: number, editionId: string, hint?: number | null, visible?: number | null): Promise<GuideState> {
  const book = await guideBook(editionId);
  const current = clampOrdinal(book, readingOrdinal(userId, editionId, book, hint, visible));
  let value = stored(userId, editionId);
  if (!value || value.cutoffOrdinal === null) {
    value = { mode: value?.mode ?? "spoiler_free", cutoffOrdinal: current, cutoffSentenceId: book.sentences[current]?.id ?? null };
    write(userId, editionId, value, Date.now());
  }
  return stateFor(book, value, current);
}

export async function upsertUserGuideState(userId: number, editionId: string, patch: GuideStatePatch, now = Date.now()): Promise<GuideState> {
  const book = await guideBook(editionId);
  const initial = await getUserGuideState(userId, editionId, patch.positionOrdinal);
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
  positionOrdinal: z.number().int().nonnegative().nullable().optional(),
}).strict();
export function registerGuideState(app: FastifyInstance) {
  app.get("/api/ebooks/:editionId/guide/state", async (req) => {
    const { position } = z.object({ position: z.coerce.number().int().nonnegative().optional() }).parse(req.query ?? {});
    return getUserGuideState(currentUserId(req), (req.params as { editionId: string }).editionId, position);
  });
  // An older client may send an empty body: the state is answered unchanged then.
  app.put("/api/ebooks/:editionId/guide/state", async (req) => upsertUserGuideState(currentUserId(req), (req.params as { editionId: string }).editionId, patchSchema.parse(req.body ?? {})));
}
