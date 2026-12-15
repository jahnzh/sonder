import { autoQueueAlignmentsForWork } from "./alignment.ts";
import { ebookSetMembersRemoved, removePendingMembersLeftBehind } from "./ebook-set-link.ts";
import { shareWork } from "./one-library.ts";
import { currentUserId, sessionUser } from "./users.ts";
import type { FastifyInstance } from "fastify";
import { existsSync, statSync, createReadStream, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { cutOffThread } from "./epub-cut-runner.ts";
import type { Recut } from "./epub-cut.ts";
export { cutEpub, EXTRACTOR_VERSION, paragraphsOf } from "./epub-cut.ts";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, sqlite } from "./db.ts";
import * as s from "./schema.ts";
import type { ReaderBook, ReadingCheckpoint, TextLocator } from "../src/reading-types.ts";
type Log = { info: (details: object, message: string) => void };
type Parsed = { book: Omit<ReaderBook, "checkpoint" | "bookmarks">; recut: Recut | null };
const cache = new Map<string, Parsed & { stamp: string }>();
const pending = new Map<string, { stamp: string; done: Promise<Parsed> }>();
const hashes = new Map<string, { stamp: string; done: Promise<string> }>();
export function ebookRecord(id: string) {
  if (id.startsWith("set-consensus:")) {
    const workId = id.slice("set-consensus:".length);
    const row = db
      .select()
      .from(s.works)
      .where(eq(s.works.id, workId))
      .get();
    if (!row) throw new Error("The selected book could not be found.");
    return {
      id,
      workId,
      format: "epub" as const,
      source: id,
    };
  }
  const row = db
    .select()
    .from(s.ebookEditions)
    .where(eq(s.ebookEditions.id, id))
    .get();
  // A removed edition is permanent; a missing file may be a volume that is remounting (N1).
  if (!row || !existsSync(row.source))
    throw Object.assign(
      new Error("This ebook is no longer on the media drive."),
      { statusCode: row ? 503 : 404 },
    );
  if (row.format !== "epub")
    throw new Error(
      "The built-in reader supports EPUB. Download PDFs to use your preferred PDF reader.",
    );
  return row;
}
/** Change time catches in-place edits with restored mtime, inode and device catch replacements. */
export const fileStamp = (file: Stats) => [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(":");
function sourceOf(id: string) {
  const row = ebookRecord(id);
  const file = statSync(row.source);
  if (file.size > 150 * 1024 * 1024)
    throw new Error("This EPUB exceeds the reader’s 150 MB limit.");
  return { row, stamp: JSON.stringify([row.source, row.workId, fileStamp(file)]) };
}
const changed = () => Object.assign(new Error("The EPUB changed while opening it. Open it again."), { statusCode: 503 });

/** Hash only the bytes, asynchronously, when no cut of this file is in memory. */
export async function ebookFingerprint(id: string): Promise<string> {
  if (id.startsWith("set-consensus:")) return (await extractBook(id)).fingerprint;
  const { row, stamp } = sourceOf(id);
  const parsed = cache.get(id);
  if (parsed?.stamp === stamp) return parsed.book.fingerprint;
  const kept = hashes.get(id);
  if (kept?.stamp === stamp) return kept.done;
  const done = (async () => {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(row.source)) hash.update(chunk);
    if (sourceOf(id).stamp !== stamp) throw changed();
    return hash.digest("hex");
  })();
  if (hashes.size >= 256) hashes.delete(hashes.keys().next().value!);
  hashes.set(id, { stamp, done });
  try {
    return await done;
  } catch (error) {
    if (hashes.get(id)?.done === done) hashes.delete(id);
    throw error;
  }
}

export async function extractBook(id: string) {
  return (await parsedBook(id)).book;
}

