// Every account may Get (#966, spec #964 part B): an account that is not the administrator gets a recording, reads,
// retries and cancels the downloads that are its own, and previews its own previews. Nothing it does reads, replaces
// or stops another account's download, and a book it does not see is no book to it. What stays the administrator's
// is pinned by `FORBIDDEN` (tests/users.test.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-users-get-media-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.TRANSMISSION_RPC_URL;

const fetched: string[] = [];
const original = globalThis.fetch;
globalThis.fetch = async (input) => {
  fetched.push(String(input));
  throw new Error(`Unexpected external request: ${String(input)}`);
};

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { eq } = await import("drizzle-orm");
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
const call = (cookie: string, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

const work = (id: string, title: string) => db.insert(s.works).values({ id, title, author: "Ada", description: "", genre: "", year: 2020 }).run();
const SECRET = "tracker.test%2Fannounce%2Fadmin-passkey";
function download(id: string, letter: string, users: number[], fields: Partial<typeof s.acquisitions.$inferInsert> = {}) {
  db.insert(s.acquisitions)
    .values({
      id,
      hash: letter.repeat(40),
      magnet: `magnet:?xt=urn:btih:${letter.repeat(40)}&tr=https%3A%2F%2F${SECRET}`,
      backend: "local",
      remoteId: `client-${letter}`,
      title: `Story ${letter}`,
      author: "Ada",
      cover: "",
      workId: null,
      language: null,
      narrator: null,
      seedPath: `/srv/torrents/${id}`,
      status: "downloading",
      progress: 0.4,
      error: null,
      bookId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...fields,
    })
    .run();
  for (const userId of users) db.insert(s.userAcquisitions).values({ userId, acquisitionId: id }).run();
}
const job = (id: string) => db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get();
const usersOf = (id: string) => db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, id)).all().map((row) => row.userId).sort();

work("w-auth", "Auth Story");
download("admin-download", "a", [1], { workId: "w-auth", title: "Auth Story" });
// A book only the administrator sees: his placeholder alone.
work("w-owners", "The Owner's Own");
db.insert(s.editions).values({ id: "placeholder-w-owners", workId: "w-owners", cover: "", narrator: "", rating: 0, sourceLabel: "" }).run();
db.insert(s.userLibrary).values({ userId: 1, bookId: "placeholder-w-owners", status: "unread", addedAt: 1 }).run();

test("an account's Get is its own: it replaces, names and stops nothing of another account's download", async () => {
  const magnet = `magnet:?xt=urn:btih:${"b".repeat(40)}`;
  // Paste a magnet link for the book the administrator is getting, asking to replace the download on its way. The
  // account has none on its way, so nothing is replaced. (No torrent client is set up here, so its own Get fails.)
  const got = await call(listener.cookie, "POST", "/api/acquire", { magnet, workId: "w-auth", replaceActive: true });
  assert.equal(got.statusCode, 400, got.body);
  // The refusal is the plain line; the record keeps the administrator's words for his Activity.
  assert.deepEqual(got.json().error, "Your server cannot download right now.");
  assert.doesNotMatch(got.body, /setup script|docker|container/);
  assert.match(db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, "b".repeat(40))).get()!.error ?? "", /Local torrents are not configured/);
  assert.doesNotMatch(got.body, /admin-download|aaaa|passkey/);
  assert.equal(job("admin-download")?.status, "downloading");
  assert.deepEqual(usersOf("admin-download"), [1]);
  const own = db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, "b".repeat(40))).get()!;
  assert.equal(own.status, "error");
  assert.deepEqual(usersOf(own.id), [listener.id]);
  // The release adds answer as they answer the administrator for a release no search found: no refusal by role.
  for (const [url, payload] of [
    ["/api/discover/abb/add", { slug: "some-release", workId: "w-auth", replaceActive: true }],
    ["/api/discover/prowlarr/add", { id: `prowlarr-${"0".repeat(32)}`, workId: "w-auth", replaceActive: true }],
  ] as const) {
    const theirs = await call(listener.cookie, "POST", url, payload);
    const his = await call(admin, "POST", url, payload);
    assert.equal(theirs.statusCode, his.statusCode, `${url}: ${theirs.body}`);
    assert.notEqual(theirs.statusCode, 403, url);
    assert.doesNotMatch(theirs.body, /admin-download|aaaa|passkey/);
  }
  assert.equal(job("admin-download")?.status, "downloading");
  // The older address of a magnet link is one of TorBox's own routes: the administrator's.
  assert.equal((await call(listener.cookie, "POST", "/api/torbox/magnet", { magnet, workId: "w-auth" })).statusCode, 403);
  // The torrent client's health, as the sheet reads it.
  const health = await call(listener.cookie, "GET", "/api/torrents/health?fresh=1");
  assert.equal(health.statusCode, 200, health.body);
  assert.equal(health.json().status, "unconfigured");
});

