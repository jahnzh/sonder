// Add to library's searches for a book added on its own (#965, spec #964 part A): what an add queues, the one queue it
// shares with the series searches, the automatic pick and its holds, a download that is joined, Remove from library,
// Retry, and what the Book page and Activity read of it. The catalogue is the recorded AudiobookDB and Open Library
// answers (tests/audiobookdb-fixture.ts); every source is a fake below and no request leaves the process.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-title-search-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
process.env.AUDIOBOOKDB_API_KEY = "env-key";

const { createControl, fixtureFetch, seriesMember } = await import("./audiobookdb-fixture.ts");
const control = createControl();
// A series of two books out (for the one queue), and a book that is not out yet.
const SERIES_ID = "sr-title-saga";
control.series.set(SERIES_ID, {
  id: SERIES_ID,
  name: "Title Saga",
  people: [{ name: "Ada Author", role: { name: "Author" } }],
  books: [
    seriesMember("bk-saga-1", "Saga opening", "Ada Author", "1", 1, { releaseDate: "2020-01-01" }),
    seriesMember("bk-saga-2", "Saga ending", "Ada Author", "2", 2, { releaseDate: "2021-01-01" }),
  ],
});
control.series.set("sr-later", {
  id: "sr-later",
  name: "Later",
  people: [{ name: "Ada Author", role: { name: "Author" } }],
  books: [seriesMember("bk-later", "Not out yet", "Ada Author", "1", 1, { releaseDate: "2999-01-01" })],
});
control.openLibrarySeries.set("title saga", []);
let externalRequests = 0;
const noLiveRequest: typeof fetch = async (input) => {
  externalRequests++;
  throw new Error(`Unexpected external request: ${String(input instanceof Request ? input.url : input)}`);
};
const fetchFixture = fixtureFetch(control, noLiveRequest);
let clockNow = Date.now();
const clock = { now: () => clockNow, sleep: async (ms: number) => void (clockNow += ms) };
const abdb = await import("../server/audiobookdb.ts");
const ol = await import("../server/openlibrary.ts");
abdb.configureAudiobookDbForTests({ fetch: fetchFixture, clock });
ol.configureOpenLibraryForTests({ fetch: fetchFixture, clock });

const { createApp } = await import("../server/app.ts");
const { backgroundRunner } = await import("../server/background-runner.ts");
const { sqlite, db } = await import("../server/db.ts");
const schema = await import("../server/schema.ts");
const { tickSeriesAcquisition, setSeriesAcquisitionDeps, resetSeriesAcquisitionDeps } = await import("../server/series-acquisition.ts");
type SeriesAcquisitionDeps = import("../server/series-acquisition.ts").SeriesAcquisitionDeps;
const { setPaused } = await import("../server/activity-pause.ts");
const { magnetHash } = await import("../server/acquisitions.ts");
const { getWorkMediaState } = await import("../server/work-media-state.ts");
const { searchQueuePlaces } = await import("../server/series-queue-order.ts");
const { releaseIsBook, titleSearchQueries } = await import("../server/title-search.ts");
const { seriesAcquisitionSource } = await import("../server/series-acquisition-activity.ts");
const { collectActivity } = await import("../server/activity.ts");

// No background loop ticks on its own here. The queue's loop is ticked once by hand, so it counts as running, as on
// the server: an add then starts the queue at once unless it is switched off.
const app = await createApp({ background: { manual: true } });
assert.equal(await backgroundRunner(app).tick("series-acquisition"), "ran");
const originalFetch = globalThis.fetch;
globalThis.fetch = noLiveRequest;

