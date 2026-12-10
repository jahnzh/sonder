// One library for every account (#968, spec #964 part C): a book with a file is in the library of every account
// that has not removed it. The rule at its three moments (a file arrives, an account is made, the one-time pass for
// what is stored), a removed book staying removed, a book without a file staying with the account that added it,
// each account's place and Want to read staying its own, a running download shown to every account that has the
// book, and Discover's "In your library". TorBox is a fixture: nothing is fetched from outside.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Readable } from "node:stream";
import { tempDir } from "./temp-dir.ts";
import type { LibraryWork, WorkResult } from "../src/types.ts";

const temp = tempDir("sonder-one-library-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.TRANSMISSION_RPC_URL;

/** The TorBox torrents whose files are there; any other is still on its way. */
const present = new Set<string>();
const fetched: string[] = [];
let nextTorrent = 500;
const original = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  fetched.push(url.pathname);
  if (url.hostname !== "api.torbox.app") throw new Error(`Unexpected external request: ${url}`);
  let data: unknown;
  if (url.pathname.endsWith("checkcached")) data = [{ hash: url.searchParams.get("hash") }];
  else if (url.pathname.endsWith("createtorrent")) data = { torrent_id: nextTorrent++ };
  else if (url.pathname.endsWith("mylist")) {
    const id = url.searchParams.get("id")!;
    data = { id: Number(id), name: `Torrent ${id}`, download_present: present.has(id), files: [{ id: 1, name: `T${id}/01 Chapter.mp3`, short_name: "01 Chapter.mp3", size: 10 }] };
  } else throw new Error(`Unexpected TorBox request: ${url}`);
  return Response.json({ success: true, data });
};

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { and, eq } = await import("drizzle-orm");
const { encrypt } = await import("../server/security.ts");
const { refreshAcquisition } = await import("../server/acquisitions.ts");
const { ONE_LIBRARY_MARKER, accountRemovedWork, shareStoredWorksOnce } = await import("../server/one-library.ts");
const { purgeEditionForTests } = await import("../server/series-removal.ts");
const { importEbook } = await import("../server/ebooks.ts");

const app = await createApp({ background: { manual: true } });
db.insert(s.settings).values({ key: "torbox", value: encrypt("one-library-key") }).run();

after(async () => {
  globalThis.fetch = original;
  await app.close();
  sqlite.close();
});

const login = async (username: string | undefined, password: string) => {
  const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
  assert.equal(response.statusCode, 200, response.body);
  return response.cookies[0].value;
};
const admin = await login(undefined, "admin-password");
const account = async (username: string) => {
  const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username, password: "password1" } });
  assert.equal(created.statusCode, 200, created.body);
  return { id: created.json().id as number, cookie: await login(username, "password1") };
};
const call = (cookie: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const ok = async (cookie: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
  const response = await call(cookie, method, url, payload);
  assert.equal(response.statusCode, 200, `${method} ${url}: ${response.body}`);
  return response;
};
const library = async (cookie: string) => (await ok(cookie, "GET", "/api/library")).json() as LibraryWork[];
const inLibrary = async (cookie: string, workId: string) => (await library(cookie)).find((work) => work.workId === workId);
const magnet = (letter: string) => `magnet:?xt=urn:btih:${letter.repeat(40)}`;
const jobs = () => db.select().from(s.acquisitions).all();
const job = (id: string) => db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get()!;
const usersOf = (id: string) => db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, id)).all().map((row) => row.userId).sort();
const rowsOf = (userId: number, workId: string) =>
  sqlite
    .prepare("SELECT u.book_id AS bookId,u.status,u.added_at AS addedAt,u.shared FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=? AND e.work_id=? ORDER BY e.rowid")
    .all(userId, workId) as { bookId: string; status: string; addedAt: number; shared: number }[];
const origin = (userId: number, workId: string) =>
  (sqlite.prepare("SELECT source FROM user_work_library_origin WHERE user_id=? AND work_id=?").get(userId, workId) as { source: string } | undefined)?.source;

