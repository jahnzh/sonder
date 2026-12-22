// Discover's book search on the catalogue (#721 part c2), against recorded AudiobookDB and Open Library answers
// (tests/audiobookdb-fixture.ts): the search routes for every account, all languages, the work each result
// opens, the look at a provider book that writes no work (ADR 0022's rule by the provider's id), Add to library making
// the work, its link and its placeholder, the administrator's add linking a work already on the server, the reasons of
// a failure, and what a second account learns of it all.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";
const temp = tempDir("sonder-discover-catalogue-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.AUDIOBOOKDB_API_KEY;
const { createControl, fixtureFetch } = await import("./audiobookdb-fixture.ts");
const control = createControl();
let now = Date.parse("2026-11-19T12:00:00Z");
const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
const abdb = await import("../server/audiobookdb.ts");
const ol = await import("../server/openlibrary.ts");
const discover = await import("../server/discover-catalogue.ts");
abdb.configureAudiobookDbForTests({ fetch: fixtureFetch(control), clock });
ol.configureOpenLibraryForTests({ fetch: fixtureFetch(control), clock });
const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const app = await createApp({ background: { manual: true } });
after(async () => {
  await app.close();
});
beforeEach(() => {
  control.calls.length = 0;
  control.failNext.length = 0;
  control.offline = false;
  process.env.AUDIOBOOKDB_API_KEY = "env-key";
});

const login = async (username: string | undefined, password: string) => {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
  assert.equal(r.statusCode, 200, r.body);
  return r.cookies[0].value;
};
const call = (cookie: string, method: "GET" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const admin = await login(undefined, "admin-password");
for (const username of ["reader", "other"])
  assert.equal((await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username, password: "password1" } })).statusCode, 200);
const reader = await login("reader", "password1");
const other = await login("other", "password1");

// The server's own Wasp Factory (a recording, no catalogue link) and an Excession recording, both by title and author
// the same as AudiobookDB's books.
function work(id: string, title: string, author: string) {
  sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,?,'','Fiction',1990)").run(id, title, author);
  sqlite.prepare("INSERT INTO audio_editions(id,work_id,cover,narrator,rating,source_label) VALUES(?,?,'/covers/own.jpg','Peter Kenny',0,'Test')").run(`ed-${id}`, id);
  sqlite.prepare("INSERT INTO recordings(id,edition_id) VALUES(?,?)").run(`rec-${id}`, `ed-${id}`);
  sqlite.prepare("INSERT INTO tracks(id,recording_id,title,track_index,duration,source,source_type) VALUES(?,?,'Part 1',0,28800,?,'local')").run(`tr-${id}`, `rec-${id}`, `/media/${id}.mp3`);
}
work("w-wasp", "The Wasp Factory", "Iain Banks");
work("w-excession", "Excession", "Iain M. Banks");

type Hit = { provider: string; id: string; title: string; authors: string[]; year: number | null; cover: string | null; workId: string; onServer: boolean };
const search = async (cookie: string, provider: "audiobookdb" | "openlibrary", q = "banks") => {
  const answer = await call(cookie, "GET", `/api/discover/${provider}?q=${encodeURIComponent(q)}`);
  assert.equal(answer.statusCode, 200, answer.body);
  return (answer.json() as { books: Hit[] }).books;
};
const counts = () => ({
  works: sqlite.prepare("SELECT count(*) FROM works").pluck().get(),
  editions: sqlite.prepare("SELECT count(*) FROM audio_editions").pluck().get(),
  links: sqlite.prepare("SELECT count(*) FROM work_catalogue_links").pluck().get(),
  library: sqlite.prepare("SELECT count(*) FROM user_library").pluck().get(),
});

test("the ids a provider book's work gets, and what an id names", () => {
  assert.equal(discover.catalogueWorkId("audiobookdb", "bk-excession"), "work-abdb-bk-excession");
  assert.equal(discover.catalogueWorkId("openlibrary", "OL3000W"), "work-ol-OL3000W");
  assert.equal(discover.catalogueWorkId("openlibrary", "3000"), null);
  assert.equal(discover.catalogueWorkId("audiobookdb", "../x"), null);
  assert.deepEqual(discover.catalogueBookOf("work-abdb-bk-excession"), { provider: "audiobookdb", id: "bk-excession" });
  assert.deepEqual(discover.catalogueBookOf("work-ol-OL3000W"), { provider: "openlibrary", id: "OL3000W" });
  for (const id of ["work-ol-OL3000", "work-abdb-", "work-hc-1002", "w-wasp", "my-work-abdb-x"]) assert.equal(discover.catalogueBookOf(id), null, id);
});