const login = async (username: string | undefined, password: string) => {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
  assert.equal(r.statusCode, 200, r.body);
  return r.cookies[0].value;
};
const call = (cookie: string, method: "GET" | "PUT" | "DELETE" | "POST", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const admin = await login(undefined, "admin-password");
assert.equal((await call(admin, "POST", "/api/users", { username: "reader", password: "password1" })).statusCode, 200);
const reader = await login("reader", "password1");
const ADMIN_ID = 1;
const READER_ID = sqlite.prepare("SELECT id FROM users WHERE username='reader'").pluck().get() as number;

const EXCESSION = "work-abdb-bk-excession";
const WASP = "work-abdb-bk-wasp";
const BRIDGE = "work-ol-OL3000W";
const LATER = "work-abdb-bk-later";

type Release = { id: string; title: string; format?: string; narrator?: string | null; language?: string | null; size?: string };
/** AudioBookBay's answer per query word; a release's magnet is made of its id. */
let releases: Release[] = [];
let cached = new Set<string>();
const searched: string[] = [];
let ebookSearch: (workId: string) => Promise<{ downloaded: { id: string; status: "held" }[]; skipped: null; failures: string[] }>;
let acquired: { magnet: string; workId?: string; userId?: number }[] = [];
/** While set, AudioBookBay's answer waits until the test opens it: the queue is caught with one search running. */
let hold: { open: () => void; opened: Promise<void>; asked: Promise<void>; askedNow: () => void } | null = null;
function holdSearch() {
  let open!: () => void;
  let askedNow!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const asked = new Promise<void>((resolve) => (askedNow = resolve));
  hold = { open, opened, asked, askedNow };
  return hold;
}
const hashOf = (id: string) => {
  let hash = 7;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash.toString(16).padStart(8, "0").repeat(5);
};
const magnetOf = (id: string) => `magnet:?xt=urn:btih:${hashOf(id)}&dn=${id}`;

/** As the real acquire: a link already downloading is that download again, for this user too. */
const fakeAcquire = (async (magnet: string, metadata?: { workId?: string; userId?: number; title?: string }) => {
  acquired.push({ magnet, workId: metadata?.workId, userId: metadata?.userId });
  const hash = magnetHash(magnet) ?? randomUUID();
  const existing = sqlite.prepare("SELECT id FROM acquisitions WHERE hash=?").pluck().get(hash) as string | undefined;
  const id = existing ?? randomUUID();
  if (!existing)
    db.insert(schema.acquisitions)
      .values({
        id, hash, magnet, backend: "local", remoteId: null, title: metadata?.title ?? "Book", author: "", cover: "", workId: metadata?.workId ?? null,
        language: null, narrator: null, status: "checking" as const, progress: 0, error: null, bookId: null, createdAt: Date.now(), updatedAt: Date.now(),
      })
      .run();
  db.insert(schema.userAcquisitions).values({ userId: metadata?.userId ?? ADMIN_ID, acquisitionId: id }).onConflictDoNothing().run();
  return { id };
}) as unknown as NonNullable<SeriesAcquisitionDeps["acquire"]>;

beforeEach(() => {
  externalRequests = 0;
  releases = [];
  cached = new Set();
  hold = null;
  searched.length = 0;
  acquired = [];
  ebookSearch = async () => ({ downloaded: [{ id: "libgen-deadbeef", status: "held" as const }], skipped: null, failures: [] });
  setPaused("series-acquisition", false);
  resetSeriesAcquisitionDeps();
  for (const table of ["title_search_jobs", "acquisition_works", "acquisition_packs", "series_acquisition_jobs", "user_series_seen_works", "user_saved_series_works", "user_saved_series",
    "series_catalogue_works", "series_catalogue", "work_media_states", "user_acquisitions", "acquisitions", "user_want_to_read", "user_hidden_library", "user_library"])
    sqlite.exec(`DELETE FROM ${table}`);
  setSeriesAcquisitionDeps({
    acquire: fakeAcquire,
    seriesAudioDeps: {
      abbSearch: async (query: string, page?: number) => {
        searched.push(`audio:${query}`);
        if (hold) {
          hold.askedNow();
          await hold.opened;
        }
        return { results: (page ?? 1) === 1 ? releases : [], page: page ?? 1, nextPage: null };
      },
      prowlarrSearch: async () => ({ results: [], page: 1, nextPage: null }),
      abbMagnetLink: async (id: string) => magnetOf(id),
      prowlarrMagnetLink: async () => "",
      cachedHashes: async () => cached,
      log: () => {},
    },
    fetchEbooks: (async (workId: string) => {
      searched.push(`ebook:${sqlite.prepare("SELECT title FROM works WHERE id=?").pluck().get(workId)}`);
      return ebookSearch(workId);
    }) as never,
  });
});

afterEach(async () => {
  hold?.open();
  hold = null;
  await tickSeriesAcquisition();
  assert.equal(externalRequests, 0, "no request left the process");
});

after(async () => {
  globalThis.fetch = originalFetch;
  resetSeriesAcquisitionDeps();
  await app.close();
  sqlite.close();
});

type Search = { status: string; place: number | null; retrying: boolean; retryAt: number | null; reason: string | null };
type Work = { workId: string; inLibrary: boolean; mediaState: { state: string; holdReason: string | null } | null; searches?: { audio: Search | null; ebook: Search | null } };
type Job = { id: string; userId: number; workId: string; kind: string; status: string; error: string | null; queuedAt: number; retryAt: number | null };
const jobs = (workId?: string) =>
  sqlite
    .prepare(
      `SELECT id, user_id AS userId, work_id AS workId, kind, status, error, queued_at AS queuedAt, retry_at AS retryAt FROM title_search_jobs
       ${workId ? "WHERE work_id=?" : ""} ORDER BY rowid`,
    )
    .all(...(workId ? [workId] : [])) as Job[];
const add = async (cookie: string, workId: string) => {
  const answer = await call(cookie, "PUT", `/api/works/${workId}/library`);
  assert.equal(answer.statusCode, 200, answer.body);
  return answer.json() as { ok: true; workId: string };
};
const workOf = async (cookie: string, workId: string) => {
  const answer = await call(cookie, "GET", `/api/works/${workId}`);
  assert.equal(answer.statusCode, 200, answer.body);
  return answer.json() as Work;
};
const pause = () => setPaused("series-acquisition", true);
/** What the sources were asked for, of one kind. */
const asked = (kind: "audio" | "ebook") => searched.filter((entry) => entry.startsWith(`${kind}:`)).map((entry) => entry.slice(kind.length + 1));
const english = (id: string, title: string, extra: Partial<Release> = {}): Release => ({ id, title, format: "M4B", narrator: "Peter Kenny", language: "English", size: "400 MB", ...extra });

test("Add to library queues the audiobook search and the ebook search; a second add and Want to read queue nothing", async () => {
  pause();
  // The answer is the one an older client reads: nothing is added to it.
  assert.deepEqual(await add(admin, EXCESSION), { ok: true, workId: EXCESSION });
  assert.deepEqual(jobs().map((job) => [job.userId, job.workId, job.kind, job.status]), [[ADMIN_ID, EXCESSION, "audio", "pending"], [ADMIN_ID, EXCESSION, "ebook", "pending"]]);
  // The one-work read and the library carry the account's searches, each with its place in line.
  const waiting = { retrying: false, retryAt: null, reason: null };
  const expected = { audio: { status: "pending", place: 1, ...waiting }, ebook: { status: "pending", place: 2, ...waiting } };
  assert.deepEqual((await workOf(admin, EXCESSION)).searches, expected);
  const library = (await call(admin, "GET", "/api/library")).json() as Work[];
  assert.deepEqual(library.find((work) => work.workId === EXCESSION)?.searches, expected);
  // They are the account's own: another account reads none of them.
  assert.equal((await workOf(reader, EXCESSION)).searches, undefined);

  // A work already in the library queues nothing, also once its searches are over.
  const before = jobs();
  await add(admin, EXCESSION);
  assert.deepEqual(jobs(), before);

  // Want to read adds the book to the library and starts no search (#964, decision 4), nor does an add after it.
  assert.equal((await call(admin, "PUT", `/api/works/${WASP}/want-to-read`)).statusCode, 200);
  assert.equal((await workOf(admin, WASP)).inLibrary, true);
  await add(admin, WASP);
  assert.deepEqual(jobs(WASP), []);

  // The queue's turn: the title, then the title with the author's last name; then the ebook, as a series book's.
  await tickSeriesAcquisition();
  assert.deepEqual(searched, ["audio:Excession", "audio:Excession Banks", "ebook:Excession"]);
  assert.deepEqual(jobs().map((job) => [job.kind, job.status, job.error]), [["audio", "done", null], ["ebook", "done", null]]);
  // Nothing found: the work is held "Not added" with Get, and no search line is left.
  assert.deepEqual(getWorkMediaState(ADMIN_ID, EXCESSION), { ...getWorkMediaState(ADMIN_ID, EXCESSION), state: "missing", holdReason: "empty_search" });
  assert.equal((await workOf(admin, EXCESSION)).searches, undefined);
  assert.deepEqual(acquired, []);
  await add(admin, EXCESSION);
  assert.deepEqual(jobs().map((job) => job.status), ["done", "done"]);
});

test("a book on Open Library only gets the ebook search only", async () => {
  pause();
  assert.deepEqual(await add(admin, BRIDGE), { ok: true, workId: BRIDGE });
  assert.deepEqual(jobs().map((job) => [job.workId, job.kind, job.status]), [[BRIDGE, "ebook", "pending"]]);
  await tickSeriesAcquisition();
  assert.deepEqual(searched, ["ebook:The Bridge"]);
  assert.equal(getWorkMediaState(ADMIN_ID, BRIDGE)?.holdReason ?? null, null);
});

test("a book whose releases all lie in the future is held unreleased; its ebook is still searched for", async () => {
  await add(admin, LATER);
  await tickSeriesAcquisition();
  assert.deepEqual(searched, ["ebook:Not out yet"], "no source is asked for an audiobook that is not out");
  assert.equal(getWorkMediaState(ADMIN_ID, LATER)?.holdReason, "unreleased");
  assert.deepEqual(jobs().map((job) => [job.kind, job.status]), [["audio", "done"], ["ebook", "done"]]);
  assert.deepEqual(acquired, []);
});

test("a sure pick is downloaded for the account that added the book", async () => {
  // Another author's book of the same title, a French release, another book of the title's words, a set, and the
  // book's own release in English.
  releases = [
    english("exc-other-author", "Excession - Mary Other"),
    english("exc-fr", "Excession (version française)", { language: "French", narrator: "Lecteur" }),
    english("exc-other", "Excession of Grace - Mary Other"),
    english("exc-set", "The Culture Books 1-10 Excession"),
    english("exc-en", "Excession - Iain M. Banks"),
  ];
  await add(admin, EXCESSION);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, [{ magnet: magnetOf("exc-en"), workId: EXCESSION, userId: ADMIN_ID }]);
  assert.deepEqual(jobs().map((job) => [job.kind, job.status]), [["audio", "done"], ["ebook", "done"]]);
  // The download's own line takes over the Audiobook row.
  const work = await workOf(admin, EXCESSION);
  assert.equal(work.mediaState?.state, "queued");
  assert.equal(work.searches, undefined);
});