/** A book on the server with nothing but its name. */
const work = (id: string, title: string) => db.insert(s.works).values({ id, title, author: "Ada Author", description: "", genre: "", year: 2020 }).run();
/** A recording with one track, written as a download writes it; in no library. */
function audio(workId: string, editionId: string) {
  sqlite.transaction(() => {
    db.insert(s.editions).values({ id: editionId, workId, cover: "", narrator: "N", rating: 0, sourceLabel: "Test" }).run();
    db.insert(s.recordings).values({ id: `recording-${editionId}`, editionId }).run();
    db.insert(s.tracks).values({ id: `${editionId}-0`, recordingId: `recording-${editionId}`, title: "One", index: 0, duration: 60, source: "https://example.test/one.mp3", sourceType: "remote" }).run();
  })();
}
/** A download on its way through TorBox, as its record is while its files are not there yet. */
function download(id: string, letter: string, users: number[], workId: string, fields: Partial<typeof s.acquisitions.$inferInsert> = {}) {
  db.insert(s.acquisitions)
    .values({
      id, hash: letter.repeat(40), magnet: `${magnet(letter)}&tr=https%3A%2F%2Ftracker.test%2Fannounce%2Fadmin-passkey`, backend: "torbox", remoteId: String(nextTorrent++),
      title: `Release ${letter}`, author: "Ada Author", cover: "", workId, language: null, narrator: null, seedPath: `/srv/torrents/${id}`,
      status: "downloading", progress: 0.4, error: null, bookId: null, createdAt: Date.now(), updatedAt: Date.now(), ...fields,
    })
    .run();
  for (const userId of users) db.insert(s.userAcquisitions).values({ userId, acquisitionId: id }).run();
}
/** The download's files are there: the queue's next look imports the book. */
async function finish(id: string) {
  present.add(job(id).remoteId!);
  await refreshAcquisition(id);
  assert.equal(job(id).status, "ready", job(id).error ?? "");
}
const pdf = () => Readable.from([Buffer.from("%PDF-1.4 a small book")]);

const SEEDED = ["alice", "sherlock", "pride", "frankenstein", "time", "meditations", "gatsby", "war"].map((id) => `work-${id}`);
// A book only the administrator added, with no file yet: his alone.
work("w-wanted", "A Book He Wants");
assert.equal((await call(admin, "PUT", "/api/works/w-wanted/library")).statusCode, 200);
// A book with an ebook only, on the server before the first account is made.
work("w-ebook", "An Ebook Only");
await importEbook(pdf(), "ebook-only.pdf", "w-ebook");

const listener = await account("listener");

test("an account that is made starts with every book that has a file, unread and with no place", async () => {
  const works = await library(listener.cookie);
  const ids = works.map((entry) => entry.workId);
  // Every sample book, the two the administrator does not have too, and the book with an ebook only.
  for (const workId of [...SEEDED, "w-ebook"]) assert.ok(ids.includes(workId), `${workId} is in the new account's library`);
  assert.equal(ids.includes("w-wanted"), false, "a book without a file stays with the account that added it");
  assert.equal((await call(listener.cookie, "GET", "/api/works/w-wanted")).statusCode, 404);
  for (const entry of works) {
    assert.equal(entry.inLibrary, true);
    assert.equal(entry.finished, false);
    assert.equal(entry.wantToRead, false);
    assert.ok(entry.recordings.every((recording) => recording.progress === null), `${entry.workId} has no place`);
  }
  assert.ok(works.find((entry) => entry.workId === "work-alice")!.recordings.length === 1);
  assert.deepEqual(works.find((entry) => entry.workId === "w-ebook")!.ebooks.map((ebook) => ebook.format), ["pdf"]);
  // The rows are the rule's (`shared`), unread, with the time the book is known since: the library reads in the order
  // the books came, as the administrator's does.
  const his = rowsOf(1, "work-alice")[0];
  assert.deepEqual(rowsOf(listener.id, "work-alice"), [{ bookId: "alice", status: "unread", addedAt: his.addedAt, shared: 1 }]);
  assert.equal(origin(listener.id, "work-alice"), "manual");
  // The administrator's library is as it was: the two sample books he does not have are not added to it.
  const hisIds = (await library(admin)).map((entry) => entry.workId);
  assert.equal(hisIds.includes("work-gatsby"), false);
  assert.equal(hisIds.includes("work-war"), false);
  // The older read by edition agrees.
  const books = (await ok(listener.cookie, "GET", "/api/books")).json() as { id: string; inLibrary: boolean; progress?: unknown }[];
  assert.equal(books.find((book) => book.id === "gatsby")?.inLibrary, true);
  assert.equal(books.filter((book) => book.progress).length, 0);
});