test("Discover's search for every account: AudiobookDB's audiobooks and Open Library's books, each with the work it opens", async () => {
  const audiobooks = await search(reader, "audiobookdb");
  // The German-only Die Wespenfabrik stays; nothing is linked yet, so each opens its own id.
  assert.deepEqual(audiobooks.map((hit) => [hit.id, hit.title, hit.authors, hit.year, hit.workId, hit.onServer]), [
    ["bk-excession", "Excession", ["Iain M. Banks"], 1996, "work-abdb-bk-excession", false],
    ["bk-wasp", "The Wasp Factory", ["Iain Banks"], 1984, "work-abdb-bk-wasp", false],
    ["bk-wespen", "Die Wespenfabrik", ["Iain Banks"], 2011, "work-abdb-bk-wespen", false],
  ]);
  // The cover is the provider's address.
  assert.equal(audiobooks[0].cover, "https://images.audiobookdb.org/bk-excession.jpg");
  const books = await search(reader, "openlibrary");
  assert.deepEqual(books.map((hit) => [hit.id, hit.title, hit.workId, hit.onServer, hit.cover]), [
    ["OL3000W", "The Bridge", "work-ol-OL3000W", false, "https://covers.openlibrary.org/b/id/30000-M.jpg"],
    ["OL3001W", "Excession", "work-ol-OL3001W", false, null],
  ]);
  // The request names the app, and a second search of the same words is the day's cache.
  const searches = control.calls.filter((entry) => entry.url.endsWith("/api/search"));
  assert.equal(searches.length, 1);
  assert.match(searches[0].headers["user-agent"], /^Sonder\/.+ \(\+https:\/\/sonder\.pecori\.no\)$/);
  await search(other, "audiobookdb", "  BANKS ");
  assert.equal(control.calls.filter((entry) => entry.url.endsWith("/api/search")).length, 1);
  // Too short a query is refused before any provider is asked.
  assert.equal((await call(reader, "GET", "/api/discover/audiobookdb?q=b")).statusCode, 400);
});

test("a provider's failure answers its reason: no key (409), not answering (502), and the other provider still answers", async () => {
  delete process.env.AUDIOBOOKDB_API_KEY;
  const noKey = await call(reader, "GET", "/api/discover/audiobookdb?q=wasp%20factory");
  assert.equal(noKey.statusCode, 409);
  assert.equal(noKey.json().error, "Add the AudiobookDB API key first.");
  process.env.AUDIOBOOKDB_API_KEY = "env-key";
  control.failNext.push({ status: 503 });
  const down = await call(reader, "GET", "/api/discover/audiobookdb?q=wasp%20factory");
  assert.equal(down.statusCode, 502);
  assert.equal(down.json().error, "AudiobookDB is not answering (503).");
  assert.equal((await search(reader, "openlibrary", "the bridge")).length, 1);
});