test("no sure pick holds the work: another language, or no language named and no evidence of the edition", async () => {
  releases = [
    english("exc-fr", "Excession", { language: "French", narrator: "Lecteur" }),
    // No language named, and neither the catalogue's narrator nor its length.
    english("exc-unnamed", "Excession", { language: null, narrator: "Someone Else", size: undefined }),
  ];
  await add(admin, EXCESSION);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, []);
  assert.equal(getWorkMediaState(ADMIN_ID, EXCESSION)?.holdReason, "empty_search");
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.kind, job.status]), [["audio", "done"], ["ebook", "done"]]);
});

test("a release that names no language is picked with the catalogue's narrator as evidence", async () => {
  releases = [english("exc-kenny", "Excession", { language: null })];
  await add(admin, EXCESSION);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("exc-kenny")]);
});

test("a download already running for the work is joined, never started twice", async () => {
  // The other account's download of the book is on its way.
  pause();
  await add(admin, EXCESSION);
  const running = magnetOf("someone-elses");
  db.insert(schema.acquisitions)
    .values({
      id: "acq-running", hash: magnetHash(running)!, magnet: running, backend: "local", remoteId: null, title: "Excession", author: "Iain M. Banks", cover: "", workId: EXCESSION,
      language: null, narrator: null, status: "downloading", progress: 0.4, error: null, bookId: null, createdAt: Date.now(), updatedAt: Date.now(),
    })
    .run();
  db.insert(schema.userAcquisitions).values({ userId: READER_ID, acquisitionId: "acq-running" }).run();
  releases = [english("exc-en", "Excession")];
  await tickSeriesAcquisition();
  // Its own link through the acquisition path: that download again for this account, and no source asked.
  assert.deepEqual(acquired, [{ magnet: running, workId: EXCESSION, userId: ADMIN_ID }]);
  assert.deepEqual(asked("audio"), []);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
  assert.equal((await workOf(admin, EXCESSION)).mediaState?.state, "queued");
});

