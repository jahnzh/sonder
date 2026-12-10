// A torrent the server already knows, asked for again (#966, review of PR #969): a finished audiobook download is
// never started again as an ebook one, Cancel never removes files a recording in the library plays from, and a
// download on its way for another account's book is not joined by an account with no part in it. The torrent client
// and Prowlarr are stubbed; nothing leaves the process.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-get-shared-torrent-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
process.env.TRANSMISSION_RPC_URL = "http://transmission.test/rpc";
delete process.env.TRANSMISSION_USERNAME;

const AUDIOBOOK = "c".repeat(40);
const rpc: { method: string; arguments: Record<string, unknown> }[] = [];
const removed = () => rpc.filter((entry) => entry.method === "torrent-remove").map((entry) => entry.arguments);
let downloadDir = "";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === "http://transmission.test/rpc") {
    const call = JSON.parse(String(init?.body)) as { method: string; arguments: Record<string, unknown> };
    rpc.push(call);
    const answer = (args: unknown) => json({ result: "success", arguments: args });
    if (call.method === "session-get") return answer({ version: "4.0", "download-dir": downloadDir, "incomplete-dir": downloadDir, "incomplete-dir-enabled": false });
    if (call.method === "port-test") return answer({ "port-is-open": true });
    if (call.method === "torrent-add") return answer({ "torrent-duplicate": { hashString: AUDIOBOOK, id: 1, name: "Story" } });
    if (call.method === "torrent-get") return answer({ torrents: [] });
    return answer({});
  }
  if (url.startsWith("http://prowlarr.test/api/v1/search"))
    return json([{ guid: "g1", indexerId: 1, indexer: "Idx", title: "Story A audiobook mp3", infoHash: AUDIOBOOK, protocol: "torrent", size: 10, categories: [{ id: 3030 }] }]);
  throw new Error(`Unexpected external request: ${url}`);
};

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { eq } = await import("drizzle-orm");
const { encrypt } = await import("../server/security.ts");
const { torrentDownloadDir } = await import("../server/storage.ts");
const { cancelAcquisition, playsFromTorrent, RELEASE_IS_AUDIOBOOK, RELEASE_TAKEN } = await import("../server/acquisitions.ts");
const { acquireForNewBook } = await import("../server/new-book.ts");
downloadDir = torrentDownloadDir;
const app = await createApp({ background: { manual: true } });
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
const listener = await account("listener");
const second = await account("second");
const call = (cookie: string, method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

// Prowlarr connected; TorBox not, so a download goes to the local client.
sqlite.prepare("INSERT INTO settings(key,value) VALUES('prowlarrUrl','http://prowlarr.test')").run();
sqlite.prepare("INSERT INTO settings(key,value) VALUES('prowlarr',?)").run(encrypt("prowlarr-key"));

const work = (id: string, title: string) => db.insert(s.works).values({ id, title, author: "Ada", description: "", genre: "", year: 2020 }).run();
/** A book only `userId` sees: its placeholder alone, in that account's library. */
function ownBook(id: string, title: string, userId: number) {
  work(id, title);
  db.insert(s.editions).values({ id: `placeholder-${id}`, workId: id, cover: "", narrator: "", rating: 0, sourceLabel: "" }).run();
  db.insert(s.userLibrary).values({ userId, bookId: `placeholder-${id}`, status: "unread", addedAt: 1 }).run();
}
/** A recording in the library whose one track plays from the torrent's folder. */
function recordingOf(hash: string, workId: string, editionId = `local-${hash}`) {
  db.insert(s.editions).values({ id: editionId, workId, cover: "", narrator: "", rating: 0, sourceLabel: "Your server · HDD" }).run();
  db.insert(s.recordings).values({ id: `recording-${editionId}`, editionId }).run();
  db.insert(s.tracks).values({ id: `${editionId}-0`, recordingId: `recording-${editionId}`, title: "01", index: 0, duration: 10, source: join(downloadDir, "Story/01.mp3"), sourceType: "local" }).run();
}
function download(id: string, hash: string, users: number[], fields: Partial<typeof s.acquisitions.$inferInsert> = {}) {
  db.insert(s.acquisitions)
    .values({ id, hash, magnet: `magnet:?xt=urn:btih:${hash}`, backend: "local", remoteId: hash, title: `Story ${id}`, author: "Ada", cover: "", workId: null, status: "downloading", progress: 0.4, error: null, bookId: null, createdAt: 1, updatedAt: 1, ...fields })
    .run();
  for (const userId of users) db.insert(s.userAcquisitions).values({ userId, acquisitionId: id }).run();
}
const job = (id: string) => db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get()!;
const usersOf = (id: string) => db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, id)).all().map((row) => row.userId).sort();

