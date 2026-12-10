// One library for every account (#968) on a database shaped like production's when the change is deployed: 17 books
// with a file, of which the administrator has 9 in his library (eight with a recording, one with an ebook only) and
// 8 are in no library at all (the sample books of the first start, stored with tracks); a second account with two
// books without a file and none of the 17; no removals anywhere. The one-time pass runs at the server's start, as it
// will: the administrator receives nothing, the second account the nine books an account has, and nobody a book that
// no account has. An account made afterwards starts the same way, an arrival for a book nobody has gives nothing out,
// and the live multi-user check's rule (`newAccountFaults`, scripts/multi-user-placeholders.mjs) finds no fault in
// what the two accounts then read. The preview query of the pull request is run before the pass and held to what
// the pass wrote.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Readable } from "node:stream";
import { tempDir } from "./temp-dir.ts";
// @ts-expect-error Plain JS module shared with scripts/verify-multi-user.mjs (no .d.ts)
import { assertNoLeakedPlaceholders, newAccountFaults } from "../scripts/multi-user-placeholders.mjs";
// @ts-expect-error Plain JS module shared with scripts/verify-multi-user.mjs (no .d.ts)
import { multiUserPlayable } from "../scripts/live-check-recording.mjs";

const temp = tempDir("sonder-one-library-production-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";

const ADMIN = 1;
const USER = 124;
const TOKENS: Record<number, string> = { [ADMIN]: "admin-token", [USER]: "user-token" };
const T0 = Date.UTC(2026, 0, 1);

const { sqlite } = await import("../server/db.ts");
const { hashToken } = await import("../server/security.ts");
const { ensurePlaceholder } = await import("../server/placeholder-edition.ts");
const run = (sql: string, ...args: unknown[]) => sqlite.prepare(sql).run(...args);
for (const [id, name, role] of [[ADMIN, "admin", "admin"], [USER, "second", "user"]] as const) {
  run("INSERT OR IGNORE INTO users(id,username,password_hash,role,created_at) VALUES(?,?,NULL,?,?)", id, name, role, T0);
  run("INSERT INTO sessions(token,expires_at,user_id) VALUES(?,?,?)", hashToken(TOKENS[id]), Date.now() + 86_400_000, id);
}
const work = (id: string, title: string) =>
  run("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,'An Author','About it.','Fiction',2001)", id, title);
/** A recording stored with one track, in no library. */
const audio = (workId: string, editionId: string) => {
  run("INSERT INTO audio_editions(id,work_id,cover,narrator,language,release_title,rating,source_label) VALUES(?,?,'','A Narrator','en',NULL,4,'Test source')", editionId, workId);
  run("INSERT INTO recordings(id,edition_id) VALUES(?,?)", `recording-${editionId}`, editionId);
  run(
    "INSERT INTO tracks(id,recording_id,title,track_index,duration,source,source_type,chapters) VALUES(?,?,'Part 1',0,3600,?,'remote','[]')",
    `${editionId}-0`,
    `recording-${editionId}`,
    `https://audio.example/${editionId}.mp3`,
  );
};
const ebook = (workId: string, id: string) => run("INSERT INTO ebook_editions(id,work_id,format,source) VALUES(?,?,'epub',?)", id, workId, `/books/${id}.epub`);
const has = (userId: number, editionId: string, status = "unread", addedAt = T0) =>
  run("INSERT INTO user_library(user_id,book_id,status,added_at) VALUES(?,?,?,?)", userId, editionId, status, addedAt);

// The eight sample books of the first start: stored with tracks, in no account's library, removed by nobody.
const SAMPLES = Array.from({ length: 8 }, (_, index) => `s${index + 1}`);
for (const id of SAMPLES) {
  work(`work-${id}`, `Sample ${id}`);
  audio(`work-${id}`, id);
}
// The administrator's eight audiobooks of one series. The first has an ebook too; the second has another recording
// stored beside the one he has, which no account has.
const SERIES = Array.from({ length: 8 }, (_, index) => index + 1);
for (const n of SERIES) {
  work(`w-series-${n}`, `Series Book ${n}`);
  audio(`w-series-${n}`, `ed-series-${n}`);
  has(ADMIN, `ed-series-${n}`, n < 3 ? "finished" : n === 3 ? "listening" : "unread", T0 + n * 1000);
}
ebook("w-series-1", "eb-series-1");
audio("w-series-2", "ed-series-2-stray");
run("INSERT INTO user_progress(user_id,recording_id,track_id,position,duration,updated_at) VALUES(?,?,?,?,?,?)", ADMIN, "recording-ed-series-3", "ed-series-3-0", 1200, 3600, T0);
// His ninth book with a file: an ebook only, in his library through its placeholder.
work("w-essay", "An Essay");
ebook("w-essay", "eb-essay");
const essay = ensurePlaceholder(sqlite, "w-essay");
has(ADMIN, essay, "unread", T0 + 20_000);
// Two books without a file on his shelf, and two on the second account's: eleven rows and two.
for (const [userId, ids] of [[ADMIN, ["w-wish-1", "w-wish-2"]], [USER, ["w-their-1", "w-their-2"]]] as const)
  for (const id of ids) {
    work(id, `Wanted ${id}`);
    has(userId, ensurePlaceholder(sqlite, id), "unread", T0 + 30_000);
    run("INSERT INTO user_want_to_read(user_id,work_id,source,added_at) VALUES(?,?,'manual',?)", userId, id, T0);
  }
// The shelf ebooks joined his library long ago (#555).
run("INSERT INTO user_settings(user_id,key,value) VALUES(?,'shelfEbooksJoined','1')", ADMIN);

const rows = (userId: number) =>
  sqlite.prepare("SELECT book_id AS bookId,status,added_at AS addedAt,shared FROM user_library WHERE user_id=? ORDER BY book_id").all(userId) as {
    bookId: string;
    status: string;
    addedAt: number;
    shared: number;
  }[];
const kept = (table: string) => JSON.stringify(sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
const count = (sql: string) => sqlite.prepare(sql).pluck().get() as number;

// The database as production has it: 17 books with a file, 9 of them the administrator's, 8 nobody's.
const WITH_FILE = `(EXISTS(SELECT 1 FROM audio_editions e JOIN recordings r ON r.edition_id=e.id JOIN tracks t ON t.recording_id=r.id WHERE e.work_id=w.id)
  OR EXISTS(SELECT 1 FROM ebook_editions b WHERE b.work_id=w.id AND b.id NOT LIKE 'set-consensus:%'))`;
const HELD_BY = (who: string) => `EXISTS(SELECT 1 FROM audio_editions e JOIN user_library l ON l.book_id=e.id WHERE e.work_id=w.id ${who})`;
assert.equal(count(`SELECT COUNT(*) FROM works w WHERE ${WITH_FILE}`), 17);
assert.equal(count(`SELECT COUNT(*) FROM works w WHERE ${WITH_FILE} AND ${HELD_BY(`AND l.user_id=${ADMIN}`)}`), 9);
assert.equal(count(`SELECT COUNT(*) FROM works w WHERE ${WITH_FILE} AND ${HELD_BY(`AND l.user_id=${USER}`)}`), 0);
assert.equal(count(`SELECT COUNT(*) FROM works w WHERE ${WITH_FILE} AND NOT ${HELD_BY("")}`), 8);
assert.equal(rows(ADMIN).length, 11);
assert.equal(rows(USER).length, 2);
assert.equal(count("SELECT COUNT(*) FROM user_hidden_library"), 0);

// The pull request's preview of what the pass will write: the recordings each account receives, then the books with an
// ebook only that it receives through the placeholder.
const PREVIEW = `
SELECT u.id AS account, w.title AS title, e.id AS edition
FROM users u JOIN audio_editions e JOIN works w ON w.id=e.work_id
WHERE EXISTS(SELECT 1 FROM recordings r JOIN tracks t ON t.recording_id=r.id WHERE r.edition_id=e.id)
  AND EXISTS(SELECT 1 FROM user_library l WHERE l.book_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM user_library l WHERE l.book_id=e.id AND l.user_id=u.id)
  AND NOT EXISTS(SELECT 1 FROM user_hidden_library h WHERE h.book_id=e.id AND h.user_id=u.id)
  AND (EXISTS(SELECT 1 FROM audio_editions o JOIN user_library l ON l.book_id=o.id AND l.user_id=u.id WHERE o.work_id=e.work_id)
    OR NOT EXISTS(SELECT 1 FROM audio_editions o JOIN user_hidden_library h ON h.book_id=o.id AND h.user_id=u.id WHERE o.work_id=e.work_id))
UNION ALL
SELECT u.id, w.title, '(its placeholder)'
FROM users u JOIN works w
WHERE EXISTS(SELECT 1 FROM ebook_editions b WHERE b.work_id=w.id AND b.id NOT LIKE 'set-consensus:%')
  AND EXISTS(SELECT 1 FROM audio_editions o JOIN user_library l ON l.book_id=o.id WHERE o.work_id=w.id)
  AND NOT EXISTS(SELECT 1 FROM audio_editions o JOIN user_library l ON l.book_id=o.id WHERE o.work_id=w.id
    AND EXISTS(SELECT 1 FROM recordings r JOIN tracks t ON t.recording_id=r.id WHERE r.edition_id=o.id))
  AND NOT EXISTS(SELECT 1 FROM audio_editions o JOIN user_library l ON l.book_id=o.id AND l.user_id=u.id WHERE o.work_id=w.id)
  AND NOT EXISTS(SELECT 1 FROM audio_editions o JOIN user_hidden_library h ON h.book_id=o.id AND h.user_id=u.id WHERE o.work_id=w.id)
ORDER BY 1,2`;
const preview = sqlite.prepare(PREVIEW).all() as { account: number; title: string; edition: string }[];

const before = {
  admin: rows(ADMIN),
  user: rows(USER),
  progress: kept("user_progress"),
  want: kept("user_want_to_read"),
  hidden: kept("user_hidden_library"),
  origin: kept("user_work_library_origin"),
};

const { createApp } = await import("../server/app.ts");
const { ONE_LIBRARY_MARKER, shareStoredWorksOnce, shareWork } = await import("../server/one-library.ts");
const { importEbook } = await import("../server/ebooks.ts");
// The first start with the change: the pass runs here.
const app = await createApp({ background: { manual: true } });
after(async () => {
  await app.close();
  sqlite.close();
});

type BookRow = { id: string; workId: string; title: string; inLibrary: boolean; status: string; progress?: unknown; recordingId: string; tracks: { id: string; duration: number }[] };
const read = async (cookie: string, url: string) => {
  const response = await app.inject({ url, cookies: { sonder_session: cookie } });
  assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
  return response.json();
};
const NINE = [...SERIES.map((n) => `ed-series-${n}`), essay].sort();
const NOBODYS = [...SAMPLES, "ed-series-2-stray"];
const held = (editionId: string) => count(`SELECT COUNT(*) FROM user_library WHERE book_id='${editionId}'`);

test("the one-time pass gives the administrator nothing and the second account the nine books an account has; a book nobody has stays out of every library", () => {
  const marker = JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key=?").pluck().get(ONE_LIBRARY_MARKER) as string) as { rows: number };
  assert.equal(marker.rows, 9);
  // The administrator's library is row for row what it was.
  assert.deepEqual(rows(ADMIN), before.admin);
  // The second account keeps its two books as they were and receives the nine: the eight recordings and the ebook
  // book through its placeholder, each unread and marked as the rule's.
  const theirs = rows(USER);
  for (const row of before.user) assert.deepEqual(theirs.find((entry) => entry.bookId === row.bookId), row);
  const received = theirs.filter((row) => !before.user.some((old) => old.bookId === row.bookId));
  assert.deepEqual(received.map((row) => row.bookId).sort(), NINE);
  assert.ok(received.every((row) => row.status === "unread" && row.shared === 1));
  // Each has the time the administrator's row has, so the library reads in the order the books came.
  for (const row of received) assert.equal(row.addedAt, before.admin.find((his) => his.bookId === row.bookId)!.addedAt);
  // No sample book and no stored recording that nobody has is in any library.
  for (const editionId of NOBODYS) assert.equal(held(editionId), 0, `${editionId} is in no library`);
  assert.equal(count("SELECT COUNT(*) FROM user_library"), 11 + 2 + 9);
  // Nothing else of an account changed: no place, no Want to read, no removal.
  assert.equal(kept("user_progress"), before.progress);
  assert.equal(kept("user_want_to_read"), before.want);
  assert.equal(kept("user_hidden_library"), before.hidden);
  // The library origin: the administrator's as it was; the second account's nine books are added on their own.
  assert.equal(JSON.stringify(sqlite.prepare("SELECT * FROM user_work_library_origin WHERE user_id=1 ORDER BY 1,2").all()), JSON.stringify(JSON.parse(before.origin).filter((row: { user_id: number }) => row.user_id === ADMIN)));
  assert.equal(count(`SELECT COUNT(*) FROM user_work_library_origin WHERE user_id=${USER} AND source='manual'`), 9);
  // Once.
  assert.equal(shareStoredWorksOnce(), null);
});

test("the pull request's preview query names exactly the rows the pass wrote", () => {
  assert.deepEqual([...new Set(preview.map((row) => row.account))], [USER], "the administrator receives no row");
  assert.equal(preview.length, 9);
  assert.deepEqual(
    preview.map((row) => row.edition).filter((edition) => edition !== "(its placeholder)").sort(),
    SERIES.map((n) => `ed-series-${n}`).sort(),
  );
  assert.deepEqual(preview.filter((row) => row.edition === "(its placeholder)").map((row) => row.title), ["An Essay"]);
  // Run again now, it names nothing: the pass left nothing to write.
  assert.deepEqual(sqlite.prepare(PREVIEW).all(), []);
});

test("an account made now starts with the nine and none of the eight; a file that arrives for a book nobody has gives nothing out", async () => {
  const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: TOKENS[ADMIN] }, payload: { username: "newcomer", password: "password1" } });
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().id as number;
  assert.deepEqual(rows(id).map((row) => row.bookId).sort(), NINE);
  assert.ok(rows(id).every((row) => row.status === "unread" && row.shared === 1));
  for (const editionId of NOBODYS) assert.equal(held(editionId), 0);
  // The books without a file stay with the accounts that added them.
  assert.equal(count(`SELECT COUNT(*) FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=${id} AND e.work_id LIKE 'w-wish-%' OR u.user_id=${id} AND e.work_id LIKE 'w-their-%'`), 0);

  // An arrival for a sample book: nobody has the book, so nobody receives it, whatever arrives.
  const total = count("SELECT COUNT(*) FROM user_library");
  assert.equal(shareWork("work-s1", Date.now(), "s1"), 0);
  audio("work-s1", "s1-second");
  assert.equal(shareWork("work-s1", Date.now(), "s1-second"), 0);
  await importEbook(Readable.from([Buffer.from("%PDF-1.4 a sample's ebook")]), "sample.pdf", "work-s2");
  assert.equal(count("SELECT COUNT(*) FROM user_library"), total);
  assert.equal(count("SELECT COUNT(*) FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE e.work_id IN ('work-s1','work-s2')"), 0);
  assert.deepEqual(rows(ADMIN), before.admin);
});