test("an account that is not the administrator reads plain lines, not the server's insides", async () => {
  const { accountTorrentHealth, SERVER_CANNOT_DOWNLOAD } = await import("../server/torrent-health.ts");
  const { searchErrorFor, seriesWorkAcquisitions, SERIES_SOURCE_UNREACHED } = await import("../server/series-acquisition.ts");
  // The torrent client's health: no command, no container, no version; the administrator's as it is.
  const theirs = (await call(listener.cookie, "GET", "/api/torrents/health")).json();
  assert.equal(theirs.message, SERVER_CANNOT_DOWNLOAD);
  assert.match((await call(admin, "GET", "/api/torrents/health")).json().message, /setup script on your server/);
  const down = { status: "unreachable", session: false, network: "unknown", version: "4.0.6 (38c164933e)", checkedAt: 1,
    message: "The local torrent client cannot be reached. On the server, run: docker restart sonder-torrents" } as const;
  assert.deepEqual(accountTorrentHealth(down), { ...down, version: null, message: SERVER_CANNOT_DOWNLOAD });
  const ready = { ...down, status: "ok", session: true, network: "ok", message: "Local torrents are ready." } as const;
  assert.deepEqual(accountTorrentHealth(ready), { ...ready, version: null });
  // A failed add by the administrator answers as before.
  const his = await call(admin, "POST", "/api/acquire", { magnet: `magnet:?xt=urn:btih:${"5".repeat(40)}`, workId: "w-auth" });
  assert.match(his.body, /Local torrents are not configured\. Run the local torrent setup script/);
  const failed = db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, "5".repeat(40))).get()!;
  db.delete(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, failed.id)).run();
  db.delete(s.acquisitions).where(eq(s.acquisitions.id, failed.id)).run();
  // A series search's stored error: a source's or the client's own words stay the administrator's.
  const raw = "request to http://127.0.0.1:9696/api/v1/search failed, reason: connect ECONNREFUSED 127.0.0.1:9696";
  assert.equal(searchErrorFor(1, raw), raw);
  assert.equal(searchErrorFor(listener.id, raw), SERIES_SOURCE_UNREACHED);
  assert.equal(searchErrorFor(listener.id, down.message), null);
  assert.equal(searchErrorFor(listener.id, "Library Genesis is limiting requests."), "Library Genesis is limiting requests.");
  assert.equal(searchErrorFor(listener.id, "http://127.0.0.1:9696 is limiting requests."), SERIES_SOURCE_UNREACHED);
  assert.equal(searchErrorFor(listener.id, null), null);
  // As the Series page reads the search of a book.
  const search = (userId: number) => ({ id: `search-${userId}`, userId, seriesId: "series-plain", bookId: "book-plain", workId: "w-auth", kind: "audio", status: "failed", error: raw, updatedAt: 1 });
  sqlite.prepare("INSERT INTO series_catalogue(id,name) VALUES('series-plain','Plain')").run();
  db.insert(s.seriesAcquisitionJobs).values([search(1), search(listener.id)]).run();
  assert.deepEqual(seriesWorkAcquisitions(listener.id, "series-plain", "book-plain", "w-auth", false).audio, { kind: "audio", status: "failed", error: SERIES_SOURCE_UNREACHED, skipReason: null });
  assert.equal(seriesWorkAcquisitions(1, "series-plain", "book-plain", "w-auth", false).audio?.error, raw);
});

