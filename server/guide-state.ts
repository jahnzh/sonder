/**
 * A reader's Guide mode and knowledge cutoff for one EPUB edition (#935, #936, ADR 0007), and the routes that read and
 * change them. The cutoff is a flat sentence ordinal (the book's sentences counted across its sections, as the Guide's
 * chunks count them): in spoiler-free mode the Guide and its Lookup cards know the book up to it and nothing after.
 *
 * The cutoff moves only when the reader moves it: a chapter back or forward, or Update to my position. Stepping forward
 * never passes the reader's current position, so the cutoff never runs ahead of what was read or heard. Moving it back
 * restricts the Guide again.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sqlite } from "./db.ts";
import { bookWithPlaces, readerCheckpoint } from "./reader.ts";
import { currentUserId } from "./users.ts";
import type { GuideMode } from "./schema.ts";

export type GuideSentence = { id: string; text: string; ordinal: number; sectionIndex: number };
export type GuideSection = { index: number; title: string; startOrdinal: number; endOrdinal: number };
export type GuideBookIndex = { sentences: GuideSentence[]; byId: Map<string, GuideSentence>; sections: GuideSection[] };

type IndexedBook = { sections: { index: number; title: string; paragraphs: { id: string; text: string }[] }[] };
const indexes = new WeakMap<object, GuideBookIndex>();

/** The book's sentences in reading order with their flat ordinals, and its sections that hold any. */
export function indexBook(book: IndexedBook): GuideBookIndex {
  const known = indexes.get(book);
  if (known) return known;
  const sentences: GuideSentence[] = [];
  const sections: GuideSection[] = [];
  for (const section of book.sections) {
    const start = sentences.length;
    for (const paragraph of section.paragraphs) sentences.push({ id: paragraph.id, text: paragraph.text, ordinal: sentences.length, sectionIndex: section.index });
    if (sentences.length > start) sections.push({ index: section.index, title: (section.title || "").trim() || `Section ${section.index + 1}`, startOrdinal: start, endOrdinal: sentences.length - 1 });
  }
  const value = { sentences, byId: new Map(sentences.map((sentence) => [sentence.id, sentence])), sections };
  indexes.set(book, value);
  return value;
}

export async function guideBookIndex(editionId: string) {
  const { book } = await bookWithPlaces(editionId);
  return indexBook(book);
}

/** The section that holds an ordinal; null before the first sentence (a cutoff of -1) or past the last. */
export const sectionAt = (sections: readonly GuideSection[], ordinal: number) =>
  sections.find((section) => ordinal >= section.startOrdinal && ordinal <= section.endOrdinal) ?? null;

export type GuideStateRow = { mode: GuideMode; cutoffOrdinal: number | null; cutoffSentenceId: string | null };

export function storedGuideState(userId: number, editionId: string): GuideStateRow | null {
  const row = sqlite
    .prepare("SELECT mode,cutoff_ordinal AS cutoffOrdinal,cutoff_sentence_id AS cutoffSentenceId FROM user_guide_state WHERE user_id=? AND ebook_edition_id=?")
    .get(userId, editionId) as GuideStateRow | undefined;
  return row ? { ...row, mode: row.mode === "complete" ? "complete" : "spoiler_free" } : null;
}

export function saveGuideState(userId: number, editionId: string, state: GuideStateRow, now = Date.now()) {
  sqlite
    .prepare(
      `INSERT INTO user_guide_state(user_id,ebook_edition_id,mode,cutoff_ordinal,cutoff_sentence_id,updated_at) VALUES(?,?,?,?,?,?)
       ON CONFLICT(user_id,ebook_edition_id) DO UPDATE SET mode=excluded.mode,cutoff_ordinal=excluded.cutoff_ordinal,cutoff_sentence_id=excluded.cutoff_sentence_id,updated_at=excluded.updated_at`,
    )
    .run(userId, editionId, state.mode, state.cutoffOrdinal, state.cutoffSentenceId, now);
}

/**
 * The reader's current position in the book: the place a device names (`hint`, the narrated sentence or the page's
 * first sentence) when it is one of the book's, else the reading place saved on the server; null when there is none.
 */
export function currentOrdinalOf(index: GuideBookIndex, userId: number, editionId: string, hint?: number | null) {
  if (typeof hint === "number" && hint >= 0 && hint < index.sentences.length) return hint;
  const saved = readerCheckpoint(editionId, userId)?.locator?.paragraphId;
  const sentence = saved ? index.byId.get(saved) : undefined;
  return sentence ? sentence.ordinal : null;
}

/** A cutoff kept inside the book: -1 (nothing yet) up to its last sentence. */
const clampCutoff = (index: GuideBookIndex, ordinal: number) => Math.max(-1, Math.min(index.sentences.length - 1, Math.floor(ordinal)));

/**
 * A chapter back: to the end of the section before the one that holds the cutoff; from inside the first one, to the
 * book's start (-1). A cutoff at a section's own end steps to the end of the one before it, the same rule.
 */
export function stepBack(index: GuideBookIndex, cutoff: number) {
  const { sections } = index;
  const at = sectionAt(sections, cutoff);
  const position = at ? sections.indexOf(at) : cutoff > (sections.at(-1)?.endOrdinal ?? -1) ? sections.length : 0;
  return position > 0 ? sections[position - 1]!.endOrdinal : -1;
}

/**
 * A chapter forward: to the end of the section that holds the cutoff (the next one's end when it stands at an end),
 * never past the reader's current position; with no position known the cutoff stays.
 */