export async function parsedBook(id: string): Promise<Parsed> {
  if (id.startsWith("set-consensus:")) {
    const workId = id.slice("set-consensus:".length);
    const { readConsensusSentences, consensusReaderBook } = await import(
      "./ebook-set-consensus.ts"
    );
    const sentences = readConsensusSentences(workId);
    if (!sentences.length)
      throw new Error("This work has no ebook-set consensus text yet.");
    return { book: consensusReaderBook(workId, sentences, "en"), recut: null };
  }
  const { row, stamp } = sourceOf(id);
  const kept = cache.get(id);
  if (kept?.stamp === stamp) return kept;
  const running = pending.get(id);
  if (running?.stamp === stamp) return running.done;

  // The promise is its own generation. Invalidation removes it even if the file stamp stays the same.
  const done = cutOffThread(row.source).then((cut) => {
    if (pending.get(id)?.done !== done || sourceOf(id).stamp !== stamp) throw changed();
    const work = db
      .select()
      .from(s.works)
      .where(eq(s.works.id, row.workId))
      .get()!;
    const book = {
      id,
      workId: row.workId,
      title: work.title,
      author: work.author,
      language: cut.language,
      fingerprint: cut.fingerprint,
      sections: cut.sections,
      toc: cut.sections.map((section) => ({
        label: section.title,
        href: section.href,
        section: section.index,
      })),
    };
    const entry = { stamp, book, recut: cut.recut };
    if (cache.size >= 7) cache.delete(cache.keys().next().value!);
    cache.set(id, entry);
    return entry;
  });
  pending.set(id, { stamp, done });
  try {
    return await done;
  } finally {
    if (pending.get(id)?.done === done) pending.delete(id);
  }
}
/** A sentence's place among the book's sentences, from 0 to 1, as the reader gives it to a place it saves. */
function progressionOf(book: { sections: ReaderBook["sections"] }, paragraphId: string) {
  const all = book.sections.flatMap((section) => section.paragraphs);
  return Math.max(0, all.findIndex((sentence) => sentence.id === paragraphId)) / Math.max(1, all.length - 1);
}
/**
 * The book, with the places saved in it carried over to its cut: what a route that answers or stores a place reads.
 * For a book cut by another rule (ADR 0026) the reading places and bookmarks saved in its standard cut are moved
 * to the sentence that holds them now, once: the edition is marked in the same transaction, so a second run finds
 * nothing to do. A moved reading place gets the next revision, so a device that still holds the old one is told of
 * the newer place.
 */
export async function bookWithPlaces(id: string, log?: Log) {
  const { book, recut } = await parsedBook(id);
  if (!recut) return { book, recut: null };
  const key = `reader-recut:${id}`;
  const places = sqlite.transaction(() => {
    if (sqlite.prepare("SELECT 1 FROM settings WHERE key=?").get(key)) return null;
    const moved = <T extends TextLocator>(locator: T): T | null => {
      const to = recut.get(locator.paragraphId);
      return to ? { ...locator, paragraphId: to.id, quote: to.text.slice(0, 300), progression: progressionOf(book, to.id) } : null;
    };
    let count = 0;
    for (const row of sqlite.prepare("SELECT user_id AS userId,data FROM user_reader_checkpoints WHERE edition_id=?").all(id) as { userId: number; data: string }[]) {
      const checkpoint = JSON.parse(row.data) as ReadingCheckpoint;
      const locator = moved(checkpoint.locator);
      if (!locator) continue;
      sqlite.prepare("UPDATE user_reader_checkpoints SET data=? WHERE edition_id=? AND user_id=?").run(JSON.stringify({ ...checkpoint, locator, revision: checkpoint.revision + 1 }), id, row.userId);
      count++;
    }
    for (const row of sqlite.prepare("SELECT user_id AS userId,id AS bookmark,locator FROM user_reader_bookmarks WHERE edition_id=?").all(id) as { userId: number; bookmark: string; locator: string }[]) {
      const locator = moved(JSON.parse(row.locator) as TextLocator);
      if (!locator) continue;
      sqlite.prepare("UPDATE user_reader_bookmarks SET locator=? WHERE edition_id=? AND user_id=? AND id=?").run(JSON.stringify(locator), id, row.userId, row.bookmark);
      count++;
    }
    sqlite.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run(key, JSON.stringify({ places: count, at: Date.now() }));
    return count;
  })();
  if (places !== null) log?.info({ edition: id, places }, "reader: the book is cut by another block rule; places saved in its standard cut were moved");
  return { book, recut };
}
/**
 * A place a device sends, as a place in the book's cut; null when it is in neither cut. In a book cut by another
 * rule (ADR 0026) a device that read on its stored copy still names sentences of the standard cut, and ids of the
 * two cuts overlap. The place's quote, the start of its sentence, tells them apart: a place whose sentence does not
 * start with its quote but whose standard-cut sentence does is moved to the sentence that holds it now.
 */