test("Get adds nothing to a book the account does not see", async () => {
  const before = db.select().from(s.acquisitions).all().length;
  const magnet = `magnet:?xt=urn:btih:${"d".repeat(40)}`;
  for (const [url, payload] of [
    ["/api/acquire", { magnet, workId: "w-owners" }],
    ["/api/discover/abb/add", { slug: "some-release", workId: "w-owners" }],
    ["/api/discover/prowlarr/add", { id: `prowlarr-${"0".repeat(32)}`, workId: "w-owners" }],
    ["/api/discover/mam/add", { id: "mam-17", workId: "w-owners" }],
    ["/api/ebooks", { source: "libgen", md5: "0".repeat(32), title: "T", authors: [], extension: "epub", language: null, size: null, year: null, coverUrl: null, url: "https://libgen.li/x", workId: "w-owners" }],
    ["/api/works/w-owners/ebook-set/fetch", {}],
    ["/api/works/w-owners/packs/describe", { titles: ["A pack"] }],
  ] as const) {
    fetched.length = 0;
    const refused = await call(listener.cookie, "POST", url, payload);
    // MyAnonamouse is not connected here: its add says so before it reads the book.
    if (url === "/api/discover/mam/add") assert.equal(refused.statusCode, 409, refused.body);
    else {
      assert.equal(refused.statusCode, 400, `${url}: ${refused.body}`);
      assert.match(refused.body, /The selected book could not be found/, url);
    }
    assert.deepEqual(fetched, [], url);
  }
  assert.equal(db.select().from(s.acquisitions).all().length, before);
  assert.deepEqual(sqlite.prepare("SELECT id FROM audio_editions WHERE work_id='w-owners'").pluck().all(), ["placeholder-w-owners"]);
  // A book it sees: the pack question is answered (it has no saved series, so no pack).
  const seen = await call(listener.cookie, "POST", "/api/works/w-auth/packs/describe", { titles: ["A pack"] });
  assert.equal(seen.statusCode, 200, seen.body);
  assert.deepEqual(seen.json(), { packs: {} });
});