test("a download the user starts while the sources are asked is joined in place of the pick", async () => {
  releases = [english("exc-en", "Excession")];
  const held = holdSearch();
  await add(admin, EXCESSION);
  await held.asked;
  assert.equal((await workOf(admin, EXCESSION)).searches?.audio?.status, "searching");
  // Their own Get, meanwhile.
  const own = magnetOf("my-own-choice");
  await fakeAcquire(own, { workId: EXCESSION, userId: ADMIN_ID, title: "Excession" });
  acquired = [];
  hold = null;
  held.open();
  await tickSeriesAcquisition();
  assert.deepEqual(acquired.map((entry) => entry.magnet), [own]);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
});

test("Remove from library drops the account's waiting searches; a search running then downloads nothing", async () => {
  pause();
  await add(admin, EXCESSION);
  assert.equal(jobs().length, 2);
  assert.equal((await call(admin, "DELETE", `/api/works/${EXCESSION}/library`)).statusCode, 200);
  assert.deepEqual(jobs(), []);
  await tickSeriesAcquisition();
  assert.deepEqual([asked("audio"), asked("ebook")], [[], []]);

  // A book taken out of the library by another route (here an older client's, by edition) is searched for no more.
  await add(admin, EXCESSION);
  const edition = sqlite.prepare("SELECT u.book_id FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=? AND e.work_id=?").pluck().get(ADMIN_ID, EXCESSION) as string;
  assert.equal((await call(admin, "DELETE", `/api/library/${encodeURIComponent(edition)}`)).statusCode, 200);
  assert.equal(jobs().length, 2);
  await tickSeriesAcquisition();
  assert.deepEqual([asked("audio"), asked("ebook"), jobs()], [[], [], []]);

  // Added again, its searches wait again; removed while the sources are asked, its pick is not downloaded.
  setPaused("series-acquisition", false);
  releases = [english("exc-en", "Excession")];
  const held = holdSearch();
  await add(admin, EXCESSION);
  await held.asked;
  assert.equal((await call(admin, "DELETE", `/api/works/${EXCESSION}/library`)).statusCode, 200);
  hold = null;
  held.open();
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, []);
  assert.deepEqual(jobs(), []);
  assert.deepEqual(asked("ebook"), [], "the ebook search left the queue too");
});