test("a look at a provider book opens its Book page and writes no work", async () => {
  const before = counts();
  const booksBefore = (await call(reader, "GET", "/api/books")).body;
  const look = await call(reader, "GET", "/api/works/work-abdb-bk-excession");
  assert.equal(look.statusCode, 200, look.body);
  const work = look.json();
  assert.equal(work.workId, "work-abdb-bk-excession");
  assert.equal(work.title, "Excession");
  assert.equal(work.author, "Iain M. Banks");
  assert.equal(work.year, 1996);
  assert.equal(work.cover, "https://images.audiobookdb.org/bk-excession.jpg");
  // The description is AudiobookDB's live answer; the cache keeps none.
  assert.equal(work.description, "The description of Excession.");
  assert.equal(sqlite.prepare("SELECT count(*) FROM catalogue_cache WHERE data LIKE '%The description of%'").pluck().get(), 0);
  assert.equal(work.inLibrary, false);
  assert.deepEqual([work.recordings, work.ebooks, work.series, work.hardcover], [[], [], [], null]);
  assert.deepEqual(work.mediaState, { state: "missing", holdReason: null, acquisition: null });
  assert.deepEqual(work.catalogue, { provider: "audiobookdb", id: "bk-excession" });
  // A series can be opened from a catalogue book before Add has created any work.
  const first = (await call(reader, "GET", "/api/works/work-abdb-bk-leviathan")).json();
  assert.deepEqual(first.series, [{ id: "sr-expanse", name: "The Expanse", position: 1, positionLabel: "1", saved: false }]);
  // Open Library: the author's name from its own entry.
  const book = (await call(reader, "GET", "/api/works/work-ol-OL3000W")).json();
  assert.deepEqual([book.title, book.author, book.year, book.description, book.catalogue], ["The Bridge", "Iain Banks", 1986, "About The Bridge.", { provider: "openlibrary", id: "OL3000W" }]);
  assert.deepEqual(counts(), before);
  assert.equal((await call(reader, "GET", "/api/books")).body, booksBefore);
  // A book the provider does not have, and an id that names none: as any unknown work.
  assert.equal((await call(reader, "GET", "/api/works/work-abdb-bk-nobody")).statusCode, 404);
  assert.equal((await call(reader, "GET", "/api/works/work-ol-OL9999999W")).statusCode, 404);
  // AudiobookDB down with nothing cached: the reason, as the provider's (502).
  control.offline = true;
  sqlite.prepare("DELETE FROM catalogue_cache WHERE kind='book' AND key='bk-wasp'").run();
  const down = await call(reader, "GET", "/api/works/work-abdb-bk-wasp");
  assert.equal(down.statusCode, 502);
  assert.equal(down.json().error, "AudiobookDB could not be reached (network error).");
});

test("Add to library makes the work, its link and its placeholder; a second account learns nothing of it", async () => {
  const add = await call(reader, "PUT", "/api/works/work-abdb-bk-excession/library", {});
  assert.equal(add.statusCode, 200, add.body);
  // Someone who is not the administrator never links a work already on the server (w-excession): the book's own.
  assert.deepEqual(add.json(), { ok: true, workId: "work-abdb-bk-excession" });
  assert.deepEqual(sqlite.prepare("SELECT title,author,year,description FROM works WHERE id='work-abdb-bk-excession'").get(), {
    title: "Excession",
    author: "Iain M. Banks",
    year: 1996,
    description: "The description of Excession.",
  });
  assert.deepEqual(sqlite.prepare("SELECT provider,external_id AS id,author,matched_by AS by FROM work_catalogue_links WHERE work_id='work-abdb-bk-excession'").get(), {
    provider: "audiobookdb",
    id: "bk-excession",
    author: "Iain M. Banks",
    by: "manual",
  });
  // The detail is asked with its people and series: AudiobookDB leaves out a relation the request does not name (#962).
  assert.deepEqual(
    control.calls.filter((entry) => entry.url.includes("/books/bk-excession")).map((entry) => new URL(entry.url).search),
    ["?include=releasesExternal,people,series"],
  );
  // The placeholder path: an audio edition without a track, with the provider's cover address.
  assert.deepEqual(sqlite.prepare("SELECT id,cover,narrator,source_label AS label FROM audio_editions WHERE work_id='work-abdb-bk-excession'").all(), [
    { id: "placeholder-work-abdb-bk-excession", cover: "https://images.audiobookdb.org/bk-excession.jpg", narrator: "Audio not added", label: "AudiobookDB" },
  ]);
  const mine = (await call(reader, "GET", "/api/works/work-abdb-bk-excession")).json();
  assert.equal(mine.inLibrary, true);
  assert.equal(mine.catalogue, undefined);
  // The reader's own search now opens the work on the server.
  const hit = (await search(reader, "audiobookdb")).find((entry) => entry.id === "bk-excession")!;
  assert.deepEqual([hit.workId, hit.onServer], ["work-abdb-bk-excession", true]);

  // The second account: the placeholder is not theirs, so the book is still a look, nowhere in their reads.
  const theirs = (await call(other, "GET", "/api/works/work-abdb-bk-excession")).json();
  assert.deepEqual([theirs.inLibrary, theirs.catalogue], [false, { provider: "audiobookdb", id: "bk-excession" }]);
  const theirHit = (await search(other, "audiobookdb")).find((entry) => entry.id === "bk-excession")!;
  assert.deepEqual([theirHit.workId, theirHit.onServer], ["work-abdb-bk-excession", false]);
  const theirWorks = (await call(other, "GET", "/api/works?q=excession")).json().works as { workId: string }[];
  assert.deepEqual(theirWorks.map((entry) => entry.workId), ["w-excession"]);
  assert.ok(!(await call(other, "GET", "/api/books")).body.includes("work-abdb-bk-excession"));
  assert.ok(!(await call(other, "GET", "/api/library")).body.includes("work-abdb-bk-excession"));
  // Their own add joins the same work, made once.
  const again = await call(other, "PUT", "/api/works/work-abdb-bk-excession/library");
  assert.deepEqual(again.json(), { ok: true, workId: "work-abdb-bk-excession" });
  assert.equal(sqlite.prepare("SELECT count(*) FROM audio_editions WHERE work_id='work-abdb-bk-excession'").pluck().get(), 1);
  // An Open Library book without an audiobook joins the same way.
  const bridge = await call(other, "PUT", "/api/works/work-ol-OL3000W/library");
  assert.deepEqual(bridge.json(), { ok: true, workId: "work-ol-OL3000W" });
  assert.equal(sqlite.prepare("SELECT author FROM works WHERE id='work-ol-OL3000W'").pluck().get(), "Iain Banks");
  assert.equal(sqlite.prepare("SELECT source_label FROM audio_editions WHERE work_id='work-ol-OL3000W'").pluck().get(), "Open Library");
  assert.ok(!(await call(reader, "GET", "/api/library")).body.includes("work-ol-OL3000W"));
  // A book the provider does not have is not added.
  assert.equal((await call(reader, "PUT", "/api/works/work-abdb-bk-nobody/library")).statusCode, 404);
});