test("GET /api/acquisitions and its control: an account's own downloads only; the administrator's view is unchanged", async () => {
  download("listener-own", "e", [listener.id], { backend: "torbox", status: "error", error: "Transmission: No data found (/srv/torrents/listener-own)" });
  download("shared", "f", [listener.id, second.id]);
  download("second-own", "9", [second.id]);
  const list = await call(listener.cookie, "GET", "/api/acquisitions");
  assert.equal(list.statusCode, 200, list.body);
  const rows = list.json() as Record<string, unknown>[];
  assert.deepEqual(rows.map((row) => row.id).filter((id) => ["admin-download", "listener-own", "shared", "second-own"].includes(String(id))).sort(), ["listener-own", "shared"]);
  for (const row of rows) {
    for (const field of ["magnet", "hash", "remoteId", "mamTorrentId", "seedPath"]) assert.equal(field in row, false, field);
    assert.equal(row.error, null);
  }
  assert.deepEqual(
    (({ id, status, progress, title }) => ({ id, status, progress, title }))(rows.find((row) => row.id === "shared")!),
    { id: "shared", status: "downloading", progress: 0.4, title: "Story f" },
  );
  assert.doesNotMatch(list.body, /passkey|\/srv\/torrents|client-|Auth Story|Story 9|magnet:/);
  // The administrator reads every download, as before: with its hash and error, without its magnet link.
  const all = (await call(admin, "GET", "/api/acquisitions")).json() as Record<string, unknown>[];
  for (const id of ["admin-download", "listener-own", "shared", "second-own"]) assert.ok(all.some((row) => row.id === id), id);
  const his = all.find((row) => row.id === "listener-own")!;
  assert.equal(his.hash, "e".repeat(40));
  assert.match(String(his.error), /\/srv\/torrents/);
  assert.equal("magnet" in his, false);

  const control = (cookie: string, id: string, action: string) => call(cookie, "POST", `/api/acquisitions/${id}/control`, { action });
  // Pause, Resume and a copy to the server stay the administrator's.
  for (const [id, action] of [["shared", "pause"], ["shared", "resume"], ["copy-anything", "retry"], ["copy-anything", "cancel"]] as const)
    assert.equal((await control(listener.cookie, id, action)).statusCode, 403, `${action} ${id}`);
  // Another account's download, and one there is not, read the same: not found. Nothing of it changes.
  for (const id of ["admin-download", "second-own", "no-such-download"])
    for (const action of ["retry", "cancel"]) {
      const answer = await control(listener.cookie, id, action);
      assert.equal(answer.statusCode, 404, `${action} ${id}: ${answer.body}`);
      assert.equal(answer.json().error, "This download could not be found.");
    }
  assert.equal(job("admin-download")?.status, "downloading");
  assert.equal(job("second-own")?.status, "downloading");
  assert.deepEqual(usersOf("second-own"), [second.id]);
  // Retry is for a download that failed or was cancelled.
  assert.equal((await control(listener.cookie, "shared", "retry")).statusCode, 409);
  // Cancel of a download another account waits for too: this account leaves it and it goes on for the other.
  const left = await control(listener.cookie, "shared", "cancel");
  assert.equal(left.statusCode, 200, left.body);
  assert.deepEqual(left.json(), { ok: true });
  assert.equal(job("shared")?.status, "downloading");
  assert.deepEqual(usersOf("shared"), [second.id]);
  assert.equal(((await call(listener.cookie, "GET", "/api/acquisitions")).json() as { id: string }[]).some((row) => row.id === "shared"), false);
  assert.equal(((await call(second.cookie, "GET", "/api/acquisitions")).json() as { id: string }[]).some((row) => row.id === "shared"), true);
  // Cancel of a download that is its own alone cancels it; the answer is the same.
  const cancelled = await control(listener.cookie, "listener-own", "cancel");
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.deepEqual(cancelled.json(), { ok: true });
  assert.equal(job("listener-own")?.status, "cancelled");
  // Retry starts it again for the account (no torrent client here, so it fails as its Get does).
  const retried = await control(listener.cookie, "listener-own", "retry");
  assert.equal(retried.statusCode, 400, retried.body);
  assert.deepEqual(retried.json(), { error: "Your server cannot download right now." });
  assert.deepEqual(usersOf("listener-own"), [listener.id]);
});

test("a failed download got again by another account for another book leaves the account whose it was", async () => {
  work("w-second", "The Second's Book");
  download("second-failed", "7", [second.id], { workId: "w-second", title: "The Second's Book", status: "error", error: "No seeders" });
  const theirs = async (cookie: string) => ((await call(cookie, "GET", "/api/acquisitions")).json() as { id: string; title: string }[]).filter((row) => row.id === "second-failed");
  assert.equal((await theirs(second.cookie)).length, 1);
  // The same torrent, for the listener's own book. (No torrent client here: it fails again, as the listener's.)
  const got = await call(listener.cookie, "POST", "/api/acquire", { magnet: `magnet:?xt=urn:btih:${"7".repeat(40)}`, workId: "w-auth", title: "Auth Story" });
  assert.equal(got.statusCode, 400, got.body);
  assert.equal(job("second-failed")?.workId, "w-auth");
  assert.deepEqual(usersOf("second-failed"), [listener.id]);
  // The second account reads nothing of the listener's book; its own book is one to get again.
  assert.deepEqual(await theirs(second.cookie), []);
  assert.doesNotMatch((await call(second.cookie, "GET", "/api/acquisitions")).body, /Auth Story/);
  assert.equal((await theirs(listener.cookie)).length, 1);
  // Got again for the same book, a failed download stays every account's that waits for it.
  download("both-failed", "6", [second.id], { workId: "w-auth", title: "Auth Story", status: "error" });
  await call(listener.cookie, "POST", "/api/acquire", { magnet: `magnet:?xt=urn:btih:${"6".repeat(40)}`, workId: "w-auth" });
  assert.deepEqual(usersOf("both-failed"), [listener.id, second.id].sort());
});