export function stepForward(index: GuideBookIndex, cutoff: number, current: number | null) {
  if (current === null || cutoff >= current) return cutoff;
  const { sections } = index;
  const at = sectionAt(sections, cutoff);
  const next = !at ? sections.find((section) => section.endOrdinal > cutoff) : cutoff === at.endOrdinal ? sections[sections.indexOf(at) + 1] : at;
  return next ? Math.min(next.endOrdinal, current) : cutoff;
}

/** What the Guide page and a Lookup card show of the state: the stored mode and cutoff, with where they are. */
export function describeGuideState(index: GuideBookIndex, state: GuideStateRow, current: number | null) {
  const cutoffSection = state.cutoffOrdinal === null ? null : sectionAt(index.sections, state.cutoffOrdinal);
  const currentSection = current === null ? null : sectionAt(index.sections, current);
  const last = Math.max(1, index.sentences.length - 1);
  return {
    mode: state.mode,
    cutoffOrdinal: state.cutoffOrdinal,
    cutoffSentenceId: state.cutoffOrdinal === null || state.cutoffOrdinal < 0 ? null : (index.sentences[state.cutoffOrdinal]?.id ?? state.cutoffSentenceId),
    cutoffSectionIndex: cutoffSection?.index ?? null,
    cutoffSectionTitle: cutoffSection?.title ?? null,
    /** Whether the cutoff stands at its section's last sentence ("End of Ch. 10") rather than inside it. */
    cutoffAtSectionEnd: !!cutoffSection && cutoffSection.endOrdinal === state.cutoffOrdinal,
    cutoffPercent: state.cutoffOrdinal === null ? null : Math.round((Math.max(0, state.cutoffOrdinal) / last) * 100),
    currentOrdinal: current,
    currentSectionIndex: currentSection?.index ?? null,
    currentSectionTitle: currentSection?.title ?? null,
    /** The reader has moved on past the cutoff: Update to my position would move it. */
    behindReading: current !== null && (state.cutoffOrdinal === null || state.cutoffOrdinal < current),
    sections: index.sections,
  };
}
export type GuideStateView = ReturnType<typeof describeGuideState>;

export const guideStateBody = z.object({
  mode: z.enum(["spoiler_free", "complete"]).optional(),
  cutoffOrdinal: z.number().int().min(-1).nullable().optional(),
  cutoffSentenceId: z.string().max(40).nullable().optional(),
  action: z.enum(["update_to_position", "step_back", "step_forward"]).optional(),
  /** The device's position (the narrated sentence, or the page's first): newer than the place saved on the server. */
  positionOrdinal: z.number().int().min(0).nullable().optional(),
});

/** A change of the state, as the PUT route makes it. Answers the state as stored now. */
export function changeGuideState(index: GuideBookIndex, userId: number, editionId: string, input: z.infer<typeof guideStateBody>, now = Date.now()) {
  const current = currentOrdinalOf(index, userId, editionId, input.positionOrdinal);
  const state: GuideStateRow = storedGuideState(userId, editionId) ?? { mode: "spoiler_free", cutoffOrdinal: null, cutoffSentenceId: null };
  if (input.mode) state.mode = input.mode;
  if (input.cutoffSentenceId) {
    const sentence = index.byId.get(input.cutoffSentenceId);
    if (!sentence) throw Object.assign(new Error("That place is not in this book."), { statusCode: 400 });
    state.cutoffOrdinal = sentence.ordinal;
  } else if (input.cutoffOrdinal !== undefined) state.cutoffOrdinal = input.cutoffOrdinal === null ? null : clampCutoff(index, input.cutoffOrdinal);
  const from = state.cutoffOrdinal ?? current ?? -1;
  if (input.action === "update_to_position") {
    if (current === null) throw Object.assign(new Error("There is no reading position in this book yet."), { statusCode: 409 });
    state.cutoffOrdinal = current;
  } else if (input.action === "step_back") state.cutoffOrdinal = stepBack(index, from);
  else if (input.action === "step_forward") state.cutoffOrdinal = stepForward(index, from, current);
  state.cutoffSentenceId = state.cutoffOrdinal === null || state.cutoffOrdinal < 0 ? null : (index.sentences[state.cutoffOrdinal]?.id ?? null);
  saveGuideState(userId, editionId, state, now);
  return describeGuideState(index, state, current);
}

/** The edition a reader's Guide route names: an EPUB on the server. */
export function guideEdition(editionId: string) {
  const row = sqlite.prepare("SELECT id,format FROM ebook_editions WHERE id=?").get(editionId) as { id: string; format: string } | undefined;
  if (!row) throw Object.assign(new Error("This ebook could not be found."), { statusCode: 404 });
  if (row.format !== "epub") throw Object.assign(new Error("A Guide needs an EPUB."), { statusCode: 400 });
  return row;
}

export function registerGuideState(app: FastifyInstance) {
  app.get("/api/ebooks/:editionId/guide/state", async (req) => {
    const userId = currentUserId(req);
    const { editionId } = req.params as { editionId: string };
    const { position } = z.object({ position: z.coerce.number().int().min(0).optional() }).parse(req.query ?? {});
    guideEdition(editionId);
    const index = await guideBookIndex(editionId);
    const state = storedGuideState(userId, editionId) ?? { mode: "spoiler_free", cutoffOrdinal: null, cutoffSentenceId: null };
    return describeGuideState(index, state, currentOrdinalOf(index, userId, editionId, position));
  });
  app.put("/api/ebooks/:editionId/guide/state", async (req) => {
    const userId = currentUserId(req);
    const { editionId } = req.params as { editionId: string };
    // An older client may send an empty body: the state is answered unchanged then.
    const input = guideStateBody.parse(req.body ?? {});
    guideEdition(editionId);
    return changeGuideState(await guideBookIndex(editionId), userId, editionId, input);
  });
}