test("the live multi-user check finds no fault here: the sample books are not asked of its account and are no leak, and its own book is one the account has", async () => {
  // The check's account, made and signed in as the check does it.
  const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: TOKENS[ADMIN] }, payload: { username: "qa-check", password: "password1" } });
  assert.equal(created.statusCode, 200, created.body);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "qa-check", password: "password1" } });
  assert.equal(login.statusCode, 200, login.body);
  const qa = login.cookies[0].value;
  const adminBooks = (await read(TOKENS[ADMIN], "/api/books")) as BookRow[];
  const userBooks = (await read(qa, "/api/books")) as BookRow[];
  const ebookWorkIds = [...new Set(((await read(qa, "/api/ebooks")) as { workId: string }[]).map((entry) => entry.workId))];
  const reads = { adminBooks, adminWorks: await read(TOKENS[ADMIN], "/api/library"), userBooks, userWorks: await read(qa, "/api/library"), ebookWorkIds };
  // Every title with audio is listed to both, the sample books among them, in neither library.
  assert.deepEqual(userBooks.filter((book) => book.tracks.length).map((book) => book.id).sort(), adminBooks.filter((book) => book.tracks.length).map((book) => book.id).sort());
  for (const id of SAMPLES) {
    assert.equal(userBooks.find((book) => book.id === id)!.inLibrary, false);
    assert.equal(adminBooks.find((book) => book.id === id)!.inLibrary, false);
  }
  assert.doesNotThrow(() => assertNoLeakedPlaceholders(userBooks, ebookWorkIds));
  assert.deepEqual(newAccountFaults(reads), []);
  assert.deepEqual((reads.userWorks as { workId: string }[]).map((entry) => entry.workId).sort(), [...SERIES.map((n) => `w-series-${n}`), "w-essay"].sort());

  // The book the check writes its own progress on and adds again is one the account has: the add changes nothing,
  // for the administrator and for every other account.
  const { book } = multiUserPlayable(userBooks.filter((entry) => entry.inLibrary), adminBooks) as { book: BookRow };
  assert.match(book.id, /^ed-series-\d$/);
  const total = count("SELECT COUNT(*) FROM user_library");
  const wrote = await app.inject({ method: "POST", url: "/api/progress", cookies: { sonder_session: qa }, payload: { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 5, duration: book.tracks[0].duration, updatedAt: Date.now() } });
  assert.equal(wrote.statusCode, 200, wrote.body);
  const added = await app.inject({ method: "POST", url: "/api/library", cookies: { sonder_session: qa }, payload: { bookId: book.id } });
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(count("SELECT COUNT(*) FROM user_library"), total);
  assert.deepEqual(rows(ADMIN), before.admin);
  assert.equal(JSON.stringify(sqlite.prepare("SELECT * FROM user_progress WHERE user_id=1").all()), JSON.stringify(JSON.parse(before.progress).filter((row: { user_id: number }) => row.user_id === ADMIN)));
  // The account is removed at the end of the check: the libraries of the others are as they were.
  const removed = await app.inject({ method: "DELETE", url: `/api/users/${created.json().id}`, cookies: { sonder_session: TOKENS[ADMIN] } });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(rows(ADMIN), before.admin);
  for (const editionId of NOBODYS) assert.equal(held(editionId), 0);
});