test("the administrator's add links the one work on the server with the same title and author, and opens it", async () => {
  const add = await call(admin, "PUT", "/api/works/work-abdb-bk-wasp/library");
  assert.equal(add.statusCode, 200, add.body);
  assert.deepEqual(add.json(), { ok: true, workId: "w-wasp" });
  assert.equal(sqlite.prepare("SELECT count(*) FROM works WHERE id='work-abdb-bk-wasp'").pluck().get(), 0);
  assert.deepEqual(sqlite.prepare("SELECT provider,external_id AS id FROM work_catalogue_links WHERE work_id='w-wasp'").get(), { provider: "audiobookdb", id: "bk-wasp" });
  // Every account's search and look now open the server's work, which they may all see (it has a recording).
  for (const cookie of [admin, reader, other]) {
    const hit = (await search(cookie, "audiobookdb")).find((entry) => entry.id === "bk-wasp")!;
    assert.deepEqual([hit.workId, hit.onServer], ["w-wasp", true]);
    const opened = (await call(cookie, "GET", "/api/works/work-abdb-bk-wasp")).json();
    assert.equal(opened.workId, "w-wasp");
  }
  // The reader's add of the same book joins that work too.
  assert.deepEqual((await call(reader, "PUT", "/api/works/work-abdb-bk-wasp/library")).json(), { ok: true, workId: "w-wasp" });
});

test("an older client's add of a work on the server is unchanged; the Hardcover form of the id still answers as before", async () => {
  assert.deepEqual((await call(other, "PUT", "/api/works/w-excession/library", {})).json(), { ok: true, workId: "w-excession" });
  // Without a Hardcover token, an id work-hc-<n> is an unknown work, as before this change.
  assert.equal((await call(other, "GET", "/api/works/work-hc-1002")).statusCode, 404);
});