test("a book without a file stays with the account that added it until its first file arrives; then every account has it, unread, from that time", async () => {
  assert.equal(await inLibrary(listener.cookie, "w-wanted"), undefined);
  const before = Date.now();
  // The administrator gets a recording: the download is on its way, and the book is still his alone.
  const got = await ok(admin, "POST", "/api/acquire", { magnet: magnet("a"), workId: "w-wanted" });
  assert.equal(job(got.json().id).status, "preparing");
  assert.equal(await inLibrary(listener.cookie, "w-wanted"), undefined);
  await finish(got.json().id);
  const theirs = await inLibrary(listener.cookie, "w-wanted");
  assert.ok(theirs, "the book joined the other account's library when its file arrived");
  assert.equal(theirs.finished, false);
  assert.equal(theirs.recordings.length, 1);
  assert.equal(theirs.recordings[0].progress, null);
  assert.ok(theirs.addedAt! >= before, "its added time is the time the file arrived");
  const [row] = rowsOf(listener.id, "w-wanted");
  assert.deepEqual({ status: row.status, shared: row.shared }, { status: "unread", shared: 1 });
  // For the account that received it the book was added on its own: removing a series never offers it.
  assert.equal(origin(listener.id, "w-wanted"), "manual");
  // The administrator's own row is his act, and his placeholder row is gone as before.
  assert.deepEqual(rowsOf(1, "w-wanted").map((entry) => entry.shared), [0]);
  // A second recording of a book the account has joins it too, after the one it had: the recording it plays by
  // default stays the same.
  const chosen = theirs.chosenRecordingId;
  audio("w-wanted", "ed-wanted-2");
  const { shareWork } = await import("../server/one-library.ts");
  shareWork("w-wanted");
  const again = (await inLibrary(listener.cookie, "w-wanted"))!;
  assert.equal(again.recordings.length, 2);
  assert.equal(again.chosenRecordingId, chosen);
});

test("a file that arrives by another road is shared too: a TorBox import, an ebook", async () => {
  present.add("777");
  const imported = await ok(admin, "POST", "/api/torbox/import", { torrentId: 777 });
  assert.equal(imported.json().id, "torbox-777");
  assert.ok(await inLibrary(listener.cookie, "work-torbox-777"));
  assert.deepEqual(rowsOf(1, "work-torbox-777").map((row) => row.shared), [0]);
  assert.deepEqual(rowsOf(listener.id, "work-torbox-777").map((row) => row.shared), [1]);
  // An ebook for a book only the administrator had.
  work("w-ebook-later", "An Ebook Later");
  await ok(admin, "PUT", "/api/works/w-ebook-later/library");
  assert.equal(await inLibrary(listener.cookie, "w-ebook-later"), undefined);
  await importEbook(Readable.from([Buffer.from("%PDF-1.4 another small book")]), "later.pdf", "w-ebook-later");
  const theirs = await inLibrary(listener.cookie, "w-ebook-later");
  assert.ok(theirs);
  assert.equal(theirs.recordings.length, 0);
  assert.equal(theirs.ebooks.length, 1);
});

