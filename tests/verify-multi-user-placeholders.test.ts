// The multi-user live check's placeholder rule (#617): it recognises a placeholder by the one rule (an audio edition
// whose recordings have no track, #483), never by the `hc-` prefix. A throwaway database read as the administrator
// and as a fresh user (the live check's QA user). By the one-library rule (#968) that user starts with every book
// with a file that an account has in its library: a book with an ebook only is there through its placeholder, which
// is no leak, and the check's second helper (`newAccountFaults`) says what breaks the rule from the two accounts'
// reads. A book on the server that nobody has is in no library, and is no fault.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";
// @ts-expect-error Plain JS module shared with scripts/verify-multi-user.mjs (no .d.ts)
import { assertNoLeakedPlaceholders, leakedPlaceholders, newAccountFaults } from "../scripts/multi-user-placeholders.mjs";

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
// A book with tracks that is on the server and in no library (as a sample book on production).
work("w-nobody", "Nobody's Audio");
run(
  "INSERT INTO audio_editions(id,work_id,cover,narrator,language,release_title,rating,source_label) VALUES('ed-nobody','w-nobody','','A Narrator','en',NULL,4,'Test source')",
);
run("INSERT INTO recordings(id,edition_id) VALUES('rec-nobody','ed-nobody')");
run(
  "INSERT INTO tracks(id,recording_id,title,track_index,duration,source,source_type,chapters) VALUES('t-nobody','rec-nobody','Part 1',0,600,'https://audio.example/n.mp3','remote','[]')",
);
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