test("an account that may not get media queues nothing, and may not retry", async () => {
  assert.deepEqual(await add(reader, EXCESSION), { ok: true, workId: EXCESSION });
  assert.equal((await workOf(reader, EXCESSION)).inLibrary, true);
  assert.deepEqual(jobs(), []);
  assert.equal((await call(reader, "POST", `/api/works/${EXCESSION}/searches/audio/retry`)).statusCode, 403);
  await tickSeriesAcquisition();
  assert.deepEqual([asked("audio"), asked("ebook")], [[], []]);
});

test("a failed search says why and Retry queues it again; a source out of reach is tried again by itself", async () => {
  ebookSearch = async () => {
    throw new Error("The EPUB could not be read. It was not kept.");
  };
  await add(admin, BRIDGE);
  await tickSeriesAcquisition();
  assert.deepEqual((await workOf(admin, BRIDGE)).searches, {
    audio: null,
    ebook: { status: "failed", place: null, retrying: false, retryAt: null, reason: "The EPUB could not be read. It was not kept." },
  });
  // Retry needs no body; a search that has not failed, or that the account never had, is refused.
  assert.equal((await call(admin, "POST", `/api/works/${BRIDGE}/searches/audio/retry`)).statusCode, 404);
  assert.equal((await call(admin, "POST", `/api/works/${BRIDGE}/searches/books/retry`)).statusCode, 400);
  pause();
  const queuedAt = jobs()[0].queuedAt;
  assert.deepEqual((await call(admin, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).json(), { ok: true });
  assert.deepEqual(jobs().map((job) => [job.status, job.error, job.queuedAt]), [["pending", null, queuedAt]]);
  assert.equal((await call(admin, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).statusCode, 409);
  assert.equal((await workOf(admin, BRIDGE)).searches?.ebook?.place, 1);

  // A source that could not be reached: the search waits to try again, with the reason and no place in line.
  ebookSearch = async () => {
    throw new Error("Library Genesis could not be reached. Try another mirror.");
  };
  await tickSeriesAcquisition();
  const [job] = jobs();
  assert.equal(job.status, "pending");
  assert.ok(job.retryAt && job.retryAt > Date.now());
  assert.deepEqual((await workOf(admin, BRIDGE)).searches?.ebook, {
    status: "pending", place: null, retrying: true, retryAt: job.retryAt, reason: "Library Genesis could not be reached. Try another mirror.",
  });
});

test("series searches and title searches wait in one queue, in one order; Activity lists both, a title search by its book", async () => {
  // The queue is caught with the first search running: the others wait behind it in the order they were queued.
  const held = holdSearch();
  await add(admin, EXCESSION);
  await held.asked;
  await new Promise((resolve) => setTimeout(resolve, 3));
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await new Promise((resolve) => setTimeout(resolve, 3));
  await add(admin, BRIDGE);
  const seriesJob = sqlite.prepare("SELECT id, work_id AS workId, status, queued_at AS queuedAt FROM series_acquisition_jobs").get() as { id: string; workId: string; status: string; queuedAt: number };
  const [audio, ebook] = jobs(EXCESSION);
  const [bridge] = jobs(BRIDGE);
  assert.deepEqual([audio.status, ebook.status, seriesJob.status, bridge.status], ["searching", "pending", "pending", "pending"]);
  const places = searchQueuePlaces(sqlite, Date.now());
  assert.deepEqual([audio.id, ebook.id, seriesJob.id, bridge.id].map((id) => places.get(id) ?? null), [null, 2, 3, 4]);
  assert.ok(ebook.queuedAt < seriesJob.queuedAt && seriesJob.queuedAt < bridge.queuedAt);
  // The Book page's rows and the Series page count the same line.
  assert.deepEqual((await workOf(admin, EXCESSION)).searches, {
    audio: { status: "searching", place: null, retrying: false, retryAt: null, reason: null },
    ebook: { status: "pending", place: 2, retrying: false, retryAt: null, reason: null },
  });
  assert.equal((await workOf(admin, BRIDGE)).searches?.ebook?.place, 4);
  const series = (await call(admin, "GET", `/api/series/${SERIES_ID}`)).json() as { works: { id: string; acquisition: { audio: { place?: number | null } | null } | null }[] };
  assert.equal(series.works.find((work) => work.id === "bk-saga-1")?.acquisition?.audio?.place, 3);

  // Activity (the administrator's view): each search with its place, a title search named by its book and opening it.
  const deps = { sqlite, getSetting: () => undefined, pauseState: () => ({}), now: () => Date.now() } as never;
  const activity = await collectActivity(deps, { probes: false }, [seriesAcquisitionSource]);
  const fact = (item: (typeof activity.items)[number]) => (item.facts.kind === "series-acquisition" ? [item.facts.place ?? null, item.facts.seriesId ?? null] : []);
  assert.deepEqual(
    activity.items.map((item) => [item.title, item.detail, item.state, item.workId, ...fact(item)]).sort((a, b) => Number(a[4]) - Number(b[4])),
    [
      ["Excession", "Book audio", "running", EXCESSION, null, null],
      ["Excession", "Book ebook", "queued", EXCESSION, 2, null],
      ["Saga opening", "Series audio", "queued", seriesJob.workId, 3, SERIES_ID],
      ["The Bridge", "Book ebook", "queued", BRIDGE, 4, null],
    ],
  );

  // The loop takes them in that order.
  hold = null;
  held.open();
  await tickSeriesAcquisition();
  const first = (pattern: RegExp) => searched.findIndex((entry) => pattern.test(entry));
  const order = [first(/^audio:Excession/), first(/^ebook:Excession$/), first(/^audio:.*Saga/), first(/^ebook:The Bridge$/)];
  assert.ok(order.every((index) => index >= 0), searched.join(", "));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), searched.join(", "));

  // Activity's Retry reaches a failed title search by its id.
  sqlite.prepare("UPDATE title_search_jobs SET status='failed', error='No answer' WHERE id=?").run(bridge.id);
  pause();
  const retried = await call(admin, "POST", "/api/activity/items/retry", { id: `series-acquisition:${bridge.id}` });
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(jobs(BRIDGE)[0].status, "pending");
});