test("the one-time pass gives every account what is stored, once, and touches nothing an account has", async () => {
  // The database as an older build left it: a second account made before the rule, with one book it got itself.
  sqlite.prepare("INSERT INTO users(id,username,role,password_hash,created_at) VALUES(40,'before','user','x',?)").run(Date.now());
  work("w-theirs", "Their Own Book");
  audio("w-theirs", "ed-theirs");
  db.insert(s.userLibrary).values({ userId: 40, bookId: "ed-theirs", status: "listening", addedAt: 1000 }).run();
  sqlite.prepare("INSERT INTO user_progress(user_id,recording_id,track_id,position,duration,updated_at) VALUES(40,'recording-ed-theirs','ed-theirs-0',12,60,2000)").run();
  sqlite.prepare("INSERT INTO user_want_to_read(user_id,work_id,source,added_at) VALUES(40,'w-theirs','manual',3000)").run();
  // A book it removed, and a book nobody has in a library (an upload of long ago).
  db.insert(s.userHiddenLibrary).values({ userId: 40, bookId: "sherlock" }).run();
  work("w-nobody", "Nobody's Book");
  audio("w-nobody", "ed-nobody");
  // A book with no file that only the administrator has.
  work("w-shelf", "On His Shelf");
  await ok(admin, "PUT", "/api/works/w-shelf/library");
  // Its second recording, which the account that has the first never got.
  audio("w-theirs", "ed-theirs-2");
  sqlite.prepare("DELETE FROM user_library WHERE user_id=1 AND book_id IN ('ed-theirs','ed-theirs-2')").run();
  sqlite.prepare("DELETE FROM user_library WHERE user_id=? AND book_id IN ('ed-theirs','ed-theirs-2','ed-nobody')").run(listener.id);

  const kept = (table: string) => JSON.stringify(sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all());
  const before = { progress: kept("user_progress"), want: kept("user_want_to_read"), hidden: kept("user_hidden_library"), rows: sqlite.prepare("SELECT * FROM user_library ORDER BY 1,2").all() };
  sqlite.prepare("DELETE FROM settings WHERE key=?").run(ONE_LIBRARY_MARKER);
  const written = shareStoredWorksOnce();
  assert.ok(written && written > 0, "the pass wrote rows");
  // Nothing an account had is changed: its place, its Want to read, its hidden entries, and every row it had.
  assert.equal(kept("user_progress"), before.progress);
  assert.equal(kept("user_want_to_read"), before.want);
  assert.equal(kept("user_hidden_library"), before.hidden);
  const after = sqlite.prepare("SELECT * FROM user_library ORDER BY 1,2").all() as { user_id: number; book_id: string; shared: number }[];
  for (const row of before.rows) assert.deepEqual(after.find((entry) => entry.user_id === (row as { user_id: number }).user_id && entry.book_id === (row as { book_id: string }).book_id), row);
  assert.ok(after.filter((row) => !before.rows.some((old) => (old as { user_id: number }).user_id === row.user_id && (old as { book_id: string }).book_id === row.book_id)).every((row) => row.shared === 1), "every row the pass wrote is marked");

  // The account from before has every book with a file, but not the one it removed and not the one without a file.
  const theirs = sqlite.prepare("SELECT DISTINCT e.work_id FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=40").pluck().all() as string[];
  for (const workId of ["work-alice", "work-gatsby", "w-ebook", "w-nobody", "w-wanted", "w-theirs"]) assert.ok(theirs.includes(workId), `${workId} joined`);
  assert.equal(theirs.includes("work-sherlock"), false, "a removed book stays removed");
  assert.equal(theirs.includes("w-shelf"), false, "a book without a file stays with the account that added it");
  // A book it did not have gets the time the book is known since.
  assert.equal(rowsOf(40, "work-alice")[0].addedAt, rowsOf(1, "work-alice")[0].addedAt);
  // Its own book: its row, its status and its time are as they were, and the second recording joined after it.
  const own = rowsOf(40, "w-theirs");
  assert.deepEqual(own[0], { bookId: "ed-theirs", status: "listening", addedAt: 1000, shared: 0 });
  assert.deepEqual({ bookId: own[1].bookId, status: own[1].status, shared: own[1].shared }, { bookId: "ed-theirs-2", status: "unread", shared: 1 });
  assert.ok(own[1].addedAt > 1000);
  // The other accounts got the book the account from before had brought; the administrator did not get what he removed.
  assert.equal(rowsOf(1, "w-theirs").length, 2);
  assert.equal(rowsOf(listener.id, "w-nobody").length, 1);
  assert.equal(rowsOf(1, "work-gatsby").length, 0);
  // Once: a second start writes nothing.
  const rows = sqlite.prepare("SELECT COUNT(*) FROM user_library").pluck().get();
  assert.equal(shareStoredWorksOnce(), null);
  assert.equal(sqlite.prepare("SELECT COUNT(*) FROM user_library").pluck().get(), rows);
});