work("w-a", "Story A");
work("w-b", "Another Book");
recordingOf(AUDIOBOOK, "w-a");
db.insert(s.userLibrary).values({ userId: 1, bookId: `local-${AUDIOBOOK}`, status: "unread", addedAt: 1 }).run();
download("admins-book", AUDIOBOOK, [1], { title: "Story A", workId: "w-a", status: "ready", progress: 1, bookId: `local-${AUDIOBOOK}` });

test("a finished audiobook download is not started again as an ebook one: its record, its accounts and its files stay", async () => {
  const before = job("admins-book");
  // The audio release search names the release by its id; Get ebook is then asked for it, for another book.
  const search = await call(listener.cookie, "GET", "/api/discover/prowlarr/releases?q=story");
  assert.equal(search.statusCode, 200, search.body);
  const release = (search.json().results as { id: string; infoHash: string | null }[]).find((row) => row.infoHash === AUDIOBOOK)!;
  assert.ok(release, "the search names the release of the book on the server");
  const asEbook = { source: "prowlarr", md5: release.id.slice("prowlarr-".length), title: "x", authors: [], extension: "epub", language: null, size: null, year: null, coverUrl: null, url: "", workId: "w-b" };
  for (const cookie of [listener.cookie, admin]) {
    const got = await call(cookie, "POST", "/api/ebooks", asEbook);
    assert.equal(got.statusCode, 409, got.body);
    assert.equal(got.json().error, RELEASE_IS_AUDIOBOOK);
    assert.deepEqual(job("admins-book"), before);
    assert.deepEqual(usersOf("admins-book"), [1]);
  }
  // It is not the listener's download, so there is nothing of it to cancel; the administrator's is finished.
  assert.equal((await call(listener.cookie, "POST", "/api/acquisitions/admins-book/control", { action: "cancel" })).statusCode, 404);
  assert.equal((await call(admin, "POST", "/api/acquisitions/admins-book/control", { action: "cancel" })).statusCode, 409);
  assert.equal(job("admins-book").status, "ready");
  assert.deepEqual(removed(), []);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM tracks WHERE recording_id=?").get(`recording-local-${AUDIOBOOK}`) as { n: number }).n, 1);
});

test("Cancel never removes a torrent a recording in the library plays from", async () => {
  // A failed download whose torrent made a recording before (its own edition), one that is a pack's book, one whose
  // recording was moved to another edition, and one with no recording at all.
  const [own, pack, moved, none] = ["1", "2", "3", "4"].map((digit) => digit.repeat(40));
  recordingOf(own, "w-a");
  recordingOf(pack, "w-a", `local-${pack}-0123456789`);
  db.insert(s.editions).values({ id: "edition-moved", workId: "w-a", cover: "", narrator: "", rating: 0, sourceLabel: "" }).run();
  db.insert(s.recordings).values({ id: "recording-moved", editionId: "edition-moved" }).run();
  db.insert(s.tracks).values({ id: `local-${moved}-0`, recordingId: "recording-moved", title: "01", index: 0, duration: 10, source: join(downloadDir, "Moved/01.mp3"), sourceType: "local" }).run();
  for (const [id, hash] of [["own", own], ["pack", pack], ["moved", moved], ["none", none]] as const) download(`cancel-${id}`, hash, [listener.id], { workId: "w-b", status: "error" });
  assert.deepEqual([own, pack, moved, none].map((hash) => playsFromTorrent({ hash, bookId: null })), [true, true, true, false]);
  assert.equal(playsFromTorrent({ hash: none, bookId: `local-${own}` }), true, "the edition the download names");

  rpc.length = 0;
  for (const id of ["own", "pack", "moved"]) {
    const cancelled = await call(listener.cookie, "POST", `/api/acquisitions/cancel-${id}/control`, { action: "cancel" });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.deepEqual(cancelled.json(), { ok: true });
    // The download is cancelled, so the queue leaves it alone; its torrent and files stay.
    assert.equal(job(`cancel-${id}`).status, "cancelled");
  }
  assert.deepEqual(removed(), []);
  // The administrator's Cancel reads the same, and says nothing was removed.
  sqlite.prepare("UPDATE acquisitions SET status='error' WHERE id='cancel-own'").run();
  assert.deepEqual(await cancelAcquisition("cancel-own"), { ok: true, removed: false });
  assert.deepEqual(removed(), []);
  // A download no recording plays from is removed with its partial data, as before.
  assert.equal((await call(listener.cookie, "POST", "/api/acquisitions/cancel-none/control", { action: "cancel" })).statusCode, 200);
  assert.deepEqual(removed(), [{ ids: [none], "delete-local-data": true }]);
});