// Want to read on a catalogue row (#721 parts c1 and c2): c1's PUT on a provider id makes the work as Add to library
// does, puts it on the user's own Want to read, and answers the work it put there; DELETE leaves it in the library.
test("Want to read on a provider book makes its work through the placeholder; the shelf is the user's own", async () => {
  const wantedIn = async (cookie: string, q: string) =>
    ((await call(cookie, "GET", `/api/works?q=${q}`)).json().works as { workId: string; wantToRead?: boolean }[]).filter((w) => w.wantToRead).map((w) => w.workId);
  const put = await call(reader, "PUT", "/api/works/work-abdb-bk-dune-a/want-to-read", {});
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(put.json(), { ok: true, workId: "work-abdb-bk-dune-a" });
  assert.equal(sqlite.prepare("SELECT narrator FROM audio_editions WHERE work_id='work-abdb-bk-dune-a'").pluck().get(), "Audio not added");
  assert.deepEqual(sqlite.prepare("SELECT provider,external_id AS id FROM work_catalogue_links WHERE work_id='work-abdb-bk-dune-a'").get(), { provider: "audiobookdb", id: "bk-dune-a" });
  const mine = (await call(reader, "GET", "/api/works/work-abdb-bk-dune-a")).json();
  assert.deepEqual([mine.inLibrary, mine.wantToRead], [true, true]);
  assert.deepEqual(await wantedIn(reader, "dune"), ["work-abdb-bk-dune-a"]);
  // The second account learns nothing of it: the book is still a look for them, on no shelf of theirs.
  const theirs = (await call(other, "GET", "/api/works/work-abdb-bk-dune-a")).json();
  assert.deepEqual([theirs.inLibrary, theirs.wantToRead, theirs.catalogue], [false, false, { provider: "audiobookdb", id: "bk-dune-a" }]);
  assert.deepEqual(await wantedIn(other, "dune"), []);
  assert.ok(!(await call(other, "GET", "/api/library")).body.includes("work-abdb-bk-dune-a"));
  // Their DELETE on it is a 404 and leaves the reader's mark.
  assert.equal((await call(other, "DELETE", "/api/works/work-abdb-bk-dune-a/want-to-read")).statusCode, 404);
  assert.deepEqual(await wantedIn(reader, "dune"), ["work-abdb-bk-dune-a"]);
  // Taken off: it stays in the reader's library.
  assert.equal((await call(reader, "DELETE", "/api/works/work-abdb-bk-dune-a/want-to-read")).statusCode, 200);
  const off = (await call(reader, "GET", "/api/works/work-abdb-bk-dune-a")).json();
  assert.deepEqual([off.inLibrary, off.wantToRead], [true, false]);
  // An Open Library book without an audiobook goes the same way.
  const quiet = await call(other, "PUT", "/api/works/work-ol-OL27448W/want-to-read");
  assert.deepEqual(quiet.json(), { ok: true, workId: "work-ol-OL27448W" });
  assert.equal(sqlite.prepare("SELECT source_label FROM audio_editions WHERE work_id='work-ol-OL27448W'").pluck().get(), "Open Library");
  assert.deepEqual(await wantedIn(other, "quiet"), ["work-ol-OL27448W"]);
  assert.deepEqual(await wantedIn(reader, "quiet"), []);
  // A book the provider does not have is not put on it.
  assert.equal((await call(reader, "PUT", "/api/works/work-abdb-bk-nobody/want-to-read")).statusCode, 404);
});

test("the administrator's Want to read on a provider book links the work on the server and answers it, the id a second tap takes off", async () => {
  work("w-harbour", "Quiet Harbour", "Mira Sand");
  const put = await call(admin, "PUT", "/api/works/work-abdb-bk-feral/want-to-read");
  assert.deepEqual(put.json(), { ok: true, workId: "w-harbour" });
  assert.equal(sqlite.prepare("SELECT count(*) FROM works WHERE id='work-abdb-bk-feral'").pluck().get(), 0);
  assert.equal((await call(admin, "GET", "/api/works/w-harbour")).json().wantToRead, true);
  // The row's own id names no work the administrator may take off; the answered one does (`wantToReadTarget`).
  assert.equal((await call(admin, "DELETE", "/api/works/work-abdb-bk-feral/want-to-read")).statusCode, 404);
  assert.equal((await call(admin, "DELETE", "/api/works/w-harbour/want-to-read")).statusCode, 200);
  assert.equal((await call(admin, "GET", "/api/works/w-harbour")).json().wantToRead, false);
  assert.equal((await call(reader, "GET", "/api/works/w-harbour")).json().wantToRead, false);
});