test("a book an account removed stays removed: for a file that arrives, for the pass, and for a download that finishes after the removal", async () => {
  work("w-removed", "A Book Removed");
  audio("w-removed", "ed-removed-1");
  const { shareWork } = await import("../server/one-library.ts");
  shareWork("w-removed");
  assert.ok(await inLibrary(listener.cookie, "w-removed"));
  await ok(listener.cookie, "DELETE", "/api/works/w-removed/library");
  assert.equal(accountRemovedWork(listener.id, "w-removed"), true);
  assert.equal(accountRemovedWork(1, "w-removed"), false);
  // Another recording arrives, by the administrator's download.
  download("removed-2", "c", [1], "w-removed");
  await finish("removed-2");
  assert.equal(rowsOf(1, "w-removed").length, 2);
  assert.equal(await inLibrary(listener.cookie, "w-removed"), undefined);
  // The pass, were it to run again, and an account made now.
  sqlite.prepare("DELETE FROM settings WHERE key=?").run(ONE_LIBRARY_MARKER);
  shareStoredWorksOnce();
  assert.equal(await inLibrary(listener.cookie, "w-removed"), undefined);
  const late = await account("late");
  assert.equal((await inLibrary(late.cookie, "w-removed"))!.recordings.length, 2);

  // A search started a download for the account (as a series search does); the account removed the book while it was
  // on its way; the download finishes. The book is not put back.
  download("removed-3", "d", [listener.id], "w-removed");
  await finish("removed-3");
  assert.equal(await inLibrary(listener.cookie, "w-removed"), undefined);
  assert.equal(rowsOf(listener.id, "w-removed").length, 0);
  // Its file is on the server all the same, and the accounts that have the book got the recording.
  assert.equal(rowsOf(1, "w-removed").length, 3);
  // Discover lists it for the account as a book on the server that is not in its library.
  const offered = ((await ok(listener.cookie, "GET", "/api/works")).json() as { works: WorkResult[] }).works;
  assert.deepEqual(offered.map((entry) => entry.workId), ["w-removed"]);

  // A Get by hand after the removal adds the book again: at once, with what is there, and with the recording it gets.
  const got = await ok(listener.cookie, "POST", "/api/acquire", { magnet: magnet("e"), workId: "w-removed" });
  assert.equal(accountRemovedWork(listener.id, "w-removed"), false);
  assert.equal((await inLibrary(listener.cookie, "w-removed"))!.recordings.length, 3);
  await finish(got.json().id);
  assert.equal((await inLibrary(listener.cookie, "w-removed"))!.recordings.length, 4);
  assert.deepEqual((await ok(listener.cookie, "GET", "/api/works")).json().works, []);
});

test("each account's place, shelf status and Want to read are its own", async () => {
  // The listener listens to a book both have, finishes another and puts a third on Want to read.
  await ok(listener.cookie, "POST", "/api/progress", { recordingId: "recording-alice", trackId: "alice-0", position: 42, duration: 100, updatedAt: Date.now() });
  await ok(listener.cookie, "PATCH", "/api/library/pride", { status: "finished" });
  await ok(listener.cookie, "PUT", "/api/works/work-time/want-to-read");
  // The administrator has his own place in the same recording.
  await ok(admin, "POST", "/api/progress", { recordingId: "recording-alice", trackId: "alice-0", position: 7, duration: 100, updatedAt: Date.now() });
  await ok(admin, "PUT", "/api/works/work-frankenstein/want-to-read");

  const theirs = await library(listener.cookie);
  const his = await library(admin);
  const of = (works: LibraryWork[], workId: string) => works.find((entry) => entry.workId === workId)!;
  assert.equal(of(theirs, "work-alice").recordings[0].progress?.position, 42);
  assert.equal(of(his, "work-alice").recordings[0].progress?.position, 7);
  assert.equal(of(theirs, "work-pride").finished, true);
  assert.equal(of(his, "work-pride").finished, false);
  assert.equal(of(theirs, "work-time").wantToRead, true);
  assert.equal(of(his, "work-time").wantToRead, false);
  assert.equal(of(theirs, "work-frankenstein").wantToRead, false);
  assert.equal(of(his, "work-frankenstein").wantToRead, true);
  // An account made now starts with none of it.
  const fresh = await account("fresh");
  const theirsNow = await library(fresh.cookie);
  assert.equal(of(theirsNow, "work-alice").recordings[0].progress, null);
  assert.equal(of(theirsNow, "work-pride").finished, false);
  assert.equal(of(theirsNow, "work-time").wantToRead, false);
  assert.equal(of(theirsNow, "work-frankenstein").wantToRead, false);
});