test("a download on its way for another account's book is not joined by an account with no part in it", async () => {
  ownBook("w-first", "The First's Secret Book", listener.id);
  ownBook("w-mine", "My Own Book", second.id);
  const hash = "a".repeat(40);
  const magnet = `magnet:?xt=urn:btih:${hash}`;
  download("first-running", hash, [listener.id], { title: "The First's Secret Book", workId: "w-first" });
  assert.equal((await call(second.cookie, "GET", "/api/works/w-first")).statusCode, 404, "the second account does not see the first's book");
  const before = job("first-running");
  const works = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM works").get() as { n: number }).n;
  const count = works();

  const got = await call(second.cookie, "POST", "/api/acquire", { magnet, workId: "w-mine" });
  assert.equal(got.statusCode, 409, got.body);
  assert.deepEqual(got.json(), { error: RELEASE_TAKEN });
  // The same for the release as a new book (the Get sheet without a book): no book is made.
  await assert.rejects(acquireForNewBook(magnet, { title: "A release" }, second.id), { message: RELEASE_TAKEN, statusCode: 409 });
  assert.equal(works(), count);
  assert.deepEqual(job("first-running"), before);
  assert.deepEqual(usersOf("first-running"), [listener.id]);
  const list = await call(second.cookie, "GET", "/api/acquisitions");
  assert.deepEqual((list.json() as { id: string }[]).filter((row) => row.id === "first-running"), []);
  assert.doesNotMatch(list.body, /Secret Book|w-first/);
  // Its own book is one to get still: "Not added".
  const mine = (await call(second.cookie, "GET", "/api/works/w-mine")).json() as { mediaState: { state: string } | null };
  assert.equal(mine.mediaState?.state ?? "missing", "missing");
  assert.equal((await call(second.cookie, "GET", "/api/library")).body.includes("Secret Book"), false);

  // The same book, or a book the account sees: joined, as before.
  const same = await call(listener.cookie, "POST", "/api/acquire", { magnet, workId: "w-first" });
  assert.equal(same.statusCode, 200, same.body);
  work("w-open", "A Book Everyone Sees");
  const open = "b".repeat(40);
  download("open-running", open, [listener.id], { title: "A Book Everyone Sees", workId: "w-open" });
  const joined = await call(second.cookie, "POST", "/api/acquire", { magnet: `magnet:?xt=urn:btih:${open}`, workId: "w-mine" });
  assert.equal(joined.statusCode, 200, joined.body);
  assert.equal(joined.json().id, "open-running");
  assert.deepEqual(usersOf("open-running"), [listener.id, second.id].sort());
  // The administrator reads every download, so he joins any.
  const his = await call(admin, "POST", "/api/acquire", { magnet, workId: "w-b" });
  assert.equal(his.statusCode, 200, his.body);
  assert.deepEqual(usersOf("first-running"), [1, listener.id].sort());
});