test("a work stored without an author takes its AudiobookDB book's: once for the works stored so far, and at a link (#962)", async () => {
  const links = await import("../server/catalogue-links.ts");
  const stored = (id: string, bookId: string, title: string, author: string) => {
    sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,?,'Kept.','',0)").run(id, title, author);
    sqlite
      .prepare("INSERT INTO work_catalogue_links(work_id,provider,external_id,title,author,matched_by,linked_at) VALUES(?,'audiobookdb',?,?,?,'manual',1)")
      .run(id, bookId, title, author);
  };
  const author = (id: string) => sqlite.prepare("SELECT author FROM works WHERE id=?").pluck().get(id);
  const linkAuthor = (id: string) => sqlite.prepare("SELECT author FROM work_catalogue_links WHERE work_id=?").pluck().get(id);
  // As production stored them before #962: the work and its link "Unknown author", the cached answer without people.
  stored("w-no-author", "bk-wasp", "The Wasp Factory", "Unknown author");
  stored("w-named-author", "bk-wasp", "The Wasp Factory", "I. Banks");
  sqlite.prepare("DELETE FROM settings WHERE key='migration:audiobookdb-book-people-refetched'").run();
  sqlite
    .prepare("INSERT OR REPLACE INTO catalogue_cache(provider,kind,key,data,fetched_at,expires_at) VALUES('audiobookdb','book','bk-wasp',?,?,?)")
    .run(JSON.stringify({ id: "bk-wasp", title: "The Wasp Factory", releases: [] }), now, now + 86_400_000);
  control.calls.length = 0;
  assert.equal(await links.backfillMissingAuthors(), 1);
  assert.deepEqual([author("w-no-author"), linkAuthor("w-no-author")], ["Iain Banks", "Iain Banks"]);
  // An author a file or a person gave stays.
  assert.deepEqual([author("w-named-author"), linkAuthor("w-named-author")], ["I. Banks", "I. Banks"]);
  // The cached answer without people was fetched again, once.
  assert.deepEqual(control.calls.map((entry) => new URL(entry.url).pathname + new URL(entry.url).search), ["/api/books/bk-wasp?include=releasesExternal,people,series"]);
  const cachedBook = JSON.parse(sqlite.prepare("SELECT data FROM catalogue_cache WHERE kind='book' AND key='bk-wasp'").pluck().get() as string);
  assert.deepEqual(cachedBook.people.map((entry: { name: string }) => entry.name), ["Iain Banks"]);
  // A later round has nothing to fill and asks nothing.
  control.calls.length = 0;
  assert.equal(await links.backfillMissingAuthors(), 0);
  assert.equal(control.calls.length, 0);

  // A link made by hand fills it too, and leaves a named author alone.
  sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES('w-link-fills','Excession','Unknown author','Kept.','',0)").run();
  sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES('w-link-keeps','Excession','I. M. Banks','Kept.','',0)").run();
  for (const id of ["w-link-fills", "w-link-keeps"])
    assert.equal((await call(admin, "PUT", `/api/works/${id}/catalogue`, { provider: "audiobookdb", id: "bk-excession" })).statusCode, 200);
  assert.deepEqual([author("w-link-fills"), author("w-link-keeps")], ["Iain M. Banks", "I. M. Banks"]);
  // An Open Library link fills it with the author of the result chosen.
  sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES('w-link-ol','The Bridge','','Kept.','',0)").run();
  assert.equal((await call(admin, "PUT", "/api/works/w-link-ol/catalogue", { provider: "openlibrary", id: "OL3000W", author: "Iain Banks" })).statusCode, 200);
  assert.equal(author("w-link-ol"), "Iain Banks");
});