test("a download on its way shows to every account that has the book; Cancel and Retry stay with the one that started it, and Get joins it", async () => {
  // A book with an ebook only is in both libraries; the administrator's audiobook download is on its way.
  download("shared-run", "f", [1], "w-ebook");
  const theirs = (await ok(listener.cookie, "GET", "/api/works/w-ebook")).json() as LibraryWork;
  assert.equal(theirs.mediaState?.state, "queued");
  assert.deepEqual(theirs.mediaState?.acquisition, { id: "shared-run", status: "downloading", progress: 0.4, error: null, shared: true });
  assert.equal((await inLibrary(listener.cookie, "w-ebook"))!.mediaState?.state, "queued", "the Library's tile reads it too");
  // Nothing of the torrent itself is in what the account reads.
  assert.doesNotMatch(JSON.stringify(theirs), /passkey|ffff|srv\/torrents|magnet/);
  // The administrator's own read: his download, not marked as another's.
  const his = (await ok(admin, "GET", "/api/works/w-ebook")).json() as LibraryWork;
  assert.deepEqual(his.mediaState?.acquisition, { id: "shared-run", status: "downloading", progress: 0.4, error: null });
  // An account that does not have the book learns nothing of the download: the book is the administrator's alone.
  work("w-private", "His Alone");
  await ok(admin, "PUT", "/api/works/w-private/library");
  download("private-run", "9", [1], "w-private");
  assert.equal((await call(listener.cookie, "GET", "/api/works/w-private")).statusCode, 404);
  // The list of downloads stays an account's own.
  const listed = ((await ok(listener.cookie, "GET", "/api/acquisitions")).json() as { id: string }[]).map((entry) => entry.id);
  assert.equal(listed.includes("shared-run"), false);
  assert.ok(listed.includes("removed-3"), "its own download is listed");

  // Cancel and Retry are refused to the account that did not start it, as for a download it knows nothing of.
  for (const action of ["cancel", "retry"]) {
    const refused = await call(listener.cookie, "POST", "/api/acquisitions/shared-run/control", { action });
    assert.equal(refused.statusCode, 404, refused.body);
    assert.equal(refused.json().error, "This download could not be found.");
  }
  assert.equal(job("shared-run").status, "downloading");
  assert.deepEqual(usersOf("shared-run"), [1]);

  // Get on the book joins the download: no second one starts, whatever release was chosen.
  const count = jobs().length;
  fetched.length = 0;
  const joined = await ok(listener.cookie, "POST", "/api/acquire", { magnet: magnet("8"), workId: "w-ebook" });
  assert.equal(joined.json().id, "shared-run");
  assert.equal("magnet" in joined.json(), false);
  assert.equal(jobs().length, count);
  assert.deepEqual(fetched, []);
  assert.deepEqual(usersOf("shared-run"), [1, listener.id].sort());
  // It is one of the account's downloads now: no longer marked as another's.
  assert.deepEqual(((await ok(listener.cookie, "GET", "/api/works/w-ebook")).json() as LibraryWork).mediaState?.acquisition, { id: "shared-run", status: "downloading", progress: 0.4, error: null });
  // Its Cancel leaves the download, which goes on for the administrator; the book still shows it on its way.
  await ok(listener.cookie, "POST", "/api/acquisitions/shared-run/control", { action: "cancel" });
  assert.equal(job("shared-run").status, "downloading");
  assert.deepEqual(usersOf("shared-run"), [1]);
  assert.equal(((await ok(listener.cookie, "GET", "/api/works/w-ebook")).json() as LibraryWork).mediaState?.acquisition?.shared, true);

  // When it finishes, the recording is in both libraries and nothing is on its way.
  await finish("shared-run");
  const done = (await ok(listener.cookie, "GET", "/api/works/w-ebook")).json() as LibraryWork;
  assert.equal(done.recordings.length, 1);
  assert.notEqual(done.mediaState?.state, "queued");
  // A download that failed is its starter's to retry: the other account reads the book as it is without it.
  download("shared-failed", "7", [1], "w-ebook-later", { status: "error", error: "The torrent client said /srv/torrents is full." });
  const failed = (await ok(listener.cookie, "GET", "/api/works/w-ebook-later")).json() as LibraryWork;
  assert.equal(failed.mediaState, null);
  assert.equal(((await ok(admin, "GET", "/api/works/w-ebook-later")).json() as LibraryWork).mediaState?.state, "failed");
  assert.equal((await call(listener.cookie, "POST", "/api/acquisitions/shared-failed/control", { action: "retry" })).statusCode, 404);
});