export function placeInCut<T extends TextLocator>(book: { sections: ReaderBook["sections"] }, recut: Recut | null, locator: T): T | null {
  const sentence = book.sections.flatMap((section) => section.paragraphs).find((paragraph) => paragraph.id === locator.paragraphId);
  if (!recut) return sentence ? locator : null;
  if (sentence && (!locator.quote || sentence.text.startsWith(locator.quote))) return locator;
  const old = recut.get(locator.paragraphId);
  if (!old || !locator.quote || !old.was.startsWith(locator.quote)) return null;
  return { ...locator, paragraphId: old.id, quote: old.text.slice(0, 300), progression: progressionOf(book, old.id) };
}
export function invalidateParsedBook(id: string) {
  cache.delete(id);
  pending.delete(id);
  hashes.delete(id);
}
export const locatorSchema = z.object({
  cfi: z.string().max(2500).optional(),
  section: z.number().int().min(0),
  paragraphId: z.string().regex(/^\d+:\d+$/),
  quote: z.string().max(500).optional(),
  progression: z.number().min(0).max(1),
});
export function readerCheckpoint(id: string, userId = 1): ReadingCheckpoint | null {
  const row = sqlite
    .prepare("SELECT data FROM user_reader_checkpoints WHERE edition_id=? AND user_id=?")
    .get(id, userId) as { data: string } | undefined;
  return row ? JSON.parse(row.data) : null;
}
/** How many reports of refused markup one user may send for one book in a minute. */
export const REFUSED_REPORTS_A_MINUTE = 6;
/** The reasons of a refused-markup report as they are logged: a reason may quote the book, so only printable characters. */
export const loggedReasons = (reasons: readonly string[]) => reasons.map((reason) => reason.replace(/[^\x20-\x7e]/g, "?"));
export function registerReader(app: FastifyInstance) {
  app.post("/api/reader/:id/link", async (req) => {
    const { id } = req.params as { id: string };
    const { workId } = z.object({ workId: z.string() }).parse(req.body);
    ebookRecord(id);
    if (!db.select().from(s.works).where(eq(s.works.id, workId)).get())
      throw new Error("This audiobook could not be found.");
    // Its pending ebook-set member in the work it leaves goes with the link change (#325); the work it joins gets
    // what it got on main: no member, and the auto-queue below.
    const left = sqlite.transaction(() => {
      db.update(s.ebookEditions)
        .set({ workId })
        .where(eq(s.ebookEditions.id, id))
        .run();
      // The book has a file now: when an account has it, every account that has not removed it gets it (#968).
      shareWork(workId);
      return removePendingMembersLeftBehind(id, workId);
    })();
    invalidateParsedBook(id);
    await ebookSetMembersRemoved(left);
    await autoQueueAlignmentsForWork(workId, { ebookId: id }, req.log);
    return { ok: true };
  });
  /** What this user saved in the edition: where they are and their bookmarks. */
  const savedState = (id: string, userId: number) => {
    const bookmarks = sqlite
      .prepare(
        "SELECT id,label,locator,created_at AS createdAt FROM user_reader_bookmarks WHERE edition_id=? AND user_id=? ORDER BY created_at",
      )
      .all(id, userId) as { id: string; label: string; locator: string; createdAt: number }[];
    return {
      checkpoint: readerCheckpoint(id, userId),
      bookmarks: bookmarks.map((bookmark) => ({
        ...bookmark,
        locator: JSON.parse(bookmark.locator),
      })),
    };
  };
  app.get("/api/reader/:id", async (req) => {
    const { id } = req.params as { id: string };
    const { book } = await bookWithPlaces(id, req.log);
    return { ...book, ...savedState(id, currentUserId(req)) };
  });
  // The reader of prepared text (ADR 0025) takes the book's text from the prepared parts, so it asks for what the
  // user saved without the sentences. The edition is checked and its saved places are carried over to its cut
  // (ADR 0026) exactly as the route above does, so a place answered here names a sentence of the prepared text.
  app.get("/api/reader/:id/state", async (req, reply) => {
    const { id } = req.params as { id: string };
    const cut = cache.has(id) || id.startsWith("set-consensus:") ? null :
      await (await import("./prepared-text-cache.ts")).preparedCut(id);
    if (!cut || (cut.recut && !sqlite.prepare("SELECT 1 FROM settings WHERE key=?").get(`reader-recut:${id}`)))
      await bookWithPlaces(id, req.log);
    const record = ebookRecord(id);
    const work = db.select().from(s.works).where(eq(s.works.id, record.workId)).get();
    reply.header("Cache-Control", "private, no-store");
    return { id, workId: record.workId, title: work?.title ?? "", author: work?.author ?? "", ...savedState(id, currentUserId(req)) };
  });
  // The reader of prepared text makes a part's nodes against an allow-list (src/prepared-html.ts) and leaves out what
  // is not on it. The server's own sanitiser should have left nothing to leave out, so each such part is reported
  // here once and logged: a miss in the sanitiser is seen, not papered over.
  // A limit of its own, for a user and a book: a hostile or broken book cannot fill the log through its readers.
  app.post(
    "/api/reader/:id/prepared-refused",
    { bodyLimit: 4096, config: { rateLimit: { max: REFUSED_REPORTS_A_MINUTE, timeWindow: "1 minute", keyGenerator: (request) => `refused:${sessionUser(request)?.id ?? request.ip}:${(request.params as { id: string }).id}` } } },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const input = z
      .object({ key: z.string().regex(/^[0-9a-f]{16}$/), part: z.number().int().min(0).max(99999), refused: z.array(z.string().min(1).max(80)).min(1).max(20) })
      .parse(req.body);
    ebookRecord(id);
    req.log.warn({ edition: id, key: input.key, part: input.part, refused: loggedReasons(input.refused) }, "prepared text: the reader refused markup the sanitiser let through");
    return reply.code(204).send();
    },
  );
  app.put("/api/reader/:id/progress", async (req, reply) => {
    const { id } = req.params as { id: string };
    const input = z
      .object({
        locator: locatorSchema,
        baseRevision: z.number().int().min(0),
        eventId: z.string().min(8).max(100),
        deviceId: z.string().min(4).max(100),
        updatedAt: z
          .number()
          .int()
          .min(0)
          .max(Date.now() + 300000),
        recordingId: z.string().max(150).optional(),
        origin: z.enum(["reading", "listening"]).default("reading"),
        resolve: z.boolean().optional(),
      })
      .parse(req.body);
    const { book, recut } = await bookWithPlaces(id, req.log);
    const locator = placeInCut(book, recut, input.locator);
    if (!locator)
      throw new Error(
        "This reading position does not belong to this EPUB edition.",
      );
    input.locator = locator;
    return sqlite.transaction(() => {
      const current = readerCheckpoint(id, currentUserId(req)),
        duplicate = sqlite
          .prepare(
            "SELECT event_id FROM user_reader_events WHERE event_id=? AND edition_id=? AND user_id=?",
          )
          .get(input.eventId, id, currentUserId(req));
      if (duplicate) return { checkpoint: current, duplicate: true };
      if (input.baseRevision !== (current?.revision || 0))
        return reply
          .code(409)
          .send({
            error:
              "This book has a newer position from another session. Choose which place to keep.",
            conflict: true,
            current,
            attempted: input,
          });
      const checkpoint: ReadingCheckpoint = {
        locator: input.locator,
        revision: (current?.revision || 0) + 1,
        eventId: input.eventId,
        deviceId: input.deviceId,
        updatedAt: Date.now(),
        origin: input.origin,
        ...(input.recordingId ? { recordingId: input.recordingId } : {}),
      };
      sqlite
        .prepare(
          "INSERT INTO user_reader_checkpoints(user_id,edition_id,data) VALUES(?,?,?) ON CONFLICT(user_id,edition_id) DO UPDATE SET data=excluded.data",
        )
        .run(currentUserId(req), id, JSON.stringify(checkpoint));
      sqlite
        .prepare("INSERT INTO user_reader_events(user_id,event_id,edition_id) VALUES(?,?,?)")
        .run(currentUserId(req), input.eventId, id);
      return { checkpoint };
    })();
  });
  app.post("/api/reader/:id/bookmarks", async (req) => {
    const { id } = req.params as { id: string };
    const input = z
      .object({
        id: z.string().min(8).max(100),
        label: z.string().min(1).max(200),
        locator: locatorSchema,
      })
      .parse(req.body);
    const { book, recut } = await bookWithPlaces(id, req.log);
    const locator = placeInCut(book, recut, input.locator);
    if (!locator) throw new Error("This bookmark does not belong to this edition.");
    input.locator = locator;
    sqlite
      .prepare(
        "INSERT INTO user_reader_bookmarks(user_id,id,edition_id,label,locator,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET label=excluded.label,locator=excluded.locator WHERE edition_id=excluded.edition_id",
      )
      .run(
        currentUserId(req),
        input.id,
        id,
        input.label,
        JSON.stringify(input.locator),
        Date.now(),
      );
    return input;
  });
  app.delete("/api/reader/:id/bookmarks/:bookmark", (req) => {
    const { id, bookmark } = req.params as { id: string; bookmark: string };
    sqlite
      .prepare("DELETE FROM user_reader_bookmarks WHERE edition_id=? AND id=? AND user_id=?")
      .run(id, bookmark, currentUserId(req));
    return { ok: true };
  });
}