test("a book detail's people and series are read in the shape AudiobookDB answers them (recorded 10 Dec 2026, #962)", () => {
  const book = abdb.readBook({
    id: "967YEWWzRTUN",
    title: "Dungeon Crawler Carl",
    copyright: 2020,
    people: [{ role: { name: "Author" }, person: { id: "riBfiHbFikdJ", name: "Matt Dinniman" } }],
    series: [
      {
        ordinal: "1",
        position: { value: "1", label: "1", sortKey: 1, kind: "point", status: "complete", spans: [{ start: 1, end: 1 }] },
        series: { id: "z46nXft3TJ4j", title: "Dungeon Crawler Carl", bookCount: 8, authors: [{ id: "riBfiHbFikdJ", name: "Matt Dinniman" }] },
      },
    ],
    releases: [{ id: "rel-1", language: { name: "English" }, people: [{ role: { name: "Narrator" }, person: { id: "Y4p4aDqnQ9Pz", name: "Jeff Hays" } }] }],
  })!;
  assert.deepEqual(book.authors, ["Matt Dinniman"]);
  assert.deepEqual(book.series, [{ id: "z46nXft3TJ4j", name: "Dungeon Crawler Carl", position: "1", sort: 1 }]);
  assert.deepEqual(book.releaseIds, ["rel-1"]);
});

test("saving the series first, then adding one title keeps the link in both directions", async () => {
  const save = await app.inject({ method: "POST", url: "/api/series", cookies: { sonder_session: reader }, payload: { id: "sr-expanse", bookIds: [] } });
  assert.equal(save.statusCode, 200, save.body);
  const url = "/api/works/work-abdb-bk-leviathan";
  const add = await call(reader, "PUT", url + "/library");
  assert.equal(add.statusCode, 200, add.body);
  assert.deepEqual((await call(reader, "GET", url)).json().series, [
    { id: "sr-expanse", name: "The Expanse", position: 1, positionLabel: "1", saved: true },
  ]);
  const page = (await call(reader, "GET", "/api/series/sr-expanse")).json();
  const held = page.works.find((row: { id: string }) => row.id === "bk-leviathan");
  assert.deepEqual([held.workId, held.owned, held.added], ["work-abdb-bk-leviathan", true, false]);
  const preview = (await call(other, "GET", url)).json();
  assert.equal(preview.series[0].saved, false);
});

test("a provider miss gets one cached fallback, filtered by the original spelling and number", async () => {
  assert.deepEqual((await search(reader, "audiobookdb", "Frank Herbetr")).map((hit) => hit.id), ["bk-dune-a", "bk-dune-b"]);
  assert.deepEqual(control.calls.map((call) => call.body), [{ q: "Frank Herbetr", type: "books" }, { q: "frank", type: "books" }]);
  await search(other, "audiobookdb", "  frank   HERBETR  ");
  assert.equal(control.calls.length, 2);
  assert.deepEqual(await search(reader, "audiobookdb", "Frank Herbetr 2"), []);
  assert.deepEqual(control.calls.slice(2).map((call) => call.body), [{ q: "Frank Herbetr 2", type: "books" }, { q: "frank 2", type: "books" }]);
  assert.deepEqual(await search(reader, "audiobookdb", "Duen"), []);
  assert.equal(control.calls.length, 5);
  assert.deepEqual((await search(reader, "openlibrary", "Wilde Gotetr")).map((hit) => hit.id), ["OL2000W"]);
  assert.deepEqual(control.calls.slice(5).map((call) => new URL(call.url).searchParams.get("q")), ["Wilde Gotetr", "wilde"]);
  assert.deepEqual(await ol.searchOpenLibrary("wilde"), [], "the match page keeps its own filter on the same cached response");
  assert.equal(control.calls.length, 7);
});