test("Discover says In your library by the same rule", async () => {
  const search = async (cookie: string, q: string) => ((await ok(cookie, "GET", `/api/works?q=${encodeURIComponent(q)}`)).json() as { works: WorkResult[] }).works;
  // A book the administrator brought is in the other account's library: Discover says so.
  assert.deepEqual((await search(listener.cookie, "A Book He Wants")).map((entry) => [entry.workId, entry.inLibrary]), [["w-wanted", true]]);
  // The sample book the administrator does not have is in the other account's library, and not in his.
  assert.equal((await search(listener.cookie, "Gatsby"))[0].inLibrary, true);
  assert.equal((await search(admin, "Gatsby"))[0].inLibrary, false);
  // Before a search, Discover lists the books on the server that are not in the library: the ones the account removed.
  const offered = async (cookie: string) => ((await ok(cookie, "GET", "/api/works")).json() as { works: WorkResult[] }).works.map((entry) => entry.workId).sort();
  assert.deepEqual(await offered(admin), ["work-gatsby", "work-war"]);
  assert.deepEqual(await offered(listener.cookie), []);
  await ok(listener.cookie, "DELETE", "/api/works/work-war/library");
  assert.deepEqual(await offered(listener.cookie), ["work-war"]);
  assert.equal((await search(listener.cookie, "The Art of War"))[0].inLibrary, false);
  // Added again from there, it is in the library again, by the account's own act.
  await ok(listener.cookie, "PUT", "/api/works/work-war/library");
  assert.deepEqual(await offered(listener.cookie), []);
  assert.deepEqual(rowsOf(listener.id, "work-war").map((row) => row.shared), [0]);
});

test("the administrator removes a book's files whoever received it; a book that still has a file stays in every library", async () => {
  // A recording every account received and nobody listened to, of a book with an ebook too.
  work("w-files", "Files To Remove");
  await importEbook(Readable.from([Buffer.from("%PDF-1.4 a third small book")]), "files.pdf", "w-files");
  audio("w-files", "ed-files");
  const { shareWork } = await import("../server/one-library.ts");
  shareWork("w-files");
  assert.deepEqual(rowsOf(listener.id, "w-files").map((row) => [row.bookId, row.shared]), [["ed-files", 1]]);
  // The removal's own check: a row the rule wrote does not keep the release.
  assert.equal(sqlite.prepare("SELECT COUNT(*) FROM user_library WHERE book_id='ed-files' AND user_id<>1 AND shared=0").pluck().get(), 0);
  purgeEditionForTests("ed-files");
  // The ebook is still there: the book stays in the library, through its placeholder.
  const theirs = (await inLibrary(listener.cookie, "w-files"))!;
  assert.equal(theirs.recordings.length, 0);
  assert.equal(theirs.ebooks.length, 1);
  // A book whose only file goes leaves the libraries that only received it, and stays where it was put on Want to read.
  work("w-gone", "Gone With Its Files");
  audio("w-gone", "ed-gone");
  shareWork("w-gone");
  const reader = await account("reader");
  await ok(reader.cookie, "PUT", "/api/works/w-gone/want-to-read");
  purgeEditionForTests("ed-gone");
  assert.equal(await inLibrary(listener.cookie, "w-gone"), undefined);
  assert.equal(origin(listener.id, "w-gone"), undefined);
  const kept = (await inLibrary(reader.cookie, "w-gone"))!;
  assert.equal(kept.wantToRead, true);
  assert.equal(kept.recordings.length, 0);
});