test("a search of a saved series takes the book's file over from its title search", async () => {
  pause();
  await add(admin, "work-abdb-bk-saga-1");
  assert.deepEqual(jobs().map((job) => job.kind), ["audio", "ebook"]);
  // Saving the series starts the queue: its audiobook search is caught running.
  const held = holdSearch();
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await held.asked;
  // The audiobook is the series search's now; the ebook, which the series does not search for, stays the title's.
  assert.deepEqual(jobs().map((job) => job.kind), ["ebook"]);
  assert.deepEqual(sqlite.prepare("SELECT work_id, kind, status FROM series_acquisition_jobs").all(), [{ work_id: "work-abdb-bk-saga-1", kind: "audio", status: "searching" }]);
  // Removed and added again while the series search runs: the audiobook is left to that search.
  assert.equal((await call(admin, "DELETE", "/api/works/work-abdb-bk-saga-1/library")).statusCode, 200);
  assert.deepEqual(jobs(), []);
  await add(admin, "work-abdb-bk-saga-1");
  assert.deepEqual(jobs().map((job) => job.kind), ["ebook"]);
});

test("a series search for a book whose download is on its way starts no second one", async () => {
  releases = [english("saga-en", "Saga opening", { narrator: "Jefferson Mays" })];
  await add(admin, "work-abdb-bk-saga-1");
  await tickSeriesAcquisition();
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("saga-en")]);
  // Another release would be the series search's pick now.
  releases = [english("saga-other", "Saga opening", { narrator: "Jefferson Mays" })];
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await tickSeriesAcquisition();
  assert.deepEqual(sqlite.prepare("SELECT kind, status FROM series_acquisition_jobs").all(), [{ kind: "audio", status: "done" }]);
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("saga-en")]);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
});