test("a listener can check a recording without receiving source details or adding a download", async () => {
  const answer = await call(listener.cookie, "POST", "/api/discover/prowlarr/availability", { id: `prowlarr-${"0".repeat(32)}` });
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(answer.json(), { status: "expired" });
  const mirror = await call(listener.cookie, "POST", "/api/discover/abb/availability", { slug: "unreachable" });
  assert.deepEqual(mirror.json(), { status: "unknown" });
});

test("a preview's bytes and end are the account's that started it", async () => {
  const preview = "00000000-0000-4000-8000-000000000000";
  db.insert(s.torboxPreviews).values({ id: preview, userId: second.id, hash: "c".repeat(40), torrentId: 7, fileId: 1, fileName: "one.mp3", added: false, createdAt: Date.now(), endedAt: null }).run();
  const ended = () => db.select().from(s.torboxPreviews).where(eq(s.torboxPreviews.id, preview)).get()?.endedAt ?? null;
  fetched.length = 0;
  // Another account's preview reads as one that has ended, and its end leaves it running.
  const bytes = await call(listener.cookie, "GET", `/api/discover/previews/${preview}/audio`);
  assert.equal(bytes.statusCode, 404, bytes.body);
  assert.equal((await call(listener.cookie, "DELETE", `/api/discover/previews/${preview}`)).statusCode, 200);
  assert.equal(ended(), null);
  assert.deepEqual(fetched, []);
  // TorBox is not connected: a start says so, to any account.
  const start = await call(listener.cookie, "POST", "/api/discover/prowlarr/preview", { id: `prowlarr-${"0".repeat(32)}` });
  assert.notEqual(start.statusCode, 403, start.body);
  // Its own account ends it.
  assert.equal((await call(second.cookie, "DELETE", `/api/discover/previews/${preview}`)).statusCode, 200);
  assert.notEqual(ended(), null);
});

test("Get's Retry is the account's own: its failed download of a book it sees, a book of its own saved series", async () => {
  work("w-retry", "Retry Story");
  download("retry-failed", "4", [second.id], { workId: "w-retry", title: "Retry Story", status: "error", updatedAt: 1 });
  const retry = (cookie: string, workId: string) => call(cookie, "POST", `/api/works/${workId}/media/retry`, {});
  // Another account's failed download is none of the listener's: nothing is retried, and it joins nothing.
  const other = await retry(listener.cookie, "w-retry");
  assert.deepEqual([other.statusCode, other.json()], [400, { error: "This book is not waiting for a retry." }]);
  assert.deepEqual(usersOf("retry-failed"), [second.id]);
  assert.equal(job("retry-failed")?.updatedAt, 1);
  // A book the account does not see is no book to it.
  assert.deepEqual((await retry(listener.cookie, "w-owners")).json(), { error: "The selected book could not be found." });
  // Its own account's Retry reaches the download (no torrent client here, so it fails as its Get does).
  assert.deepEqual((await retry(second.cookie, "w-retry")).json(), { error: "Your server cannot download right now." });
  assert.notEqual(job("retry-failed")?.updatedAt, 1);
  // A series' Retry reads the account's own saved series: a book of another account's saved series is no book to it.
  sqlite.prepare("INSERT INTO series_catalogue(id,name) VALUES('series-retry','Retry')").run();
  sqlite.prepare("INSERT INTO user_saved_series(user_id,series_id,saved_at) VALUES(?,?,1)").run(second.id, "series-retry");
  sqlite.prepare("INSERT INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(?,?,?,?,1)").run(second.id, "series-retry", "book-retry", "w-retry");
  const theirs = await call(listener.cookie, "POST", "/api/series/series-retry/works/book-retry/acquisition/retry", { kind: "audio" });
  assert.deepEqual([theirs.statusCode, theirs.json()], [400, { error: "This series work could not be found." }]);
  assert.deepEqual(sqlite.prepare("SELECT id FROM series_acquisition_jobs WHERE series_id='series-retry'").all(), []);
});
