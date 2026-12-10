// The multi-user live check's placeholder rule (#617): it recognises a placeholder by the one rule (an audio edition
// whose recordings have no track, #483), never by the `hc-` prefix. A throwaway database read as the administrator
// and as a fresh user (the live check's QA user). By the one-library rule (#968) that user starts with every book
// that has a file: a book with an ebook only is in its library through its placeholder, which is no leak, and the
// check's second helper lists the books a fresh user does not start with.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";
// @ts-expect-error Plain JS module shared with scripts/verify-multi-user.mjs (no .d.ts)
import { assertNoLeakedPlaceholders, leakedPlaceholders, notStartedWith } from "../scripts/multi-user-placeholders.mjs";

const temp = tempDir("sonder-verify-mu-placeholders-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";

const OWNER = 1;
const QA = 2;
const TOKENS: Record<number, string> = { [OWNER]: "owner-token", [QA]: "qa-token" };
const T0 = Date.UTC(2026, 0, 1);

const { sqlite } = await import("../server/db.ts");
const { hashToken } = await import("../server/security.ts");
const run = (sql: string, ...args: unknown[]) => sqlite.prepare(sql).run(...args);
for (const [id, name, role] of [[OWNER, "admin", "admin"], [QA, "qa-user", "user"]] as const) {
  run("INSERT OR IGNORE INTO users(id,username,password_hash,role,created_at) VALUES(?,?,NULL,?,?)", id, name, role, T0);
  run("INSERT INTO sessions(token,expires_at,user_id) VALUES(?,?,?)", hashToken(TOKENS[id]), Date.now() + 86_400_000, id);
}
const work = (id: string, title: string) =>
  run("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,'An Author','About it.','Fiction',2001)", id, title);
// A book with tracks, in the administrator's library (also keeps the demo seed out).
work("w-audio", "With Audio");
run(
  "INSERT INTO audio_editions(id,work_id,cover,narrator,language,release_title,rating,source_label) VALUES('ed-audio','w-audio','/covers/real.jpg','A Narrator','en',NULL,4,'Test source')",
);
run("INSERT INTO recordings(id,edition_id) VALUES('rec-audio','ed-audio')");
run(
  "INSERT INTO tracks(id,recording_id,title,track_index,duration,source,source_type,chapters) VALUES('t-audio','rec-audio','Part 1',0,600,'https://audio.example/a.mp3','remote','[]')",
);
run("INSERT INTO user_library(user_id,book_id,status,added_at) VALUES(?,'ed-audio','unread',?)", OWNER, T0);
run("INSERT INTO user_settings(user_id,key,value) VALUES(?,'shelfEbooksJoined','1')", OWNER);

const { createApp } = await import("../server/app.ts");
const { ensurePlaceholder } = await import("../server/placeholder-edition.ts");
const app = await createApp({ background: { manual: true } });
after(async () => {
  await app.close();
  sqlite.close();
});

// A book without a file, added by the administrator: its placeholder's id has no `hc-` prefix (as an ebook-only
// book's, #555), and the book is his alone.
work("w-ebook-only", "Only An Ebook");
const placeholderId: string = ensurePlaceholder(sqlite, "w-ebook-only");
run("INSERT INTO user_library(user_id,book_id,status,added_at) VALUES(?,?,'unread',?)", OWNER, placeholderId, T0);

const books = async (userId: number) => {
  const response = await app.inject({ url: "/api/books", cookies: { sonder_session: TOKENS[userId] } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as { id: string; workId: string; title: string; inLibrary: boolean; status: string; tracks?: unknown[] }[];
};

test("the placeholder under test has no hc- prefix and is the administrator's", async () => {
  assert.ok(!placeholderId.startsWith("hc-"), placeholderId);
  const owner = await books(OWNER);
  assert.ok(owner.some((b) => b.id === placeholderId), "the administrator sees the placeholder");
});

test("a placeholder without the hc- prefix visible to the user fails the check; a book with tracks does not", async () => {
  // The administrator's listing stands in for a user's listing that leaks it.
  const leaking = await books(OWNER);
  assert.deepEqual(leakedPlaceholders(leaking).map((b: { id: string }) => b.id), [placeholderId]);
  assert.throws(() => assertNoLeakedPlaceholders(leaking), new RegExp(`Only An Ebook \\(${placeholderId}\\)`));
  // Only the book with tracks: nothing leaks.
  assert.doesNotThrow(() => assertNoLeakedPlaceholders(leaking.filter((b) => b.id === "ed-audio")));
  assert.deepEqual(leakedPlaceholders(leaking.filter((b) => b.id === "ed-audio")), []);
});

test("an hc- placeholder is caught by the same rule, not by its id", () => {
  const rows = [
    { id: "hc-42", title: "Hardcover", tracks: [] },
    { id: "hc-43", title: "Hardcover with audio", tracks: [{ id: "t" }] },
    { id: "some-later-id", title: "Later" },
  ];
  assert.deepEqual(leakedPlaceholders(rows).map((b: { id: string }) => b.id), ["hc-42", "some-later-id"]);
});

test("a fresh user's own listing passes: the server hides the administrator's placeholder from that user", async () => {
  const qa = await books(QA);
  assert.ok(qa.some((b) => b.id === "ed-audio"), "the user sees the book with tracks");
  assert.doesNotThrow(() => assertNoLeakedPlaceholders(qa));
  // The book with tracks is in its library, unread (#968).
  assert.deepEqual(notStartedWith(qa), []);
});

test("a book with an ebook only is in a fresh user's library through its placeholder: no leak, by the ebooks it lists (#968)", async () => {
  const { shareWork } = await import("../server/one-library.ts");
  work("w-shelf", "On The Shelf");
  run("INSERT INTO ebook_editions(id,work_id,format,source) VALUES('eb-shelf','w-shelf','epub','/books/shelf.epub')");
  shareWork("w-shelf");
  const qa = await books(QA);
  const shelf = qa.find((b) => b.workId === "w-shelf");
  assert.ok(shelf && !shelf.tracks?.length && shelf.inLibrary, "the user has the ebook-only book through its placeholder");
  const ebooks = await app.inject({ url: "/api/ebooks", cookies: { sonder_session: TOKENS[QA] } });
  const ebookWorks = (ebooks.json() as { workId: string }[]).map((b) => b.workId);
  assert.deepEqual(ebookWorks, ["w-shelf"]);
  assert.doesNotThrow(() => assertNoLeakedPlaceholders(qa, ebookWorks));
  assert.deepEqual(notStartedWith(qa), []);
  // Without the ebooks the same placeholder reads as someone else's.
  assert.throws(() => assertNoLeakedPlaceholders(qa), /Another account's placeholders are visible to a user: On The Shelf/);
  // The administrator's book without a file is still not the user's.
  assert.ok(!qa.some((b) => b.id === placeholderId));
});

test("a placeholder is the user's own only in its library and with an ebook", () => {
  const rows = [
    { id: "placeholder-a", workId: "w-a", title: "Ebook, in the library", inLibrary: true, tracks: [] },
    { id: "placeholder-b", workId: "w-b", title: "No ebook", inLibrary: true, tracks: [] },
    { id: "placeholder-c", workId: "w-c", title: "Ebook, not in the library", inLibrary: false, tracks: [] },
    { id: "ed-d", workId: "w-d", title: "Audio", inLibrary: true, tracks: [{ id: "t" }] },
  ];
  assert.deepEqual(leakedPlaceholders(rows, ["w-a", "w-c"]).map((b: { id: string }) => b.id), ["placeholder-b", "placeholder-c"]);
});

test("the books a fresh user does not start with: outside its library, with a shelf status, or with a place", () => {
  const rows = [
    { id: "ok", inLibrary: true, status: "unread", tracks: [{ id: "t" }] },
    { id: "ok-no-status", inLibrary: true, tracks: [{ id: "t" }] },
    { id: "outside", inLibrary: false, status: "unread", tracks: [{ id: "t" }] },
    { id: "finished", inLibrary: true, status: "finished", tracks: [{ id: "t" }] },
    { id: "placed", inLibrary: true, status: "unread", progress: { position: 5 }, tracks: [{ id: "t" }] },
  ];
  assert.deepEqual(notStartedWith(rows).map((b: { id: string }) => b.id), ["outside", "finished", "placed"]);
});