test("when a release is the book's: its title, its place in a series, and its author where one is named", () => {
  const dune = { title: "Dune", author: "Frank Herbert", position: null };
  assert.equal(releaseIsBook(dune, { title: "Dune" }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)" }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune - Frank Herbert" }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune Messiah" }), false, "another title");
  assert.equal(releaseIsBook(dune, { title: "Dune - Book 2 - Dune Messiah" }), false, "another book of the series");
  assert.equal(releaseIsBook(dune, { title: "Dune - Some Other" }), false, "more than the title, and not the author's name");
  // A source that names authors (MyAnonamouse): one of them is the book's.
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Frank Herbert"] }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Herbert, Frank"] }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Someone Else"] }), false);
  // A book whose place in its series is known: a release at another place is not it.
  const second = { title: "Caliban's War", author: "James S. A. Corey", position: 2 };
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 2: Caliban's War" }), true);
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 3: Caliban's War" }), false);
  assert.equal(releaseIsBook(second, { title: "Caliban's War (The Expanse #2)" }), true);
  // A series prefix on a book whose place is not known is no evidence of whose book it is.
  assert.equal(releaseIsBook(dune, { title: "Dune Chronicles 01 - Dune" }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune (Dune Chronicles, Book 1)" }), true);
});

test("the queries: the title, and the title with the author's last name", () => {
  assert.deepEqual(titleSearchQueries({ title: "Excession", author: "Iain M. Banks" }), ["Excession", "Excession Banks"]);
  assert.deepEqual(titleSearchQueries({ title: "Leviathan Wakes", author: "Corey, James S. A." }), ["Leviathan Wakes", "Leviathan Wakes Corey"]);
  assert.deepEqual(titleSearchQueries({ title: "Beowulf", author: "Unknown author" }), ["Beowulf"]);
});