type Row = { id: string; workId: string; title: string; inLibrary: boolean; status: string; progress?: unknown; tracks?: unknown[] };
const books = async (userId: number) => {
  const response = await app.inject({ url: "/api/books", cookies: { sonder_session: TOKENS[userId] } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as Row[];
};
const read = async (userId: number, url: string) => {
  const response = await app.inject({ url, cookies: { sonder_session: TOKENS[userId] } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
/** The reads the live check compares, as it makes them. */
const reads = async () => ({
  adminBooks: await books(OWNER),
  adminWorks: await read(OWNER, "/api/library"),
  userBooks: await books(QA),
  userWorks: await read(QA, "/api/library"),
  ebookWorkIds: [...new Set(((await read(QA, "/api/ebooks")) as { workId: string }[]).map((ebook) => ebook.workId))],
});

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
  // The book with tracks that the administrator has is in its library, unread (#968); the one nobody has is listed
  // to both, in neither library, and is no fault.
  assert.equal(qa.find((b) => b.id === "ed-audio")!.inLibrary, true);
  assert.equal(qa.find((b) => b.id === "ed-nobody")!.inLibrary, false);
  assert.equal((await books(OWNER)).find((b) => b.id === "ed-nobody")!.inLibrary, false);
  assert.deepEqual(newAccountFaults(await reads()), []);
});

test("a book with an ebook only is in a fresh user's library through its placeholder: no leak, by the ebooks it lists (#968)", async () => {
  const { shareWork } = await import("../server/one-library.ts");
  work("w-shelf", "On The Shelf");
  run("INSERT INTO ebook_editions(id,work_id,format,source) VALUES('eb-shelf','w-shelf','epub','/books/shelf.epub')");
  // Nobody has it yet: it is in no library, and that is no fault either.
  assert.equal(shareWork("w-shelf"), 0);
  assert.ok(!(await books(QA)).some((b) => b.workId === "w-shelf"));
  assert.deepEqual(newAccountFaults(await reads()), []);
  // The administrator adds it: every account has it.
  const added = await app.inject({ method: "PUT", url: "/api/works/w-shelf/library", cookies: { sonder_session: TOKENS[OWNER] } });
  assert.equal(added.statusCode, 200, added.body);
  const qa = await books(QA);
  const shelf = qa.find((b) => b.workId === "w-shelf");
  assert.ok(shelf && !shelf.tracks?.length && shelf.inLibrary, "the user has the ebook-only book through its placeholder");
  const ebooks = await app.inject({ url: "/api/ebooks", cookies: { sonder_session: TOKENS[QA] } });
  const ebookWorks = (ebooks.json() as { workId: string }[]).map((b) => b.workId);
  assert.deepEqual(ebookWorks, ["w-shelf"]);
  assert.doesNotThrow(() => assertNoLeakedPlaceholders(qa, ebookWorks));
  assert.deepEqual(newAccountFaults(await reads()), []);
  // Were the user without it, the check would say so: the administrator has a book with an ebook that it lacks.
  const without = await reads();
  assert.deepEqual(
    newAccountFaults({ ...without, userWorks: without.userWorks.filter((entry: { workId: string }) => entry.workId !== "w-shelf") }),
    ["A new account's library lacks books with an ebook that the administrator has: On The Shelf (w-shelf)"],
  );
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

test("what breaks the rule for a new account: a recording or an ebook book of the administrator's that it lacks, a place, a shelf status, a book without a file", () => {
  const track = [{ id: "t" }];
  const adminBooks = [
    { id: "ed-a", workId: "w-a", title: "Audio", inLibrary: true, tracks: track },
    { id: "ed-a2", workId: "w-a", title: "Audio", inLibrary: false, tracks: track },
    { id: "ed-sample", workId: "w-sample", title: "Sample", inLibrary: false, tracks: track },
    { id: "placeholder-e", workId: "w-e", title: "Ebook", inLibrary: true, tracks: [] },
    { id: "placeholder-s", workId: "w-s", title: "On a shelf", inLibrary: true, tracks: [] },
  ];
  const adminWorks = [
    { workId: "w-a", title: "Audio", recordings: [{}], ebooks: [] },
    { workId: "w-e", title: "Ebook", recordings: [], ebooks: [{}] },
    { workId: "w-s", title: "On a shelf", recordings: [], ebooks: [] },
  ];
  const userBooks = [
    { id: "ed-a", workId: "w-a", title: "Audio", inLibrary: true, status: "unread", tracks: track },
    { id: "ed-a2", workId: "w-a", title: "Audio", inLibrary: false, status: "unread", tracks: track },
    { id: "ed-sample", workId: "w-sample", title: "Sample", inLibrary: false, status: "unread", tracks: track },
    { id: "placeholder-e", workId: "w-e", title: "Ebook", inLibrary: true, status: "unread", tracks: [] },
  ];
  const userWorks: { workId: string; title: string; wantToRead?: boolean; chosenRecordingId?: string; recordings: { recordingId?: string; faults?: object; progress?: unknown }[]; ebooks: { place?: unknown }[] }[] = [
    { workId: "w-a", title: "Audio", recordings: [{ progress: null }], ebooks: [] },
    { workId: "w-e", title: "Ebook", recordings: [], ebooks: [{ place: null }] },
  ];
  const good = { adminBooks, adminWorks, userBooks, userWorks, ebookWorkIds: ["w-e"] };
  // The rule holds: the recording he does not have, the sample book nobody has and his book without a file are not
  // asked of the new account.
  assert.deepEqual(newAccountFaults(good), []);
  // A recording nobody asked of it may be in its library all the same (another account's).
  assert.deepEqual(newAccountFaults({ ...good, userBooks: userBooks.map((book) => (book.id === "ed-a2" ? { ...book, inLibrary: true } : book)) }), []);
  const faults = (change: Partial<typeof good>) => newAccountFaults({ ...good, ...change }) as string[];
  assert.deepEqual(faults({ userBooks: userBooks.map((book) => (book.id === "ed-a" ? { ...book, inLibrary: false } : book)) }), [
    "A new account's library lacks recordings the administrator has: Audio (ed-a)",
  ]);
  assert.deepEqual(faults({ userBooks: userBooks.filter((book) => book.id !== "ed-a") }), ["A new account's library lacks recordings the administrator has: Audio (ed-a)"]);
  assert.deepEqual(faults({ userWorks: userWorks.filter((entry) => entry.workId !== "w-e") }), [
    "A new account's library lacks books with an ebook that the administrator has: Ebook (w-e)",
  ]);
  assert.deepEqual(faults({ userBooks: userBooks.map((book) => (book.id === "ed-a" ? { ...book, status: "finished" } : book)) }), [
    "A new account's books are not unread and without a place: Audio (ed-a)",
  ]);
  assert.deepEqual(faults({ userBooks: userBooks.map((book) => (book.id === "ed-sample" ? { ...book, progress: { position: 5 } } : book)) }), [
    "A new account's books are not unread and without a place: Sample (ed-sample)",
  ]);
  assert.deepEqual(faults({ userWorks: [...userWorks, { workId: "w-s", title: "On a shelf", recordings: [], ebooks: [] }] }), [
    "A new account's library holds books without a file: On a shelf (w-s)",
  ]);
  assert.deepEqual(faults({ userWorks: userWorks.map((entry) => (entry.workId === "w-a" ? { ...entry, wantToRead: true } : entry)) }), [
    "A new account's library holds a place, a finished book or a Want to read that is not its own: Audio (w-a)",
  ]);
  assert.deepEqual(faults({ userWorks: userWorks.map((entry) => (entry.workId === "w-e" ? { ...entry, ebooks: [{ place: { sentence: 3 } }] } : entry)) }), [
    "A new account's library holds a place, a finished book or a Want to read that is not its own: Ebook (w-e)",
  ]);
  // A book of two recordings, the first marked faulty: it opens on the other one.
  const markedFaulty = { recordingId: "r-1", faults: { recording: { reason: "wrong-language" } }, progress: null };
  const plays = { recordingId: "r-2", faults: { original: { reason: "bad-audio" } }, progress: null };
  const two = (chosenRecordingId: string, recordings = [markedFaulty, plays]) => userWorks.map((entry) => (entry.workId === "w-a" ? { ...entry, chosenRecordingId, recordings } : entry));
  assert.deepEqual(faults({ userWorks: two("r-2") }), []);
  assert.deepEqual(faults({ userWorks: two("r-1") }), ["A new account's book opens on a recording marked faulty while it has one that is not: Audio (w-a)"]);
  // Each of its recordings is marked: none plays, and the first is the choice.
  assert.deepEqual(faults({ userWorks: two("r-1", [markedFaulty, { ...markedFaulty, recordingId: "r-3" }]) }), []);
});