test("Discover sends two-character searches to Open Library as phrases and reuses the answer", async () => {
  const queries: string[] = [];
  ol.configureOpenLibraryForTests({ clock, fetch: async (input) => {
    const q = new URL(String(input)).searchParams.get("q")!;
    queries.push(q);
    // Open Library search.json, 22 Dec 2026. Its minimum counts Unicode code points.
    if ([...q].length < 3) return Response.json({ detail: [{ msg: "Value error, Query too short, must be at least 3 characters" }] }, { status: 422 });
    const docs = q === '"三体"' ? [
      { key: "/works/OL17267881W", title: "三体", author_name: ["刘慈欣"], language: ["eng", "chi"] },
    ] : [];
    return Response.json({ docs });
  } });
  try {
    const books = await search(reader, "openlibrary", "三体");
    assert.deepEqual(books.map((book) => [book.workId, book.title, book.authors]), [["work-ol-OL17267881W", "三体", ["刘慈欣"]]]);
    assert.deepEqual(await search(other, "openlibrary", "  三体 "), books);
    assert.deepEqual((await ol.searchOpenLibrary("三体")).map((book) => book.id), ["OL17267881W"]);
    await search(reader, "openlibrary", "It");
    await search(reader, "openlibrary", "𠮷野");
    await search(reader, "openlibrary", "Dun");
    assert.deepEqual(queries, ['"三体"', '"It"', '"𠮷野"', "Dun"]);
  } finally {
    ol.configureOpenLibraryForTests({ clock, fetch: fixtureFetch(control) });
  }
});

test("Chinese and German metadata break ties without hiding multilingual, unknown or ambiguous editions", async () => {
  const titles = ["流浪地球", "Der Schwarm", "Solaris"];
  const docs = titles.flatMap((title, i) => [["eng"], [], ["chi", "ger"], ["zho"], ["deu"]].map((language, j) =>
    ({ key: `/works/OL${i + 1}${j}W`, title, language })));
  ol.configureOpenLibraryForTests({ clock, fetch: async (input) => {
    const q = new URL(String(input)).searchParams.get("q");
    return Response.json({ docs: docs.filter((doc) => doc.title === q) });
  } });
  try {
    assert.deepEqual((await search(reader, "openlibrary", "流浪地球")).map((hit) => hit.id), ["OL12W", "OL13W", "OL10W", "OL11W", "OL14W"]);
    assert.deepEqual((await search(reader, "openlibrary", "Der Schwarm")).map((hit) => hit.id), ["OL22W", "OL24W", "OL20W", "OL21W", "OL23W"]);
    assert.deepEqual((await search(reader, "openlibrary", "Solaris")).map((hit) => hit.id), ["OL30W", "OL31W", "OL32W", "OL33W", "OL34W"]);
  } finally {
    ol.configureOpenLibraryForTests({ clock, fetch: fixtureFetch(control) });
  }
});

test("exact provider relevance precedes language and typo suggestions, with no extra search", async () => {
  const { fixtureBook } = await import("./audiobookdb-fixture.ts");
  const calls: unknown[] = [];
  abdb.configureAudiobookDbForTests({ clock, fetch: async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ results: { books: [
      fixtureBook("close", "Der Hobibt", "Ada", { language: "ger" }),
      fixtureBook("long", "Der Hobbit Roman", "Ada", { language: "de" }),
      fixtureBook("alias", "Another name", "Ada"),
      fixtureBook("exact", "Der Hobbit", "Ada", { language: "en" }),
      fixtureBook("de", "Der Hobbit", "Ada", { releases: [{ language: "Deutsch" }] }),
    ] } });
  } });
  try {
    const books = await search(reader, "audiobookdb", "Der Hobbit");
    assert.deepEqual(books.map((hit) => hit.id), ["de", "exact", "long", "close", "alias"]);
    assert.deepEqual(calls, [{ q: "Der Hobbit", type: "books" }]);
  } finally {
    abdb.configureAudiobookDbForTests({ clock, fetch: fixtureFetch(control) });
  }
});

test("a relaxed search cannot spend AudiobookDB's detail reserve", async () => {
  const { usageDay } = await import("../server/catalogue-provider.ts");
  const left = abdb.AUDIOBOOKDB_DAILY_UNITS - abdb.AUDIOBOOKDB_SEARCH_RESERVE - abdb.UNITS.search;
  sqlite.prepare("INSERT OR REPLACE INTO catalogue_usage(provider,day,units) VALUES('audiobookdb',?,?)").run(usageDay(now), left);
  await assert.rejects(discover.discoverAudiobookDb(1, "Leviathan Wakess"), { kind: "daily_limit" });
  assert.deepEqual(control.calls.map((call) => call.body), [{ q: "Leviathan Wakess", type: "books" }]);
});
